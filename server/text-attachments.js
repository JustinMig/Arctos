import {createAttachmentStore} from './attachment-store.js';
import {checkSendGate} from './emergency-gate.js';
import {requireCrmUser,SUPABASE_URL,adminRest} from './communications.js';
import {requireCrmUser as requirePlatinumUser} from './platinum-sms.js';

const store=scope=>createAttachmentStore({scope,supabaseUrl:SUPABASE_URL,origin:'https://mh.mayerig.com'});
const reply=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store'}});
const problem=err=>reply({error:err?.status===413?'Attachment exceeds 4 MB.':'Attachment unavailable.'},Number(err?.status)||502);

export async function uploadAttachment(request,scope){
  try{
    if(request.method!=='POST'||request.headers.get('x-crm-scope')!==scope)return reply({error:'Access denied.'},403);
    const user=await (scope==='arctos'?requireCrmUser:requirePlatinumUser)(request,{signal:AbortSignal.timeout(12000),namedOnly:true});
    if(user.profile.id!==user.id)return reply({error:'Access denied.'},403);
    await checkSendGate(adminRest);
    if(!['agent','owner','admin'].includes(user.profile.role))return reply({error:'Access denied.'},403);
    return reply(await store(scope).upload(request,user.id));
  }catch(error){return problem(error);}
}
export async function downloadAttachment(request){
  try{
    const scope=new URL(request.url).searchParams.get('scope');
    if(!['arctos','platinum'].includes(scope))return reply({error:'Attachment unavailable.'},404);
    return await store(scope).download(request);
  }catch(error){return problem(error);}
}
export async function resolveTextAttachment(user,scope,id){
  if(!id)return {attachment:null,mediaUrl:''};
  return store(scope).resolve(id,user.id);
}
