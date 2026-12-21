import {adminRest, canAccessClient, getAllClientPhones as clientDirectory, requireCrmUser as phoneUser} from './phone-access.js';
import {callerRows} from './phone-directory.js';
import {agencyAudio, verifyConnection} from './ringcentral-provider.js';
import {eligibleSyncEvents, eventPhone, strictPhone, uuid} from './ringcentral-shared.js';

const allowedAgent=uuid;

const deny=(status=404)=>{throw Object.assign(Error('Audio unavailable.'),{status});};
const fields='id,client_id,hidden_at,verified_extension_id,from_phone,';
const callFields=fields+'source,direction,to_phone,contact_phone,source_call_id,recording_id,started_at';
const voicemailFields=fields+'source_voicemail_id,audio_attachment_id,received_at';
const validId=id=>typeof id==='string'&&/^[1-9]\d{0,29}$/.test(id);

// Authorize both the event and its client under the caller's row policies.
// The full server-side directory is for detecting ambiguity, never for grants.
// Recheck the specific provider event as well as the client approval. An
// event can be quarantined while the matching client remains approved.
async function authorized(request,kind) {
  request.signal.throwIfAborted();
  const user=await phoneUser(request);
  if(!user?.id || user.profile?.id!==user.id || user.profile.active!==true)deny(403);
  const call=kind==='calls', ids=new URL(request.url).searchParams.getAll('id');
  if(ids.length!==1)deny(400);
  const id=ids[0];
  if(call?!validId(id):!uuid(id))deny(!call||!id?400:404);
  const selected=call?callFields:voicemailFields;
  const path='/rest/v1/ringcentral_'+kind+'?'+(call?'recording_id':'id')+'=eq.'+id+
    '&hidden_at=is.null&select='+selected+'&limit=2';
  const rows=await callerRows(path,user,request);
  const row=Array.isArray(rows)&&rows.length===1?rows[0]:null;
  if(!row || row.hidden_at!==null || !uuid(row.id) || !uuid(row.client_id) ||
     !row.verified_extension_id || row.verified_extension_id!==process.env.RINGCENTRAL_EXTENSION_ID ||
     (call ? (row.recording_id!==id || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.source_call_id||''))
           : (row.id!==id || !validId(row.source_voicemail_id) || !validId(row.audio_attachment_id))) ||
     !Number.isFinite(Date.parse(call?row.started_at:row.received_at)))deny();
  // Independently verified history can retain its original import label.
  // Neither label substitutes for a matching verified extension above.
  if(call && !['ringcentral','mayer_ringcentral'].includes(row.source))deny();
  const phone=eventPhone(kind,row);
  if(!phone)deny();
  const clients=await callerRows('/rest/v1/clients?id=eq.'+row.client_id+
    '&select=id,phone,assigned_agent_id&limit=2',user,request);
  const client=Array.isArray(clients)&&clients.length===1?clients[0]:null;
  if(client?.id!==row.client_id || !canAccessClient(user,client) ||
     !allowedAgent(client.assigned_agent_id) || strictPhone(client.phone)!==phone)deny();
  const matches=(await clientDirectory()).filter(c=>strictPhone(c.phone)===phone);
  if(matches.length!==1 || matches[0].id!==client.id ||
     matches[0].assigned_agent_id!==client.assigned_agent_id || !(await eligibleSyncEvents(kind,[row])).length)deny();
  // The caller may not see a second row, even if it points to the same media.
  // Veto ambiguous identifiers across the local table, including hidden rows.
  const key=call?'recording_id':'source_voicemail_id';
  const unique=await adminRest('/rest/v1/ringcentral_'+kind+'?'+key+'=eq.'+row[key]+'&select=id&limit=2',
    {signal:AbortSignal.any([request.signal,AbortSignal.timeout(7000)])});
  if(!Array.isArray(unique)||unique.length!==1||unique[0]?.id!==row.id)deny();
  request.signal.throwIfAborted();
  const identity=[user.id,user.profile.role,client.assigned_agent_id,...selected.split(',').map(k=>row[k])];
  return {row,identity};
}

// Never release the first byte while a provider download can still invalidate
// the decision. Bound memory per request, including for chunked responses.
async function readAudio(response,signal){
  const reader=response.body?.getReader();
  if(!reader)deny(502);
  const chunks=[];
  let size=0;
  try{
    for(;;){
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      if(done)break;
      if(!(value instanceof Uint8Array))deny(502);
      if(!value.byteLength)continue;
      size+=value.byteLength;
      if(size>64*1024*1024)deny(502);
      chunks.push(value);
    }
  }catch(error){
    await reader.cancel().catch(()=>{});
    throw error;
  }
  if(!size)deny(502);
  return chunks;
}

export async function playback(request,kind){
  try{
    request=new Request(request,{signal:AbortSignal.any([request.signal,AbortSignal.timeout(55000)])});
    const {row,identity}=await authorized(request,kind);
    const verify=verifyConnection();
    const response=await agencyAudio(kind,kind==='calls'?row.recording_id:row.source_voicemail_id,
      row.audio_attachment_id,row,request.signal);
    const chunks=await readAudio(response,request.signal);
    const fresh=await authorized(request,kind);
    verify();
    if(fresh.identity.some((v,i)=>v!==identity[i]))deny();
    // Stream the validated chunks without copying the entire recording twice.
    let index=0;
    const audio=new ReadableStream({
      pull(controller){
        if(index===chunks.length)return controller.close();
        controller.enqueue(chunks[index]);
        chunks[index++]=null;
      }
    });
    return new Response(audio,{headers:response.headers});
  }catch(error){
    const status=[400,401,403,404,429,502,503].includes(error?.status)?error.status:503;
    return Response.json({error:kind==='calls'?'Recording unavailable.':'Voicemail unavailable.'},
      {status,headers:{'Cache-Control':'private, no-store'}});
  }
}
