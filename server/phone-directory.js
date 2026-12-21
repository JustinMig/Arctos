import {getAllClientPhones, canAccessClient} from './phone-access.js';
import {viewerRows} from './communications.js';
import {uuid} from './ringcentral-shared.js';
import {agencyHistory} from './ringcentral-provider.js';

// Include other agents' numbers when determining uniqueness. No data from
// this server-side directory is included in the API response.
export async function scopedPhoneRows(kind,user){
  const clients=await getAllClientPhones();
  const allowed=new Set(clients.filter(c=>canAccessClient(user,c)).map(c=>c.id));
  if(!allowed.size)return [];
  return (await agencyHistory(kind,clients)).filter(r=>allowed.has(r.client_id));
}

// The Arctos legacy adminRest client always uses elevated privileges.
// Only fetch specific phone records under the actual caller's identity.
export async function callerRows(path,user,request){
  const authorization=request.headers.get('authorization')||'';
  if(!user.id || !/^Bearer \S+$/i.test(authorization))throw Object.assign(Error(),{status:401});
  const url=new URL(path,'https://local.invalid');
  if(url.origin!=='https://local.invalid'||url.pathname+url.search!==path || !/^\/rest\/v1\/(clients|ringcentral_calls|ringcentral_voicemails)$/.test(url.pathname))
    throw Error('Invalid phone query');
  return viewerRows(path,authorization,AbortSignal.any([request.signal,AbortSignal.timeout(7000)]));
}

// Resolve small groups of previously mapped clients under caller RLS.
export async function getPhoneClients(ids,user,request){
  if(!ids.length)return [];
  if(ids.length>75 || !ids.every(uuid))throw Error('Invalid phone lookup');
  const rows=await callerRows('/rest/v1/clients?id=in.('+ids.join(',')+')&select=id,phone,assigned_agent_id',user,request);
  if(!Array.isArray(rows))throw Object.assign(Error('Phone directory unavailable.'),{status:503});
  return rows.filter(c=>ids.includes(c.id) && uuid(c.assigned_agent_id) && canAccessClient(user,c));
}
