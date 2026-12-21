import {adminRest} from './phone-access.js';

const unavailable=()=>{throw Object.assign(Error('Phone matching unavailable.'),{status:503});};
export const uuid = id => typeof id==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id);

// Compare the outside party. Never truncate international numbers, extensions
// or invalid prefixes to their final ten digits.
export function strictPhone(value) {
  if (typeof value!=='string')return '';
  const compact=value.trim().replace(/[.\s()-]/g,'');
  const match=/^(?:\+?1)?(\d{10})$/.exec(compact);
  return match?'+1'+match[1]:'';
}

export function eventPhone(kind,row) {
  if(kind==='voicemails')return strictPhone(row.from_phone);
  if(kind!=='calls')return '';
  const party=row.direction==='Inbound'?row.from_phone:row.direction==='Outbound'?row.to_phone:null;
  const normalized=strictPhone(party);
  return normalized && normalized===strictPhone(row.contact_phone)?normalized:'';
}

// Consult the local service-only ownership registry, independent of viewer RLS.
// The response may be a strict subset. Any unavailable or malformed batch
// invalidates the entire lookup before any authorized row is returned.
export async function eligibleEvents(rows,rest=adminRest) {
  const ids=[...new Set(rows.map(r=>r.client_id))];
  if(!ids.every(uuid))unavailable();
  const eligible=new Set();
  for(let i=0;i<ids.length;i+=100){
    const batch=ids.slice(i,i+100);
    let result;
    try{
      result=await rest('/rest/v1/rpc/shared_line_eligible_clients',{
        method:'POST',body:{p_ids:batch},signal:AbortSignal.timeout(7000)
      });
    }catch{unavailable();}
    if(!Array.isArray(result)||result.length>batch.length)unavailable();
    for(const row of result) {
      if(!row || Object.keys(row).length!==1 || !Object.hasOwn(row,'client_id') ||
        !batch.includes(row.client_id) || eligible.has(row.client_id))unavailable();
      eligible.add(row.client_id);
    }
  }
  return rows.filter(r=>eligible.has(r.client_id));
}

// A client may be approved while a specific provider event is held. Check
// every event batch before any sync writes, and never trust returned row data.
export async function eligibleSyncEvents(kind,rows,rest=adminRest) {
  if(kind!=='calls' && kind!=='voicemails')unavailable();
  const pin=process.env.RINGCENTRAL_SHARED_EXTENSION_NUMBER;
  if(pin!==undefined && pin!=='101')unavailable();
  const clients=await eligibleEvents(rows,rest);
  const key=kind==='calls'?'source_call_id':'source_voicemail_id';
  const allowed=[];
  for(let i=0;i<clients.length;i+=100) {
    const batch=clients.slice(i,i+100);
    const items=batch.map(row=>{
      const party=eventPhone(kind,row), provider_id=row[key];
      if(!party || typeof provider_id!=='string' || !(kind==='calls'?/^[A-Za-z0-9_-]{1,128}$/:/^[1-9][0-9]{0,29}$/).test(provider_id))unavailable();
      const item={client_id:row.client_id,provider_id,party};
      if(!pin)return item;
      // Never round an older provider event into a later ownership period.
      // PostgREST may spell the same instant with +00:00 or extra zeroes.
      const time=kind==='calls'?row.started_at:row.received_at;
      if(typeof time!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3}0{0,3})?(?:Z|[+]00:00)$/.test(time)||
         !Number.isFinite(Date.parse(time)))unavailable();
      const occurred_at=new Date(time).toISOString();
      if(occurred_at.slice(0,19)!==time.slice(0,19))unavailable();
      return {...item,occurred_at};
    });
    let result;
    try {
      result=await rest(pin?'/rest/v1/rpc/shared_line_eligible_dated_events':'/rest/v1/rpc/shared_line_eligible_events',{
        method:'POST',body:{p_kind:kind,p_items:items},signal:AbortSignal.timeout(7000)
      });
    } catch { unavailable(); }
    if(!Array.isArray(result) || result.length>batch.length)unavailable();
    const positions=new Set();
    for(const row of result) {
      if(!row || Object.keys(row).length!==1 || !Object.hasOwn(row,'ordinal') ||
          !Number.isInteger(row.ordinal) || row.ordinal<1 || row.ordinal>batch.length ||
          positions.has(row.ordinal))unavailable();
      positions.add(row.ordinal);
    }
    allowed.push(...batch.filter((_,index)=>positions.has(index+1)));
  }
  return allowed;
}
