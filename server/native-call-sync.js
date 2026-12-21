import { saveHistory } from './ringcentral-history.js';
import { requireCrmUser, adminRest } from './phone-access.js';

import {verifySyncConnection} from './ringcentral-provider.js';
import {strictPhone, eventPhone} from './ringcentral-shared.js';
import {scopedPhoneRows,getPhoneClients as getClients} from './phone-directory.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function cleanCall(row) {
  if (!row || !UUID.test(String(row.client_id || '')) || !row.source_call_id) return null;
  const direction = row.direction === 'Inbound' ? 'Inbound' : row.direction === 'Outbound' ? 'Outbound' : null;
  if (!direction) return null;
  const started = new Date(row.started_at || '');
  if (Number.isNaN(started.getTime())) return null;
  return {
    client_id: String(row.client_id),
    source_call_id: String(row.source_call_id),
    direction,
    result: row.result ? String(row.result) : null,
    started_at: started.toISOString(),
    duration_seconds: Math.max(0, Math.round(Number(row.duration_seconds || 0))),
    contact_phone: row.contact_phone ? String(row.contact_phone) : null,
    from_phone: row.from_phone ? String(row.from_phone) : null,
    to_phone: row.to_phone ? String(row.to_phone) : null,
    recording_id: row.recording_id ? String(row.recording_id) : null,
    source: 'ringcentral',
    verified_extension_id:process.env.RINGCENTRAL_EXTENSION_ID?.trim(),
    updated_at: new Date().toISOString()
  };
}

export async function GET(request,verifyMode) {
  try {
    const user = await requireCrmUser(request);
    if (process.env.RINGCENTRAL_ENABLED!=='true') throw Object.assign(new Error('Disabled'),{status:503});
    const verifyProvider=verifySyncConnection();
    const verify=()=>{verifyMode();verifyProvider();};
    verify();
    const calls=(await scopedPhoneRows('calls',user)).map(cleanCall).filter(Boolean);
    const allowed = new Map();
    const ids = [...new Set(calls.map(call => call.client_id))];
    for (let offset = 0; offset < ids.length; offset += 75) {
      for (const client of await getClients(ids.slice(offset, offset + 75), user, request)) allowed.set(client.id,strictPhone(client.phone));
    }
    const visible=calls.filter(row=>allowed.get(row.client_id) &&
      allowed.get(row.client_id)===eventPhone('calls',row));
    const saved=await saveHistory('calls',visible,adminRest,verify);
    return Response.json({ ok: true, matched: saved.length, recordings: saved.filter(call => call.recording_id).length },{headers:{'Cache-Control':'private, no-store'}});
  } catch (error) {
    const status = Number(error?.status) || 500;
    return Response.json({ error: status===401?'Sign in to Arctos.':status===503?'RingCentral is unavailable.':'RingCentral call sync failed.' }, { status });
  }
}
