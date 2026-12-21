import {adminRest} from './communications.js';
import {adminRest as platinumRest} from './platinum-sms.js';
import {createHmac} from 'node:crypto';

const fail=()=>{throw Object.assign(Error('Shared message routing unavailable.'),{status:503});};
const sameRecipient=(probe,frozen)=>probe?.eligible===true&&probe.count===1&&
  typeof probe.client_id==='string'&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(probe.client_id)&&
  typeof probe.fingerprint==='string'&&/^[a-f0-9]{32}$/.test(probe.fingerprint)&&
  Object.keys(probe).length===4&&Object.keys(frozen).length===4&&
  ['eligible','count','client_id','fingerprint'].every(k=>probe[k]===frozen[k]);

// The trusted publisher and receiver use the same per-line key. Never send it
// to a database or the partner. A tag is a lookup key, never proof of consent.
export function sharedThreadTag(message,key) {
  const {account_sid:account,to,from}=message;
  if(typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key)||!/^AC[a-fA-F0-9]{32}$/.test(account)||
     !/^\+1[0-9]{10}$/.test(to)||!/^\+1[0-9]{10}$/.test(from)||to===from)fail();
  return createHmac('sha256',Buffer.from(key,'hex'))
    .update(JSON.stringify(['shared-thread-v1',account,to,from])).digest('hex');
}

// Called only after the agency webhook verifies the Twilio signature and reads
// the provider's canonical message. Neither browser input nor a client-selected
// destination reaches this interface.
export async function routeSharedInbound(message,{local=adminRest,partner=platinumRest,signal,verify}={}) {
  // Never select a distribution plan solely by matching phone numbers.
  const key=process.env.ARCTOS_SMS_THREAD_KEY;
  const thread=sharedThreadTag(message,key);
  const checked=async(rest,path,options)=>{
    signal?.throwIfAborted();
    verify?.();
    if (key!==process.env.ARCTOS_SMS_THREAD_KEY) fail();
    return rest(path,options);
  };
  const planRequest=probe=>checked(local,'/rest/v1/rpc/plan_shared_thread_message',{
    method:'POST',signal,body:{p_message:message,p_tag:thread,...(probe?{p_platinum_probe:probe}:{})}
  });
  let route=await planRequest();
  if(route?.ok!==true)fail();
  // A pending plan pins the original recipient, never the right to disclose
  // content again. Also refresh older planners that return a frozen target.
  let probe;
  if(route.requires_probe===true||(route.status==='planned'&&['arctos','platinum'].includes(route.plan?.target))) {
    probe=await checked(partner,'/rest/v1/rpc/platinum_shared_sms_probe_v1',{
      method:'POST',signal,body:{p_phone:message.from}
    });
    if(!probe)fail();
    route=await planRequest(probe);
  }
  if(route?.ok!==true)fail();
  if(['completed','conflict'].includes(route.status))return {ok:true,status:route.status};
  const plan=route.plan;
  if(route.status!=='planned'||plan?.version!==1||plan.provider_sid!==message.sid||
    !['arctos','platinum','unmatched'].includes(plan.target)||
    typeof route.arctos_current!=='boolean'||!plan.platinum_probe)fail();
  if(!(route.authorized===true&&route.arctos_current&&['arctos','platinum'].includes(plan.target)) &&
     !(route.authorized===false&&!route.arctos_current&&plan.target==='unmatched'&&message.opt_out_type==='STOP'))fail();
  if(plan.target==='platinum'&&!sameRecipient(probe,plan.platinum_probe))fail();
  if(plan.target==='arctos'&&!(probe?.eligible===false&&probe.count===0&&probe.client_id===null&&
    typeof probe.fingerprint==='string'&&/^[a-f0-9]{32}$/.test(probe.fingerprint)&&
    Object.keys(probe).length===4&&Object.keys(plan.platinum_probe).length===4&&
    Object.keys(probe).every(k=>probe[k]===plan.platinum_probe[k])))fail();
  // The gateway keeps the original for replay. A non-recipient only needs
  // routing and consent metadata, never the other book's text or files.
  const payload=plan.target==='platinum' ? message : {...message,body:'',media:[]};
  const receipt=await checked(partner,'/rest/v1/rpc/platinum_shared_sms_receive_v1',{
    method:'POST',signal,body:{p_message:payload,p_routing:{
      route_id:message.sid,probe:plan.platinum_probe,
      mode:plan.target==='platinum'?'deliver':'quarantine',
      status:['arctos','platinum'].includes(plan.target)?'forwarded':plan.target,
      context_valid:route.arctos_current
    }}
  });
  const expected={arctos:'forwarded',platinum:'matched',unmatched:'unmatched'}[plan.target];
  if(receipt?.ok!==true||receipt.provider_sid!==message.sid||
    !((receipt.route_valid===true&&receipt.status===expected)||
      (receipt.route_valid===false&&receipt.status==='conflict')))fail();
  const completed=await checked(local,'/rest/v1/rpc/complete_shared_twilio_message',{
    method:'POST',signal,body:{p_sid:message.sid,p_platinum_receipt:receipt}
  });
  if(completed?.ok!==true||!['completed','conflict'].includes(completed.status))fail();
  return completed;
}
