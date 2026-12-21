import { adminRest, canAccessClient, requireCrmUser, viewerRows } from './communications.js';

const BRIDGE = 'https://crm.mayerig.com/api/mh-ringcentral/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECORDING = /^[a-z0-9_-]{1,128}$/i;
const NUMERIC = /^[0-9]{1,30}$/;
const MAX_BYTES = 64 * 1024 * 1024;
const headers = { 'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff' };
const unavailable = status => Response.json({error:'Audio unavailable.'}, {status,headers});
const one = rows => Array.isArray(rows) && rows.length === 1 ? rows[0] : null;

function phone(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^\+?[\d. ()-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g,'');
  if (/^1\d{10}$/.test(digits)) return digits.slice(1);
  return !raw.startsWith('+') && /^\d{10}$/.test(digits) ? digits : '';
}

async function visibleAudio(request, authorization, call, id, signal) {
  const user = await requireCrmUser(request, { signal });
  if (user.id !== user.profile.id) return null;
  const table = call ? 'ringcentral_calls' : 'ringcentral_voicemails';
  const column = call ? 'recording_id' : 'id';
  const fields = call
    ? 'source,source_call_id,recording_id,direction,contact_phone,from_phone,to_phone,started_at'
    : 'source_voicemail_id,audio_attachment_id,from_phone,received_at';
  const row = one(await viewerRows(`/rest/v1/${table}?${column}=eq.${encodeURIComponent(id)}&hidden_at=is.null&select=id,client_id,hidden_at,verified_extension_id,${fields}&limit=2`, authorization, signal));
  if (!row || row[column] !== id || row.hidden_at !== null || !UUID.test(row.id) || !UUID.test(row.client_id)) return null;
  // The old bridge serves one mailbox. Never resolve an independently
  // verified extension's identifier against that legacy mailbox.
  if (row.verified_extension_id !== null || (call && row.source !== 'mayer_ringcentral')) return null;
  const external = !call || row.direction === 'Inbound' ? row.from_phone
    : row.direction === 'Outbound' ? row.to_phone : null;
  const number = phone(external);
  const source = call ? row.recording_id : row.source_voicemail_id;
  if (!number || !Number.isFinite(Date.parse(call ? row.started_at : row.received_at))) return null;
  if (call) {
    if (phone(row.contact_phone) !== number || typeof row.source_call_id !== 'string' || !row.source_call_id.trim()) return null;
  } else if (typeof source !== 'string' || !NUMERIC.test(source) ||
      typeof row.audio_attachment_id !== 'string' || !NUMERIC.test(row.audio_attachment_id)) return null;

  const client = one(await viewerRows(`/rest/v1/clients?id=eq.${row.client_id}&select=id,phone,assigned_agent_id&limit=2`, authorization, signal));
  if (!client || client.id !== row.client_id || !UUID.test(client.assigned_agent_id) ||
      !canAccessClient(user,client) || phone(client.phone) !== number) return null;

  // A caller may see only one of two conflicting rows. A privileged ID-only
  // read can veto playback, never grant it. Include hidden duplicates.
  const key = call ? 'recording_id' : 'source_voicemail_id';
  const unique = one(await adminRest(`/rest/v1/${table}?${key}=eq.${encodeURIComponent(source)}&select=id&limit=2`, { signal }));
  if (unique?.id !== row.id) return null;
  const identity = [user.id, user.profile.role, client.assigned_agent_id, number,
    row.id, row.client_id, row.verified_extension_id, ...fields.split(',').map(field => row[field])];
  return { source, attachment: row.audio_attachment_id, identity: JSON.stringify(identity) };
}

// No audio goes to a client until the complete download and second access check.
// Bound memory for long or malformed upstream responses. Never spool to disk.
async function download(response) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.status !== 200 || response.redirected || !response.body ||
      (type && !/^audio\/[a-z0-9.+-]+$/.test(type) && type !== 'application/octet-stream') ||
      Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  if (!size) return null;
  return {type:type?.startsWith('audio/') ? type : null, chunks};
}

export async function serveLegacyAudio(request, kind, verify = () => {
  if (process.env.ARCTOS_PHONE_MODE !== undefined ||
      ![undefined,'false'].includes(process.env.RINGCENTRAL_ENABLED) ||
      ![undefined,'false'].includes(process.env.RINGCENTRAL_SYNC_ENABLED)) throw Error();
}) {
  try {
    const authorization = request.headers.get('authorization') || '';
    if (!/^Bearer \S+$/i.test(authorization)) return unavailable(401);
    const call = kind === 'recordings';
    const ids = new URL(request.url).searchParams.getAll('id');
    const id = ids[0] || '';
    if (ids.length !== 1 || !(call ? RECORDING : UUID).test(id)) return unavailable(400);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(55000)]);
    const before = await visibleAudio(request,authorization,call,id,signal);
    if (!before) return unavailable(404);
    signal.throwIfAborted();
    verify();
    const bridgeHeaders = { Authorization: authorization };
    if (!call) bridgeHeaders['X-CRM-Attachment-ID'] = before.attachment;
    const response = await fetch(BRIDGE + kind + '/' + encodeURIComponent(before.source), {
      headers:bridgeHeaders, cache:'no-store', redirect:'error',
      signal:AbortSignal.any([signal, AbortSignal.timeout(call ? 25000 : 28000)])
    });
    const audio = await download(response);
    if (!audio) return unavailable(response.status === 404 ? 404 : 502);
    const after = await visibleAudio(request,authorization,call,id,signal);
    signal.throwIfAborted();
    verify();
    if (after?.identity !== before.identity) return unavailable(404);
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of audio.chunks) controller.enqueue(chunk);
        controller.close();
      }
    }), {headers:{
      ...headers,
      'Content-Type':audio.type || (call ? 'audio/mpeg' : 'audio/wav'),
      'Content-Disposition':call ? `inline; filename="ringcentral-${id}.mp3"` : 'inline; filename="voicemail.wav"'
    }});
  } catch (error) {
    return unavailable([401,403].includes(error?.status) ? error.status : 503);
  }
}
