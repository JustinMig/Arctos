import { saveHistory } from './ringcentral-history.js';
import {requireCrmUser, adminRest} from './phone-access.js';

import {verifySyncConnection} from './ringcentral-provider.js';
import {strictPhone, eventPhone} from './ringcentral-shared.js';
import {scopedPhoneRows,getPhoneClients as getClients} from './phone-directory.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request,verifyMode){
 try{
  const user=await requireCrmUser(request);
  if(process.env.RINGCENTRAL_ENABLED!=='true')throw Object.assign(new Error('Disabled'),{status:503});
  const verifyProvider=verifySyncConnection();
  const verify=()=>{verifyMode();verifyProvider();};
  verify();
  const rows=(await scopedPhoneRows('voicemails',user)).map(row=>{
   if(!UUID.test(String(row.client_id||''))||!/^\d{1,30}$/.test(String(row.source_voicemail_id||'')))return null;
   const received=new Date(row.received_at||'');
   if(Number.isNaN(received.getTime()))return null;
   return {client_id:row.client_id,source_voicemail_id:String(row.source_voicemail_id),
    verified_extension_id:process.env.RINGCENTRAL_EXTENSION_ID?.trim(),
    received_at:received.toISOString(),from_phone:row.from_phone||null,
    duration_seconds:Math.max(0,Math.round(Number(row.duration_seconds||0))),
    audio_attachment_id:row.audio_attachment_id?String(row.audio_attachment_id):null,
    read_status:row.read_status||null,updated_at:new Date().toISOString()};
  }).filter(Boolean);
  const ids=[...new Set(rows.map(row=>row.client_id))];
  const allowed=new Map();
  for(let i=0;i<ids.length;i+=75)for(const client of await getClients(ids.slice(i,i+75),user,request))allowed.set(client.id,strictPhone(client.phone));
  const visible=rows.filter(row=>allowed.get(row.client_id) &&
    allowed.get(row.client_id)===eventPhone('voicemails',row));
  const saved=await saveHistory('voicemails',visible,adminRest,verify);
  return Response.json({ok:true,matched:saved.length},{headers:{'Cache-Control':'private, no-store'}});
 }catch(error){return Response.json({error:error?.status===401?'Sign in to Arctos.':error?.status===503?'RingCentral is unavailable.':'Voicemail sync failed.'},{status:Number(error?.status)||500});}
}
