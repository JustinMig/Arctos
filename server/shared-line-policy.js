import {createHash} from 'node:crypto';
import {adminRest} from './communications.js';
import {normalizeUsPhone,privateLine} from './twilio-inbound.js';
import {adminRest as platinumRest,ISAIAH_AGENT_ID} from './platinum-sms.js';
import {sharedThreadTag} from './shared-twilio-router.js';

const check=value=>{if(!value)throw Error();};
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const digest=(algorithm,value)=>createHash(algorithm).update(value).digest('hex');
const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const version4=value=>uuid(value)&&value[14]==='4';
const exact=(row,keys)=>row && Object.getPrototypeOf(row)===Object.prototype &&
  Object.keys(row).length===keys.length && keys.every(key=>Object.hasOwn(row,key));
const fields=['tag','revision','previous','claim_ref','scope','evidence','fingerprint','published_at','expires_at'];
function instant(value) {
  check(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value));
  const time=Date.parse(value);
  check(new Date(time).toISOString().slice(0,19)===value.slice(0,19));
  return time;
}

function verifyProbe(probe,owner,client,fingerprint) {
  check(exact(probe,['count','eligible','client_id','fingerprint'])&&
    probe.count===(owner?1:0)&&probe.eligible===owner&&probe.client_id===(owner?client:null)&&
    probe.fingerprint===(owner?fingerprint:digest('md5','')));
}

// Server-only rollout control for the reviewed line. This grants no client
// access or permission to send campaigns. There is no fallback route or brand.
// The same account, service and original sender must match every entry.
export function transactionalBrand({scope,route,accountSid,serviceSid,from,bulk}) {
  const raw=process.env.SHARED_SMS_TRANSACTIONAL_ROUTES;
  check(bulk===false&&typeof raw==='string'&&raw.length<=2048);
  const routes=JSON.parse(raw);
  check(Array.isArray(routes)&&routes.length>0&&routes.length<=4);
  const seen=new Set();
  let match;
  for(const row of routes){
    check(Array.isArray(row)&&row.length===7);
    const [agency,origin,brand,use,account,service,sender]=row;
    const key=agency+'/'+origin;
    check(['arctos','platinum'].includes(agency)&&['native','office'].includes(origin)&&
      !seen.has(key)&&use==='transactional'&&account===accountSid&&service===serviceSid&&sender===from&&
      ['mayer_insurance_group',agency==='arctos'?'arctos':'platinum_financial'].includes(brand));
    seen.add(key);
    if(agency===scope&&origin===route)match=brand;
  }
  check(match);
  return match;
}

// Authenticate the actor and pin the account, service and original line in
// the caller. Repeat this policy after reserving the operation, before send.
export async function sharedLinePolicy(input,options={}) {
  try {
    const {scope,clientId,to,from,accountSid,agentId,serviceSid,actorId,route,operationId,messageHash,bulk}=input;
    const {local=adminRest,partner=platinumRest,signal=AbortSignal.timeout(8000)}=options;
    const platinum=scope==='platinum';
    const key=process.env.ARCTOS_SMS_THREAD_KEY;
    const exclusions=process.env.OFFICE_PRIVATE_NUMBERS;
    const privateNumbers=(exclusions||'').split(',').filter(Boolean).map(normalizeUsPhone);
    const currentConfig=()=>process.env.OFFICE_SHARED_SMS_ENABLED==='true'&&!process.env.PLATINUM_DEDICATED_SMS_SENDER&&
      process.env.VERCEL_ENV==='production'&&
      (process.env.VERCEL_TARGET_ENV===undefined||process.env.VERCEL_TARGET_ENV==='production')&&
      process.env.ARCTOS_SMS_INBOUND_MODE==='shared'&&process.env.ARCTOS_SMS_THREAD_KEY===key&&
      process.env.OFFICE_PRIVATE_NUMBERS===exclusions&&!signal.aborted;
    check(currentConfig()&&(platinum||scope==='arctos')&&uuid(clientId)&&uuid(agentId)&&(!platinum||agentId===ISAIAH_AGENT_ID)&&
      uuid(actorId)&&route==='office'&&hash(messageHash)&&bulk===false&&version4(operationId)&&
      typeof serviceSid==='string'&&/^MG[a-f0-9]{32}$/i.test(serviceSid)&&
      typeof accountSid==='string'&&typeof key==='string'&&!signal.aborted&&to!==from&&
      privateNumbers.every(Boolean)&&[from,to].every(number=>typeof number==='string'&&
        /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(number)&&!privateNumbers.includes(number)&&
        !privateLine(number)));
    const brand=transactionalBrand(input);
    // Inbound claims are keyed from the contact to the business sender.
    const tag=sharedThreadTag({account_sid:accountSid,from:to,to:from},key);
    const fingerprint=digest('md5',clientId+':'+agentId);
    const rpc=(rest,name,body)=>rest('/rest/v1/rpc/'+name,{method:'POST',body,signal});
    async function latest() {
      // Never filter by age or scope in SQL. That could expose a superseded
      // approval underneath a withdrawal, expiry, or change of assignment.
      const rows=await local('/rest/v1/sms_shared_thread_claims?tag=eq.'+tag+
        '&select='+fields.join(',')+'&order=revision.desc&limit=1',{signal});
      check(Array.isArray(rows)&&rows.length===1);
      const head=rows[0];
      check(exact(head,fields)&&head.tag===tag&&head.scope===scope&&
        ['directory','reply','office_reply'].includes(head.evidence)&&uuid(head.claim_ref)&&
        head.claim_ref[14]==='4'&&head.fingerprint===fingerprint&&Number.isSafeInteger(head.revision)&&
        head.revision>0&&head.previous===(head.revision===1?null:head.revision-1));
      const start=instant(head.published_at),end=instant(head.expires_at),now=Date.now();
      check(start<=now&&now<end&&end-start<=86400000);
      return head;
    }
    async function stopRevision() {
      const stop=await rpc(local,'shared_sms_stop_veto',{p_phone:to,p_sender:from});
      check(exact(stop,['veto','revision'])&&stop.veto===false&&typeof stop.revision==='string'&&
        /^(?:0|[1-9]\d{0,18})$/.test(stop.revision));
      return stop.revision;
    }
    // Only the read checks from the standalone send guard apply here.
    // A permit never reserves or changes an outbound message.
    async function recheck() {
      const read=platinum?partner:local;
      const [clients,profiles]=await Promise.all([
        read('/rest/v1/clients?id=eq.'+clientId+'&select=id,phone,assigned_agent_id,status&limit=1'+
          (platinum?'&platinum_removed_at=is.null':''),{signal}),
        read('/rest/v1/profiles?id=eq.'+agentId+'&select=id,role,active&limit=1',{signal})
      ]);
      check(Array.isArray(clients)&&clients.length===1&&clients[0]?.id===clientId&&
        clients[0].assigned_agent_id===agentId&&clients[0].status==='active'&&
        normalizeUsPhone(clients[0].phone)===to&&Array.isArray(profiles)&&profiles.length===1&&
        profiles[0]?.id===agentId&&profiles[0].active===true&&['owner','agent'].includes(profiles[0].role));
      const grant=await rpc(read,'shared_line_eligible_clients',{p_ids:[clientId]});
      check(Array.isArray(grant)&&grant.length===1&&exact(grant[0],['client_id'])&&grant[0].client_id===clientId);
    }
    const localProbe=async()=>verifyProbe(await rpc(local,'sms_recipient_probe',{p_phone:to}),
      !platinum,clientId,fingerprint);
    async function suppression() {
      const stopped=platinum?
        await rpc(partner,'platinum_gateway_opted_out_clients',{p_ids:[clientId]}):
        await rpc(local,'native_sms_opted_out_clients',{p_ids:[clientId],p_sender:from});
      check(Array.isArray(stopped)&&stopped.length===0);
    }
    const [revision,reminders]=await Promise.all([
      stopRevision(),
      local('/rest/v1/arctos_reminder_phone?select=user_id&phone=in.('+
        encodeURIComponent(from)+','+encodeURIComponent(to)+')&limit=1',{signal}),
      localProbe(),
      !platinum&&recheck()
    ]);
    check(Array.isArray(reminders)&&reminders.length===0);
    // The STOP reads must bracket settled consent. An unchanged counter
    // excludes a STOP that arrived and settled while the owner was checked.
    // Validate the current claim before any partner lookup. No message
    // digest or brand setting leaves this process.
    const [head]=await Promise.all([latest(),!platinum&&suppression()]);
    check(currentConfig()&&brand===transactionalBrand(input));
    verifyProbe(await rpc(partner,'platinum_shared_sms_probe_v1',{p_phone:to}),platinum,clientId,fingerprint);
    check(currentConfig());
    if(platinum)await Promise.all([recheck(),suppression()]);
    const [current,finalRevision]=await Promise.all([latest(),stopRevision(),localProbe()]);
    check(fields.every(field=>head[field]===current[field])&&instant(current.expires_at)>Date.now()&&
      revision===finalRevision&&currentConfig());
    check(brand===transactionalBrand(input));
    return {claim:current.claim_ref,revision,brand};
  } catch {
    throw Object.assign(Error('Shared messaging unavailable.'),{status:503});
  }
}
