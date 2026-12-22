import {adminRest, publicRequestUrl, validateTwilioRequest} from './communications.js';
import {routeSharedInbound} from './shared-twilio-router.js';
import {createHash} from 'node:crypto';

const SID = /^(?:SM|MM)[0-9a-fA-F]{32}$/;
const MEDIA = /^ME[0-9a-fA-F]{32}$/;
const PRIMARY = 'https://mh.mayerig.com/api/twilio-inbound';
const FALLBACK = 'https://mh.mayerig.com/api/twilio-fallback';
const fail = (status = 503) => { throw Object.assign(Error('Inbound message unavailable.'), {status}); };
const response = (text, status) => new Response(text, {status, headers:{
  'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'
}});

// Do not reuse the pre-migration SMS parser here. Never drop an international
// prefix or letters to make a different party look like a saved US client.
export function normalizeUsPhone(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^\+?[\d.\s()-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g,'');
  if (!raw.startsWith('+') && digits.length === 10) return '+1'+digits;
  return /^1\d{10}$/.test(digits) ? '+'+digits : '';
}
// Match the existing Office private-line exclusion on canonical E.164 numbers.
export const privateLine=phone=>createHash('sha256').update(phone.slice(2)).digest('hex')===
  '246b6988ae6f8e4684767675013107017686a2e8dba0bc4be67b8784fe51b1fa';

export function messagingSettings() {
  const account = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  const service = process.env.TWILIO_MESSAGING_SERVICE_SID?.trim();
  const sender = normalizeUsPhone(process.env.TWILIO_PHONE_NUMBER);
  if (!/^AC[0-9a-fA-F]{32}$/.test(account || '') || !token ||
      !/^MG[0-9a-fA-F]{32}$/.test(service || '') || !sender) fail();
  return {account, token, service, sender};
}

export async function providerMessage(sid, settings, signal) {
  if (!SID.test(sid)) fail(400);
  const url = `https://api.twilio.com/2010-04-01/Accounts/${settings.account}/Messages/${sid}.json`;
  const result = await fetch(url, {redirect:'error', cache:'no-store', signal,
    headers:{Authorization:'Basic '+Buffer.from(settings.account+':'+settings.token).toString('base64')}});
  const message = await result.json().catch(() => null);
  if (result.status!==200 || result.redirected || !message || message.sid !== sid || message.account_sid !== settings.account ||
      (message.messaging_service_sid && message.messaging_service_sid !== settings.service)) fail();
  return message;
}

// Check the actual parent and every media ID. A valid form and matching
// count alone cannot bind a file to this message. Never follow a media URL.
async function verifyMedia(incoming,settings,signal) {
  if(!incoming.media.length)return;
  const url='https://api.twilio.com/2010-04-01/Accounts/'+settings.account+
    '/Messages/'+incoming.sid+'/Media.json?PageSize=11';
  const res=await fetch(url,{redirect:'error',cache:'no-store',signal,
    headers:{Authorization:'Basic '+Buffer.from(settings.account+':'+settings.token).toString('base64')}});
  if(res.status!==200||res.redirected||!res.headers.get('content-type')?.startsWith('application/json'))fail();
  const page=await res.json();
  if(page?.page!==0||page.next_page_uri!==null||!Array.isArray(page.media_list)||
     page.media_list.length!==incoming.media.length)fail();
  const expected=new Map(incoming.media.map(file=>[file.id,file.mime]));
  for(const file of page.media_list){
    if(!file||file.account_sid!==settings.account||file.parent_sid!==incoming.sid||
      typeof file.content_type!=='string'||expected.get(file.sid)!==file.content_type.toLowerCase()||
      !expected.delete(file.sid))fail(403);
  }
  if(expected.size)fail();
}

async function formParameters(request,signal) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') fail(415);
  const length=request.headers.get('content-length');
  if (request.headers.has('content-encoding')) fail(415);
  if (!request.body || (length!==null && (!/^\d+$/.test(length) || Number(length)>65536))) fail(413);
  const reader = request.body.getReader(), chunks = [];
  const stop=()=>{void reader.cancel().catch(()=>{});};
  let size = 0;
  signal.addEventListener('abort',stop,{once:true});
  try {
    for (;;) {
      signal.throwIfAborted();
      const {done,value}=await reader.read();
      if (done) break;
      size += value.byteLength;
      if (!value.byteLength || size > 65536) { stop(); fail(413); }
      chunks.push(value);
    }
  } finally {signal.removeEventListener('abort',stop);}
  signal.throwIfAborted();
  if (length!==null && Number(length)!==size) fail(400);
  try {
    const raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
    // URLSearchParams silently repairs malformed percent encodings.
    decodeURIComponent(raw);
    return new URLSearchParams(raw);
  } catch {fail(400);}
}

function incomingPayload(params, settings) {
  const identifiers = ['MessageSid','SmsMessageSid','SmsSid'];
  for (const key of ['AccountSid',...identifiers,'MessagingServiceSid','From','To','Body','NumMedia','OptOutType']) {
    if (params.getAll(key).length > 1) fail(400);
  }
  // Older callbacks can carry just SmsMessageSid. Never guess between aliases.
  const supplied = identifiers.filter(key=>params.has(key)).map(key=>params.get(key));
  const sid = supplied[0] || '';
  const from = normalizeUsPhone(params.get('From')), to = normalizeUsPhone(params.get('To'));
  if (params.get('AccountSid') !== settings.account ||
      (params.has('MessagingServiceSid') && params.get('MessagingServiceSid') !== settings.service) ||
      to !== settings.sender || !from || from === to) fail(403);
  if (!SID.test(sid) || supplied.some(value=>value!==sid)) fail(400);
  const body = params.get('Body') || '';
  if (Array.from(body).length > 5000 || !/^(?:[0-9]|10)$/.test(params.get('NumMedia') || '0')) fail(400);
  const count = Number(params.get('NumMedia') || 0), media = [];
  for (const key of params.keys()) {
    if (/^Media(?:Url|ContentType)/i.test(key)) {
      const index=/^Media(?:Url|ContentType)([0-9])$/.exec(key);
      if (!index || Number(index[1])>=count) fail(400);
    }
  }
  for (let i = 0; i < count; i++) {
    if (params.getAll('MediaUrl'+i).length !== 1 || params.getAll('MediaContentType'+i).length !== 1) fail(400);
    let url;
    try { url = new URL(params.get('MediaUrl'+i)); } catch { fail(400); }
    const prefix = `/2010-04-01/Accounts/${settings.account}/Messages/${sid}/Media/`;
    const id = url.pathname.slice(prefix.length), mime = params.get('MediaContentType'+i).toLowerCase();
    if (url.origin !== 'https://api.twilio.com' || url.username || url.password || url.search || url.hash ||
        !url.pathname.startsWith(prefix) || !MEDIA.test(id) || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) fail(400);
    if (media.some(item => item.id === id)) fail(400);
    media.push({id, mime});
  }
  const choice = params.get('OptOutType');
  if (choice && !['STOP','START','HELP'].includes(choice)) fail(400);
  // Keep explicit stops even for unlinked or ambiguous senders and conflicting
  // provider metadata. Preserve the original body and never infer opt-in.
  const stop=/^(stop|stopall|unsubscribe|cancel|end|quit|revoke|optout)$/i.test(body.trim());
  return {sid, from, to, body, media, opt_out_type:stop?'STOP':(choice||null)};
}

export function receiveInboundMessage(request) {
  return receiveMessage(request, PRIMARY);
}

export function receiveFallbackMessage(request) {
  return receiveMessage(request, FALLBACK);
}

function pairedIngressEnabled() {
  return process.env.ARCTOS_SMS_FALLBACK_ENABLED === 'true' &&
    process.env.VERCEL_ENV === 'production' &&
    (process.env.VERCEL_TARGET_ENV === undefined || process.env.VERCEL_TARGET_ENV === 'production') &&
    process.env.ARCTOS_SMS_INBOUND_MODE === 'shared' &&
    /^[a-f0-9]{64}$/.test(process.env.ARCTOS_SMS_THREAD_KEY || '');
}

async function receiveMessage(request, callback) {
  // Both routes are closed by default, including on unhosted builds. Never
  // read a form, provider settings or database credentials while closed.
  if (!pairedIngressEnabled()) return response('Unavailable.', 503);
  if (request.method !== 'POST') return response('Method not allowed.', 405);
  const fallback = callback === FALLBACK;
  const threadKey = process.env.ARCTOS_SMS_THREAD_KEY;
  const signal = AbortSignal.any([request.signal,AbortSignal.timeout(12000)]);
  const verify = () => {
    signal.throwIfAborted();
    if (!pairedIngressEnabled() || threadKey !== process.env.ARCTOS_SMS_THREAD_KEY) fail();
  };
  try {
    const params = await formParameters(request,signal);
    verify();
    if (request.url!==callback || publicRequestUrl(request)!==callback ||
        !validateTwilioRequest(callback, params, request.headers.get('x-twilio-signature'))) {
      return response('Invalid Twilio signature', 403);
    }
    // Authenticate the complete form first. ErrorUrl is evidence only. Never
    // follow it or include failure metadata in a stored or forwarded message.
    if (fallback) {
      if (params.getAll('ErrorUrl').length !== 1 || params.get('ErrorUrl') !== PRIMARY ||
          params.getAll('ErrorCode').length !== 1 || !/^[1-9][0-9]{4}$/.test(params.get('ErrorCode'))) fail(400);
    } else if (params.has('ErrorUrl') || params.has('ErrorCode')) fail(400);
    const settings = messagingSettings(), incoming = incomingPayload(params, settings);
    const message = await providerMessage(incoming.sid, settings, signal);
    verify();
    if (message.direction !== 'inbound' || normalizeUsPhone(message.from) !== incoming.from ||
        normalizeUsPhone(message.to) !== incoming.to || (message.body ?? '') !== incoming.body ||
        !['number','string'].includes(typeof message.num_media) ||
        String(message.num_media)!==String(incoming.media.length)) fail(403);
    const occurred = new Date(message.date_sent || message.date_created || '');
    if (!Number.isFinite(occurred.getTime())) fail();
    if (privateLine(incoming.from)||privateLine(incoming.to)) {
      return new Response('<Response/>',{
        headers:{'Content-Type':'text/xml; charset=utf-8','Cache-Control':'private, no-store'}
      });
    }
    // The existing reminder scheduler reads these directly from the provider.
    // Do not send a personal note or a linking code to the partner directory.
    if (!incoming.opt_out_type && /^(?:link arctos\s+[0-9a-f]{12}$|note\s*[,，])/i.test(incoming.body.trim())) {
      const linked=await adminRest('/rest/v1/arctos_reminder_phone?select=phone&phone=eq.'+
        encodeURIComponent(incoming.from)+'&limit=1',{signal});
      verify();
      if(!Array.isArray(linked) || linked.length>1 || (linked.length && linked[0]?.phone!==incoming.from))fail();
      if(linked[0]?.phone===incoming.from)return new Response('<Response/>',{
        headers:{'Content-Type':'text/xml; charset=utf-8','Cache-Control':'private, no-store'}
      });
    }
    await verifyMedia(incoming,settings,signal);
    verify();
    const saved={...incoming,account_sid:settings.account,
      messaging_service_sid:message.messaging_service_sid||null,occurred_at:occurred.toISOString()};
    // Do not downgrade to a phone-only planner on a missing key or outage.
    // A trusted dependency's refusal is retryable, not a bad signature.
    const result=await routeSharedInbound(saved,{signal,verify}).catch(()=>fail());
    verify();
    if (result?.ok !== true) fail();
    // Empty TwiML acknowledges the stored event. It never sends an automatic reply.
    return new Response('<?xml version="1.0" encoding="UTF-8"?><Response/>', {
      headers:{'Content-Type':'text/xml; charset=utf-8','Cache-Control':'private, no-store'}
    });
  } catch (error) {
    const status = [400,403,413,415].includes(error?.status) ? error.status : 503;
    return response(status === 503 ? 'Inbound message could not be saved.' : 'Invalid incoming message.', status);
  }
}
