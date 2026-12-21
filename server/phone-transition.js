// Server-only transition. Deployment modes never come from a request. The
// database writer fence remains required across independently cached builds.
import {requireCrmUser} from './phone-access.js';
import {callerRows} from './phone-directory.js';
import {uuid} from './ringcentral-shared.js';
import {playback} from './ringcentral-playback.js';
import {serveLegacyAudio} from './legacy-audio.js';
import {verifyConnection} from './ringcentral-provider.js';

const closed=(status=503)=>Response.json({error:'Phone service unavailable.'},{
  status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
const enabled=()=>process.env.RINGCENTRAL_ENABLED==='true'&&
  process.env.RINGCENTRAL_SHARED_MAILBOX==='true'&&process.env.RINGCENTRAL_SHARED_EXTENSION_NUMBER==='101';
const inactive=v=>v===undefined||v==='false';

// An omitted mode retains the old writer only while native flags are off.
export function legacyMode(){
  return process.env.ARCTOS_PHONE_MODE===undefined&&inactive(process.env.RINGCENTRAL_ENABLED)&&
    inactive(process.env.RINGCENTRAL_SYNC_ENABLED);
}

export function verifyLegacy(request){
  if(!legacyMode()||request.signal.aborted)throw Object.assign(Error('Phone service unavailable.'),{status:503});
}

export async function routedSync(request,nativeSync){
  const current=process.env.ARCTOS_PHONE_MODE;
  const verify=()=>{
    if(!['mixed','native'].includes(current)||process.env.ARCTOS_PHONE_MODE!==current||
       !enabled()||process.env.RINGCENTRAL_SYNC_ENABLED!=='true'||request.signal.aborted)
      throw Object.assign(Error(),{status:503});
  };
  try{
    verify();
    const response=await nativeSync(request,verify);
    verify();
    response.headers.set('Cache-Control','private, no-store');
    return response;
  }catch{return closed();}
}

// Select a reader from a viewer-scoped row only. A specific reader must still
// reauthorize the event before and after downloading the complete response.
async function selected(request,kind,mode){
  const user=await requireCrmUser(request);
  const call=kind==='calls',ids=new URL(request.url).searchParams.getAll('id');
  const id=ids[0];
  if(ids.length!==1||(call?!/^[A-Za-z0-9_-]{1,128}$/.test(id):!uuid(id)))return null;
  const field=call?'recording_id':'id';
  const fields=call?'id,client_id,hidden_at,verified_extension_id,source,source_call_id,recording_id':
    'id,client_id,hidden_at,verified_extension_id,source_voicemail_id,audio_attachment_id';
  const rows=await callerRows('/rest/v1/ringcentral_'+kind+'?'+field+'=eq.'+id+'&hidden_at=is.null&select='+fields+'&limit=2',user,request);
  const row=Array.isArray(rows)&&rows.length===1?rows[0]:null;
  if(!row||row.hidden_at!==null||!uuid(row.id)||!uuid(row.client_id)||row[field]!==id)return null;
  const old=row.verified_extension_id===null;
  if(old){
    // No voicemail source marker exists on this schema. Existing voicemail
    // must be reconciled before switching from the original mode.
    if(!call||mode==='native'||row.source!=='mayer_ringcentral')return null;
  }else if(!enabled()||typeof row.verified_extension_id!=='string'||
    row.verified_extension_id!==process.env.RINGCENTRAL_EXTENSION_ID||
    (call&&!['mayer_ringcentral','ringcentral'].includes(row.source)))return null;
  return {old,identity:JSON.stringify([user.id,user.profile.role,...fields.split(',').map(k=>row[k])])};
}

export async function routedAudio(request,kind){
  const mode=process.env.ARCTOS_PHONE_MODE;
  if(!['drain','mixed','native'].includes(mode)||!['calls','voicemails'].includes(kind))return closed();
  let response;
  try{
    const verifyMode=()=>{
      if(process.env.ARCTOS_PHONE_MODE!==mode||request.signal.aborted)throw Error();
    };
    const first=await selected(request,kind,mode);
    if(!first)return closed(404);
    verifyMode();
    const verify=first.old?verifyMode:verifyConnection();
    response=first.old ? await serveLegacyAudio(request,'recordings',verifyMode) : await playback(request,kind);
    if(!response.ok)return response;
    const latest=await selected(request,kind,mode);
    verify();
    verifyMode();
    if(first.identity!==latest?.identity)throw Error();
    return response;
  }catch(error){
    await response?.body?.cancel().catch(()=>{});
    return closed([401,403,404].includes(error?.status)?error.status:503);
  }
}
