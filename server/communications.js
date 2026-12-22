import {checkSendGate} from './emergency-gate.js';
import crypto from 'node:crypto';
import { providerPage, storeHistory } from './twilio-history.js';
import { receiptPhone } from './twilio-delivery.js';

export const SUPABASE_URL = 'https://bogusfmvdrlvxscopgaw.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_0g4-uBS_I8wJnBdLbtbriA_vFngXi46';
const INTEGRATION_START = '2026-09-15T07:50:00.000Z';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

export function normalizeUsPhone(value) {
  const raw = String(value || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (raw.startsWith('+') && digits.length >= 10) return `+${digits}`;
  return '';
}

export function phone10(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function secretKey() {
  return required('SUPABASE_SECRET_KEY');
}

// Playback supplies one deadline for its entire authorization and download
// sequence. Preserve local timeouts and default behavior for other callers.
function requestLimits(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return { signal: timeout };
  signal.throwIfAborted();
  return { signal: AbortSignal.any([signal, timeout]), redirect: 'error' };
}

export async function adminRest(path, { method = 'GET', body, prefer = '', signal } = {}) {
  const headers = {
    apikey: secretKey(),
    Accept: 'application/json'
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const response = await fetch(`${SUPABASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store', ...requestLimits(signal, 25000)
  });
  if (response.status === 204) return null;
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
  if (!response.ok) {
    const message = payload?.message || payload?.hint || (typeof payload === 'string' ? payload : '') || `Database request failed (${response.status}).`;
    throw new Error(message);
  }
  return payload;
}

// Playback must see exactly the rows available to the signed-in viewer.
// A missing or rejected session is never retried with the service credential.
export async function viewerRows(path, authorization, signal) {
  if (!/^Bearer \S+$/i.test(authorization) || !path.startsWith('/rest/v1/')) throw new Error('Session required.');
  const response = await fetch(SUPABASE_URL + path, {
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: authorization, Accept: 'application/json' },
    redirect: 'error', cache: 'no-store', ...requestLimits(signal, 10000)
  });
  if (response.status !== 200 || response.redirected) throw new Error('Viewer access unavailable.');
  return response.json();
}

// A single, read-only RPC under the bearer. The service role cannot establish
// that the requesting user is entitled to use this client's shared number.
export async function viewerPhoneGrant(id, authorization, signal) {
  if (!/^Bearer \S+$/i.test(authorization)) throw new Error('Session required.');
  const response = await fetch(SUPABASE_URL + '/rest/v1/rpc/shared_line_eligible_clients', {
    method: 'POST', body: JSON.stringify({p_ids:[id]}),
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: authorization,
      'Content-Type':'application/json', Accept:'application/json' },
    redirect: 'error', cache: 'no-store', ...requestLimits(signal, 10000)
  });
  if (response.status !== 200 || response.redirected) throw new Error('Viewer access unavailable.');
  return response.json();
}

export async function requireCrmUser(request, { signal, namedOnly = false } = {}) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) throw Object.assign(new Error('Sign in to Mayer MIG CRM first.'), { status: 401 });

  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${token}`
    },
    cache: 'no-store', ...requestLimits(signal, 25000)
  });
  const user = await userResponse.json().catch(() => ({}));
  if (namedOnly && (userResponse.status !== 200 || userResponse.redirected || user?.is_anonymous))
    throw Object.assign(new Error('Session required.'), { status: 401 });
  if (!userResponse.ok || !user?.id) throw Object.assign(new Error('Your Mayer MIG CRM session has expired. Sign in again.'), { status: 401 });

  const profiles = await adminRest(`/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,full_name,role,active&limit=1`, { signal });
  const profile = Array.isArray(profiles) ? profiles[0] : null;
  if (!profile?.active) throw Object.assign(new Error('This Mayer MIG CRM user is not active.'), { status: 403 });
  return { id: user.id, email: user.email || '', profile };
}

export function canAccessClient(user, client) {
  return Boolean(user?.id && user?.profile?.active && client &&
    (['owner','admin'].includes(user.profile.role) || client.assigned_agent_id === user.id));
}
export function requireCrmAdmin(user) {
  if (!user?.profile?.active || !['owner','admin'].includes(user.profile.role)) {
    throw Object.assign(new Error('Owner or administrator access is required.'), { status:403 });
  }
}
export async function getClient(clientId, user) {
  if (!UUID.test(String(clientId || ''))) return null;
  const rows = await adminRest(`/rest/v1/clients?id=eq.${encodeURIComponent(clientId)}&select=id,first_name,last_name,phone,assigned_agent_id,status&limit=1`);
  const client = Array.isArray(rows) ? rows[0] || null : null;
  return canAccessClient(user, client) ? client : null;
}

export async function getClients(clientIds, user) {
  const ids = Array.from(new Set((clientIds || []).map(String).filter(id => UUID.test(id)))).slice(0, 250);
  if (!ids.length) return [];
  const rows = [];
  for (let i = 0; i < ids.length; i += 75) {
    const chunk = ids.slice(i, i + 75);
    const data = await adminRest(`/rest/v1/clients?id=in.(${chunk.join(',')})&select=id,first_name,last_name,phone,assigned_agent_id,status`);
    if (Array.isArray(data)) rows.push(...data);
  }
  return rows.filter(client => canAccessClient(user, client));
}

async function getAllClientPhones() {
  const clients=[],seen=new Set();
  for(let offset=0;offset<100000;offset+=500){
    const page=await adminRest('/rest/v1/clients?select=id,phone,assigned_agent_id&phone=not.is.null&order=id&limit=500&offset='+offset);
    if(!Array.isArray(page)||page.length>500)break;
    for(const row of page){
      if(!UUID.test(row?.id)||seen.has(row.id))throw Error('Unable to verify the client directory.');
      seen.add(row.id);clients.push(row);
    }
    if(page.length<500)return clients;
  }
  throw Error('Unable to verify the client directory.');
}

function twilioConfig() {
  return {
    accountSid: required('TWILIO_ACCOUNT_SID'),
    authToken: required('TWILIO_AUTH_TOKEN'),
    messagingServiceSid: required('TWILIO_MESSAGING_SERVICE_SID'),
    officeNumber: normalizeUsPhone(required('TWILIO_PHONE_NUMBER'))
  };
}

async function twilioRequest(pathOrUrl, { method = 'GET', form } = {}) {
  const { accountSid, authToken } = twilioConfig();
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `https://api.twilio.com${pathOrUrl}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
    },
    body: form ? form.toString() : undefined,
    cache: 'no-store', signal: AbortSignal.timeout(25000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(String(payload?.message || `Twilio request failed (${response.status}).`));
    error.code = payload?.code ? String(payload.code) : '';
    throw error;
  }
  return payload;
}

function dateFloor(daysBack) {
  const d = new Date(Date.now() - daysBack * 86400000);
  return d.toISOString().slice(0, 10);
}

async function listTwilioMessages(filters = {}, { daysBack = 365, maxPages = 3, pageSize = 200 } = {}) {
  const { accountSid } = twilioConfig();
  const params = new URLSearchParams();
  params.set('PageSize', String(pageSize));
  params.set('DateSent>=', dateFloor(daysBack));
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  let next = `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json?${params.toString()}`;
  const messages = [];
  for (let page = 0; next && page < maxPages; page += 1) {
    const payload = await twilioRequest(next);
    if (Array.isArray(payload.messages)) messages.push(...payload.messages);
    next = payload.next_page_uri || '';
  }
  return messages;
}

function twilioOccurredAt(message) {
  const value = message.date_sent || message.date_created || message.date_updated;
  const d = value ? new Date(value) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function storedMessage(message, client, userId) {
  const { officeNumber } = twilioConfig();
  const from = normalizeUsPhone(message.from || '');
  const to = normalizeUsPhone(message.to || '');
  const direction = from === officeNumber ? 'outbound' : 'inbound';
  return {
    client_id: client.id,
    user_id: client.assigned_agent_id || userId || null,
    direction,
    body: String(message.body || ''),
    from_number: from || String(message.from || '') || null,
    to_number: to || String(message.to || '') || null,
    twilio_message_sid: String(message.sid || ''),
    status: String(message.status || (direction === 'inbound' ? 'received' : 'sent')),
    error_code: message.error_code === null || message.error_code === undefined ? null : String(message.error_code),
    error_message: message.error_message ? String(message.error_message) : null,
    occurred_at: twilioOccurredAt(message),
    last_synced_at: new Date().toISOString()
  };
}

export async function syncClientMessages(client, userId) {
  const clientPhone = receiptPhone(client?.phone);
  if (!clientPhone) return { synced: 0, reason: 'no_phone' };
  const matches=(await getAllClientPhones()).filter(row=>receiptPhone(row.phone)===clientPhone);
  if(matches.length!==1||matches[0].id!==client.id||matches[0].assigned_agent_id!==client.assigned_agent_id)
    return {synced:0,reason:'ambiguous_phone'};
  const { officeNumber } = twilioConfig();
  const [toClient, fromClient] = await Promise.all([
    listTwilioMessages({ To: clientPhone }, { daysBack: 365, maxPages: 3, pageSize: 200 }),
    listTwilioMessages({ From: clientPhone }, { daysBack: 365, maxPages: 3, pageSize: 200 })
  ]);
  const seen = new Map();
  for (const message of providerPage([...toClient,...fromClient],twilioConfig())) {
    const from = normalizeUsPhone(message.from || '');
    const to = normalizeUsPhone(message.to || '');
    if (!message.sid) continue;
    if (!((from === officeNumber && to === clientPhone) || (from === clientPhone && to === officeNumber))) continue;
    seen.set(message.sid, message);
  }
  const records = Array.from(seen.values()).map(message => storedMessage(message, client, userId));
  return storeHistory(records,adminRest,officeNumber,INTEGRATION_START);
}

export async function syncRecentMessages(userId, user) {
  const { officeNumber } = twilioConfig();
  const [messages, clients] = await Promise.all([
    listTwilioMessages({}, { daysBack: 45, maxPages: 4, pageSize: 200 }),
    getAllClientPhones()
  ]);
  const phoneMap = new Map();
  for (const client of clients) {
    const key = receiptPhone(client.phone);
    if (!key) continue;
    if (!phoneMap.has(key)) phoneMap.set(key, []);
    phoneMap.get(key).push(client);
  }
  const records = [];
  let skipped = 0;
  for (const message of providerPage(messages,twilioConfig())) {
    const from = normalizeUsPhone(message.from || '');
    const to = normalizeUsPhone(message.to || '');
    if (from !== officeNumber && to !== officeNumber) continue;
    const counterpart = from === officeNumber ? to : from;
    const matches = phoneMap.get(counterpart) || [];
    if (matches.length !== 1) { skipped += 1; continue; }
    if (!canAccessClient(user, matches[0])) continue;
    records.push(storedMessage(message, matches[0], userId));
  }
  return { ...await storeHistory(records,adminRest,officeNumber,INTEGRATION_START), skipped };
}

export async function sendClientSms(client, userId, messageBody, {attachment=null,mediaUrl='',operationId=''}={}) {
  if(String(client.status||'').toLowerCase()==='deceased')throw Object.assign(new Error('Deceased clients cannot be texted.'),{status:400});
  const stopped=await adminRest('/rest/v1/rpc/bulk_sms_opted_out_clients',{method:'POST',body:{p_ids:[client.id]}});
  if(stopped?.some(row=>row.client_id===client.id))throw Object.assign(new Error('This client has opted out of texts.'),{status:400});
  const caption = String(messageBody || '').trim();
  const body = attachment?.kind==='file' ? [caption,attachment.url].filter(Boolean).join('\n') : caption;
  if (!body && !mediaUrl) throw new Error('Enter a message or attach a photo.');
  if (caption.length > 1500) throw new Error('Message is too long.');
  const to = normalizeUsPhone(client?.phone || '');
  if (!to) throw new Error('This client does not have a valid U.S. mobile number.');
  const { accountSid, messagingServiceSid, officeNumber } = twilioConfig();
  const now = new Date().toISOString();
  if(operationId){
    if(!UUID.test(operationId))throw Object.assign(new Error('Invalid message identifier.'),{status:400});
    const existing=await adminRest('/rest/v1/client_sms_messages?id=eq.'+operationId+'&select=id,client_id,user_id,body,text_attachment,status,twilio_message_sid&limit=1');
    const prior=existing?.[0];
    if(prior){
      if(prior.user_id!==userId || prior.client_id!==client.id || prior.body!==body || (prior.text_attachment?.id||'')!==(attachment?.id||''))throw Object.assign(new Error('Message identifier is already in use.'),{status:409});
      return {id:prior.id,status:prior.status,sid:prior.twilio_message_sid,alreadySaved:true};
    }
  }
  const permission = await checkSendGate(adminRest);
  const inserted = await adminRest('/rest/v1/client_sms_messages', {
    method: 'POST',
    body: {
      ...(operationId?{id:operationId}:{}),
      text_attachment:attachment,
      client_id: client.id,
      user_id: userId,
      direction: 'outbound',
      body,
      from_number: officeNumber || null,
      to_number: to,
      status: 'sending',
      read_at: now,
      origin: 'mh',
      occurred_at: now,
      updated_at: now
    },
    prefer: 'return=representation'
  });
  const row = Array.isArray(inserted) ? inserted[0] : null;
  if (!row?.id) throw new Error('Unable to create the M&H text record.');

  try {
    const form = new URLSearchParams();
    form.set('To', to);
    if(body)form.set('Body', body);
    if(mediaUrl)form.set('MediaUrl',mediaUrl);
    form.set('MessagingServiceSid', messagingServiceSid);
    form.set('StatusCallback', 'https://mh.mayerig.com/api/twilio-status');
    await checkSendGate(adminRest,permission);
    const sent = await twilioRequest(`/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, { method: 'POST', form });
    const occurredAt = twilioOccurredAt(sent);
    await adminRest(`/rest/v1/client_sms_messages?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      body: {
        twilio_message_sid: sent.sid || null,
        status: sent.status || 'queued',
        from_number: normalizeUsPhone(sent.from || '') || officeNumber || null,
        to_number: normalizeUsPhone(sent.to || '') || to,
        occurred_at: occurredAt,
        last_synced_at: now,
        updated_at: now
      },
      prefer: 'return=minimal'
    });
    return { id: row.id, sid: sent.sid || '', status: sent.status || 'queued', to };
  } catch (error) {
    await adminRest(`/rest/v1/client_sms_messages?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      body: {
        status: 'failed',
        error_code: error?.code ? String(error.code) : null,
        error_message: error instanceof Error ? error.message : 'Unable to send text.',
        updated_at: new Date().toISOString()
      },
      prefer: 'return=minimal'
    }).catch(() => null);
    throw error;
  }
}

export function publicRequestUrl(request) {
  const parsed = new URL(request.url);
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || parsed.host;
  const proto = request.headers.get('x-forwarded-proto') || parsed.protocol.replace(':', '') || 'https';
  return `${proto}://${host}${parsed.pathname}${parsed.search}`;
}

export function validateTwilioRequest(url, params, signature) {
  const authToken = process.env.TWILIO_AUTH_TOKEN || '';
  if (!authToken || !signature) return false;
  const keys = Array.from(new Set(Array.from(params.keys()))).sort();
  let payload = url;
  for (const key of keys) {
    const values = params.getAll(key).sort();
    for (const value of values) payload += `${key}${value}`;
  }
  const expected = crypto.createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

export async function smsConnectionStatus() {
  const {messagingServiceSid,officeNumber}=twilioConfig();
  const senders=await twilioRequest('https://messaging.twilio.com/v1/Services/'+encodeURIComponent(messagingServiceSid)+'/PhoneNumbers?PageSize=100');
  const sender=(senders.phone_numbers||[]).find(row=>normalizeUsPhone(row.phone_number)===officeNumber);
  if(!sender)throw new Error('The office texting number is unavailable.');
  return {connected:true,phoneNumber:officeNumber,mms:!!sender.capabilities?.mms};
}
