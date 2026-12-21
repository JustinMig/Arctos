// Delivery receipts are independent of inbound routing and outbound switches.
// The route chooses the database adapter. A form can never choose the agency.
const reply = (status, text) => new Response(text, {
  status, headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}
});
const invalid = () => reply(400,'Invalid callback');
const forbidden = () => reply(403,'Invalid Twilio signature or sender');
const unavailable = () => reply(503,'Status update unavailable');
const ok = () => reply(200,'OK');
const maximum = 65536;

async function readForm(request,signal) {
  const length=request.headers.get('content-length');
  if (!request.body || (length!==null && (!/^\d+$/.test(length) || Number(length)>maximum))) return null;
  const reader=request.body.getReader(), chunks=[];
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  try {
    let size=0;
    for (;;) {
      signal.throwIfAborted();
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>maximum) { cancel(); return null; }
      chunks.push(value);
    }
    signal.throwIfAborted();
    if (length!==null && Number(length)!==size) return null;
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  } finally { signal.removeEventListener('abort',cancel); }
}

export function receiptPhone(value) {
  const number=String(value||'').trim().replace(/[.\s()-]/g,'');
  const match=/^(?:\+?1)?([0-9]{10})$/.exec(number);
  return match ? '+1'+match[1] : '';
}

function single(params,fields) {
  const values=fields.filter(field=>params.has(field)).map(field=>params.get(field));
  return values.length && values.every(value=>value===values[0]) ? values[0] : '';
}

// Match only earlier states *in the write*. This also protects the second
// request in the Platinum bridge if delivery changes after its initial read.
const order=['accepted','scheduled','queued','sending','sent','delivered','read'];
const failed=new Set(['failed','undelivered','canceled']);
export const validSid = sid => typeof sid==='string' && /^(SM|MM)[a-fA-F0-9]{32}$/.test(sid);
export function deliveryChange(sid,sender,recipient,status,code) {
  const failure=failed.has(status);
  if (!validSid(sid) || (!order.includes(status) && !failure) ||
      !sender || receiptPhone(sender)!==sender || (recipient!==null && (!recipient || receiptPhone(recipient)!==recipient)) ||
      (code!==null && !/^\d{1,8}$/.test(code))) return null;
  const previous=order.slice(0,order.indexOf(failure?'delivered':status));
  const filters=new URLSearchParams({
    twilio_message_sid:'eq.'+sid, direction:'eq.outbound', from_number:'eq.'+sender,
    status:'in.('+previous.join(',')+')'
  });
  if (recipient!==null) filters.set('to_number','eq.'+recipient);
  const now=new Date().toISOString();
  return {previous,filters,body:{status,error_code:code,
    error_message:failure?'Provider could not deliver the message.':null,
    last_synced_at:now,updated_at:now}};
}

async function applyDeliveryStatus(params,adminRest,signal) {
  for (const field of ['AccountSid','MessagingServiceSid','MessageSid','SmsMessageSid','SmsSid',
    'MessageStatus','SmsStatus','From','To','ErrorCode']) {
    if (params.getAll(field).length>1) return invalid();
  }
  const sender=receiptPhone(process.env.TWILIO_PHONE_NUMBER);
  const account=process.env.TWILIO_ACCOUNT_SID?.trim();
  const service=process.env.TWILIO_MESSAGING_SERVICE_SID?.trim();
  if (!sender || !/^AC[a-fA-F0-9]{32}$/.test(account||'') || !/^MG[a-fA-F0-9]{32}$/.test(service||'')) return unavailable();
  if (params.get('AccountSid')!==account ||
      (params.has('MessagingServiceSid') && params.get('MessagingServiceSid')!==service) ||
      (params.has('From') && receiptPhone(params.get('From'))!==sender)) return forbidden();
  const sid=single(params,['MessageSid','SmsMessageSid','SmsSid']);
  const status=single(params,['MessageStatus','SmsStatus']);
  const recipient=params.has('To') ? receiptPhone(params.get('To')) : null;
  const change=deliveryChange(sid,sender,recipient,status,params.get('ErrorCode')||null);
  if (!change) return invalid();
  if (!change.previous.length) return ok();
  signal.throwIfAborted();
  await adminRest('/rest/v1/client_sms_messages?'+change.filters, {
    method:'PATCH',prefer:'return=minimal',signal,body:change.body
  });
  return ok();
}

export async function deliveryCallback(request,{expected,signature,publicRequestUrl,validateTwilioRequest,adminRest,forwardedUrls=[]}) {
  try {
    if (request.method!=='POST') return reply(405,'Method not allowed');
    const forwarded=request.headers.get('x-platinum-original-url');
    if (!signature || request.url!==expected || publicRequestUrl(request)!==expected ||
        (forwarded!==null && !forwardedUrls.includes(forwarded))) return forbidden();
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/x-www-form-urlencoded')
      return reply(415,'Form required');
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(12000)]);
    const params=await readForm(request,signal);
    if (!params) return reply(413,'Invalid form length');
    if (!validateTwilioRequest(forwarded||expected,params,signature)) return forbidden();
    return await applyDeliveryStatus(params,adminRest,signal);
  } catch { return unavailable(); }
}
