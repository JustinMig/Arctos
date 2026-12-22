import { createHmac, timingSafeEqual } from 'node:crypto';
import { publicRequestUrl } from './communications.js';
import { normalizeUsPhone } from './twilio-inbound.js';
import { transactionalBrand } from './shared-line-policy.js';

const endpoint='https://mh.mayerig.com/api/office-sms-permit';
const id=/^[a-f\d]{8}-[a-f\d]{4}-[1-5][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const digest=/^[a-f\d]{64}$/;
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'};
const deny=(status=403)=>new Response(null,{status,headers});

const enabled=()=>process.env.OFFICE_SHARED_SMS_ENABLED==='true'&&
  process.env.ARCTOS_SMS_INBOUND_MODE==='shared'&&process.env.VERCEL_ENV==='production'&&
  (process.env.VERCEL_TARGET_ENV===undefined||process.env.VERCEL_TARGET_ENV==='production')&&
  !process.env.PLATINUM_DEDICATED_SMS_SENDER;

export function settings(scope) {
  const {OFFICE_ARCTOS_SMS_PERMIT_KEY:arctos,OFFICE_PLATINUM_SMS_PERMIT_KEY:platinum,
    ARCTOS_SMS_THREAD_KEY:thread,TWILIO_PHONE_NUMBER:phone,TWILIO_ACCOUNT_SID:accountSid,
    TWILIO_MESSAGING_SERVICE_SID:serviceSid,TWILIO_AUTH_TOKEN:token}=process.env;
  const from=normalizeUsPhone(phone);
  if (!enabled() || !['arctos','platinum'].includes(scope) ||
      ![arctos,platinum,thread,process.env.PLATINUM_SMS_BRIDGE_KEY].every(k=>digest.test(k)) ||
      new Set([arctos,platinum,thread,token,process.env.PLATINUM_SMS_BRIDGE_KEY].filter(Boolean)).size!==5 ||
      !from || !/^AC[a-f\d]{32}$/i.test(accountSid) || !/^MG[a-f\d]{32}$/i.test(serviceSid)) return null;
  return {key:scope==='arctos'?arctos:platinum,from,accountSid,serviceSid,thread};
}

export async function smallBody(request,signal,limit=512) {
  const length=request.headers.get('content-length');
  if (!request.body || (length!==null&&(!/^\d+$/.test(length)||Number(length)>limit))) return '';
  const reader=request.body.getReader();
  const buffer=new Uint8Array(limit);
  const stop=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',stop,{once:true});
  let size=0;
  try {
    for(;;) {
      signal.throwIfAborted();
      const {done,value}=await reader.read();
      if (done) {
        if (signal.aborted||(length!==null&&Number(length)!==size)) return '';
        return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buffer.subarray(0,size));
      }
      if (!value.length || value.length>buffer.length-size) {
        stop();
        return '';
      }
      buffer.set(value,size);
      size+=value.length;
    }
  } finally { signal.removeEventListener('abort',stop); reader.releaseLock(); }
}

// No mutations, no provider traffic, no message body, no general database proxy.
// Authenticate before looking up a contact. The HMAC binds the *independently*
// configured account, service and original number without accepting them as input.
export async function handleOfficeSmsPermit(request,policy) {
  if (!enabled()) return deny(503);
  try {
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(6500)]);
    const signature=request.headers.get('x-office-signature');
    if (request.method!=='POST' || request.url!==endpoint || publicRequestUrl(request)!==endpoint ||
        request.headers.has('origin') || request.headers.has('authorization') ||
        request.headers.has('cookie') || request.headers.has('content-encoding') ||
        request.headers.get('content-type')!=='application/json' || !digest.test(signature)) return deny();
    const body=await smallBody(request,signal);
    const {scope,clientId,agentId,actorId,operationId,messageHash,bulk,to,issued,nonce}=JSON.parse(body);
    const fresh=()=>Number.isSafeInteger(issued) && Math.abs(Date.now()-issued)<=10000;
    const config=settings(scope);
    if (!config || !fresh() || body!==JSON.stringify({scope,clientId,agentId,actorId,operationId,messageHash,bulk,to,issued,nonce}) ||
        ![clientId,agentId,actorId,operationId,nonce].every(v=>typeof v==='string' && id.test(v)) ||
        operationId[14]!=='4' || nonce[14]!=='4' || typeof bulk!=='boolean' ||
        typeof messageHash!=='string' || !digest.test(messageHash) ||
        typeof to!=='string' || !/^\+1\d{10}$/.test(to) || to===config.from) return deny();
    const {key,from,accountSid,serviceSid}=config;
    const sign=value=>createHmac('sha256',Buffer.from(key,'hex')).update(value).digest();
    const line=JSON.stringify([from,accountSid,serviceSid]);
    if (!timingSafeEqual(Buffer.from(signature,'hex'),sign('office-sms-request-v2\n'+body+'\n'+line))) return deny();
    const input={scope,clientId,agentId,actorId,operationId,messageHash,bulk,to,from,accountSid,serviceSid,route:'office'};
    const brand=transactionalBrand(input);
    const {claim,revision,brand:current,gateRevision}=await policy(input,{signal});
    if (signal.aborted || !fresh() || typeof claim!=='string' || !id.test(claim) ||
        typeof revision!=='string' || !/^(?:0|[1-9]\d{0,18})$/.test(revision) ||
        current!==brand || transactionalBrand(input)!==brand || JSON.stringify(settings(scope))!==JSON.stringify(config)) return deny();
    // A different STOP revision or superseding claim invalidates even a
    // previously allowed operation. The reply is useful only for this nonce.
    const marker=sign('office-sms-marker-v2\n'+JSON.stringify([
      line,scope,clientId,agentId,actorId,operationId,messageHash,bulk,to,claim,revision,brand,...(gateRevision?[gateRevision]:[])])).toString('hex');
    const proof=sign('office-sms-response-v2\n'+body+'\n'+marker).toString('hex');
    return Response.json({marker,signature:proof},{headers});
  } catch { return deny(); }
}
