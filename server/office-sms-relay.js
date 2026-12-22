import {createHmac,createHash,timingSafeEqual} from 'node:crypto';
import {adminRest,publicRequestUrl} from './communications.js';
import {settings,smallBody} from './office-sms-permit.js';
import {checkSendGate} from './emergency-gate.js';
import {sharedLinePolicy,transactionalBrand} from './shared-line-policy.js';

const endpoint='https://mh.mayerig.com/api/office-sms-relay';
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'};
const deny=()=>new Response(null,{status:403,headers});
const check=b=>{if(!b)throw Error();};
const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const same=(a,b)=>digest(a)&&digest(b)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const sha=s=>createHash('sha256').update(s).digest('hex');
const v4=s=>uuid(s)&&s[14]==='4';
const project={arctos:'bogusfmvdrlvxscopgaw',platinum:'sggzshbdfgkyyvxbebul'};

function validateMedia(url,scope,actor,id){
  if(id===null)return url===null;
  if(!uuid(id)||typeof url!=='string'||url.length>2048)return false;
  const base='https://'+project[scope]+'.supabase.co/storage/v1/object/sign/'+scope+'-sms-files/'+actor+'/'+id+'?token=';
  return url.startsWith(base)&&/^[a-zA-Z0-9_.-]+$/.test(url.slice(base.length));
}

// The only authority for a submission is a freshly signed, reserved Office
// operation. A permit alone is not a submission. A failed or timed-out attempt
// cannot be retried with the same operation, even with a newly signed nonce.
export async function handleRelay(request,{read=adminRest,policy=sharedLinePolicy,send=fetch}={}){
  try{
    const mode=process.env.OFFICE_SMS_RELAY_MODE;
    const token=process.env.TWILIO_AUTH_TOKEN;
    const sig=request.headers.get('x-office-relay');
    check(['verify','active'].includes(mode)&&request.method==='POST'&&request.url===endpoint&&
      publicRequestUrl(request)===endpoint&&request.headers.get('content-type')==='application/json'&&
      !['authorization','origin','cookie','content-encoding'].some(h=>request.headers.has(h))&&digest(sig));
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(7600)]);
    const raw=await smallBody(request,signal,12288);
    const {kind,scope,actorId,issued,nonce,clientId,agentId,operationId,to,body,attachmentId,mediaUrl,marker}=JSON.parse(raw);
    const config=settings(scope);
    const fresh=()=>!signal.aborted&&Number.isSafeInteger(issued)&&Math.abs(Date.now()-issued)<=8000&&
      mode===process.env.OFFICE_SMS_RELAY_MODE&&process.env.TWILIO_AUTH_TOKEN===token&&
      JSON.stringify(settings(scope))===JSON.stringify(config);
    check(config&&fresh()&&uuid(actorId)&&v4(nonce));
    const {key,from,accountSid,serviceSid}=config;
    const sign=value=>createHmac('sha256',Buffer.from(key,'hex')).update(value).digest('hex');
    check(same(sig,sign('office-relay-request-v1\n'+raw)));
    const respond=payload=>{
      const result=JSON.stringify(payload);
      const signature=sign('office-relay-response-v1\n'+raw+'\n'+result);
      return Response.json({result,signature},{headers});
    };
    const start={kind,scope,actorId,issued,nonce};
    const line=JSON.stringify([from,accountSid,serviceSid]);
    if(kind==='line'){
      check(raw===JSON.stringify(start));
      transactionalBrand({scope,route:'office',accountSid,serviceSid,from,bulk:false});
      return respond({from,accountSid,serviceSid,active:mode==='active'});
    }
    check(mode==='active'&&kind==='submit'&&
      raw===JSON.stringify({...start,clientId,agentId,operationId,to,body,attachmentId,mediaUrl,marker})&&
      uuid(clientId)&&uuid(agentId)&&v4(operationId)&&digest(marker)&&typeof body==='string'&&
      body.trim()===body&&body.length<=1500&&(body||attachmentId)&&!/^note\s*[,，]/i.test(body)&&
      typeof to==='string'&&/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(to)&&to!==from&&
      validateMedia(mediaUrl,scope,actorId,attachmentId));
    const messageHash=sha(JSON.stringify(['shared-sms-operation-v1',body,attachmentId]));
    const input={scope,clientId,agentId,actorId,operationId,messageHash,bulk:false,to,from,accountSid,serviceSid,route:'office'};
    const decision=async()=>{
      const {claim,revision,brand}=await policy(input,{signal});
      const gate=await checkSendGate(read,null,signal);
      check(fresh()&&uuid(claim)&&typeof revision==='string'&&brand===transactionalBrand(input)&&
        same(marker,sign('office-sms-marker-v2\n'+JSON.stringify([
          line,scope,clientId,agentId,actorId,operationId,messageHash,false,to,claim,revision,brand,gate]))));
    };
    await decision();
    const reserved=await read('/rest/v1/rpc/reserve_office_delivery',{method:'POST',signal,body:{
      p_scope:scope,p_operation:operationId,p_commitment:sha(raw),p_issued:issued}});
    check(reserved===true&&fresh());
    await decision();
    const form=new URLSearchParams({To:to,From:from,MessagingServiceSid:serviceSid,
      StatusCallback:'https://mh.mayerig.com/api/'+(scope==='arctos'?'twilio-status':'platinum-twilio-status')});
    if(body)form.set('Body',body);
    if(mediaUrl)form.set('MediaUrl',mediaUrl);
    check(fresh());
    const res=await send('https://api.twilio.com/2010-04-01/Accounts/'+accountSid+'/Messages.json',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),body:form,
      headers:{Authorization:'Basic '+Buffer.from(accountSid+':'+token).toString('base64')}});
    const m=await res.json();
    check(res.status===201&&!res.redirected&&/^(SM|MM)[a-f0-9]{32}$/i.test(m.sid)&&
      m.account_sid===accountSid&&m.messaging_service_sid===serviceSid&&m.to===to&&(!m.from||m.from===from)&&
      ['accepted','queued','sending','sent','delivered','failed','undelivered'].includes(m.status));
    return respond({sid:m.sid,status:m.status});
  }catch{return deny();}
}
