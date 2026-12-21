import { deliveryChange, receiptPhone, validSid } from './twilio-delivery.js';

const table='/rest/v1/client_sms_messages';
const uuid=id=>typeof id==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id);
const invalid=()=>{throw Error('Unable to verify saved text history.');};

// One polling pass may contain overlapping pages. Do not let page order choose
// a recipient, body or status when two representations of a SID disagree.
export function providerPage(messages,{accountSid,messagingServiceSid,officeNumber}){
  const found=new Map();
  for(const message of messages){
    const sid=message?.sid;
    if(!validSid(sid))continue;
    const from=receiptPhone(message.from),to=receiptPhone(message.to);
    const outgoing=from===officeNumber;
    const prior=found.get(sid);
    const data={...message,from,to};
    const mismatch=prior && ['from','to','body','status','error_code'].some(field=>prior[field]!==data[field]);
    if(prior===null || mismatch || !from || !to || from===to || (!outgoing && to!==officeNumber) ||
       (message.account_sid!=null && message.account_sid!==accountSid) ||
       (message.messaging_service_sid!=null && message.messaging_service_sid!==messagingServiceSid) ||
       (message.direction!=null && (outgoing ? !['outbound-api','outbound-call','outbound-reply','outbound'].includes(message.direction)
                                           : message.direction!=='inbound')) ||
       (outgoing && !deliveryChange(sid,from,to,message.status,message.error_code??null))){
      found.set(sid,null);
    }else found.set(sid,data);
  }
  return [...found.values()].filter(Boolean);
}

async function insertNew(rows,rest) {
  for(let i=0;i<rows.length;i+=100){
    await rest(table+'?on_conflict=twilio_message_sid',{
      method:'POST',body:rows.slice(i,i+100),prefer:'resolution=ignore-duplicates,return=minimal'
    });
  }
}

// A signed callback may have arrived before the sender attached the SID.
// Reuse this already authenticated provider page, never POST to the carrier.
// Read up to 75 SIDs per query. An active send reservation has no SID yet.
// Defer competing inserts for that party while the sender commits its result.
async function classify(batch,rest,sender,signal){
  const candidates=new Map(batch.map(row=>[row.twilio_message_sid,row]));
  const span=new Date(Date.now()-120000).toISOString();
  const filter=new URLSearchParams({
    direction:'eq.outbound', from_number:'eq.'+sender,
    or:'(twilio_message_sid.in.('+[...candidates.keys()].join(',')+'),and(twilio_message_sid.is.null,status.eq.sending,occurred_at.gte.'+span+'))',
    select:'id,client_id,twilio_message_sid,direction,from_number,to_number,status',limit:'1000'
  });
  const rows=await rest(table+'?'+filter,{signal});
  if(!Array.isArray(rows)||rows.length>=1000)invalid();
  const existing=new Map(),pending=new Set();
  for(const row of rows){
    if(!uuid(row?.id)||!uuid(row.client_id)||row.direction!=='outbound'||row.from_number!==sender)invalid();
    const sid=row.twilio_message_sid;
    if(sid===null && row.status==='sending'){
      const peer=receiptPhone(row.to_number);
      if(!peer)invalid();
      pending.add(peer);continue;
    }
    if(!candidates.has(sid)||existing.has(sid))invalid();
    existing.set(sid,row);
  }
  const fresh=[],repairs=[];
  let deferred=false, matched=0;
  for(const [sid,row] of candidates){
    const saved=existing.get(sid);
    if(!saved){
      if(pending.has(row.to_number))deferred=true;
      else fresh.push(row);
      continue;
    }
    if(saved.client_id!==row.client_id||saved.to_number!==row.to_number)continue;
    matched++;
    const change=deliveryChange(sid,sender,row.to_number,row.status,row.error_code);
    if(!change?.previous.includes(saved.status))continue;
    // Keep the exact observed state as a compare-and-set predicate. Platinum
    // v5 also checks ownership and binds each matched row ID and client ID.
    change.filters.set('status','eq.'+saved.status);
    change.filters.set('id','eq.'+saved.id);
    change.filters.set('client_id','eq.'+saved.client_id);
    change.filters.set('hidden_at','is.null');
    repairs.push(change);
  }
  return {fresh,repairs,deferred,matched};
}

export async function storeHistory(records,rest,sender,cutoff){
  const rows=records.filter(row=>validSid(row.twilio_message_sid)&&uuid(row.client_id));
  if(!rows.length)return {synced:0};
  // Keep legacy reply discovery available even if status reconciliation is
  // unavailable. The shared webhook is still staged. Preserve the read cutoff.
  await insertNew(rows.filter(row=>row.direction==='inbound'),rest);
  await rest(table+'?direction=eq.inbound&read_at=is.null&occurred_at=lt.'+encodeURIComponent(cutoff),{
    method:'PATCH',body:{read_at:cutoff,updated_at:new Date().toISOString()},prefer:'return=minimal'
  });
  const outgoing=rows.filter(row=>row.direction==='outbound'&&row.from_number===sender);
  const signal=AbortSignal.timeout(6500);
  const repairs=[],fresh=[];
  let deferred=false,synced=rows.length-outgoing.length;
  for(let i=0;i<outgoing.length;i+=300){
    if(signal.aborted){deferred=true;break;}
    const reads=[];
    for(let start=i;start<Math.min(i+300,outgoing.length);start+=75)
      reads.push(classify(outgoing.slice(start,start+75),rest,sender,signal));
    for(const result of await Promise.allSettled(reads)){
      if(result.status==='rejected'){deferred=true;continue;}
      deferred ||= result.value.deferred;
      synced+=result.value.matched;
      fresh.push(...result.value.fresh);
      repairs.push(...result.value.repairs);
    }
  }
  for(let i=0;i<repairs.length;i+=4){
    if(signal.aborted){deferred=true;break;}
    const results=await Promise.allSettled(repairs.slice(i,i+4).map(({filters,body})=>
      rest(table+'?'+filters,{method:'PATCH',prefer:'return=minimal',signal,body})));
    if(results.some(result=>result.status==='rejected'))deferred=true;
  }
  await insertNew(fresh,rest);
  return {synced:synced+fresh.length,...(deferred?{statusRepairPending:true}:{})};
}
