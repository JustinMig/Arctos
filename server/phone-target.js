import { createHash } from 'node:crypto';
import { viewerRows, viewerPhoneGrant } from './communications.js';
import { adminRest, canAccessClient, requireCrmUser, getAllClientPhones } from './phone-access.js';


const headers = {'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff'};
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[1-5][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const validId = value => typeof value==='string' && uuid.test(value);
const deny = (status=403) => { throw Object.assign(Error('Unavailable'),{status}); };
const one = rows => Array.isArray(rows) && rows.length===1 ? rows[0] : null;

async function requestedId(request,signal){
  if(request.method!=='POST') deny(405);
  if(!/^Bearer [^\s,]{1,16384}$/i.test(request.headers.get('authorization')||'')) deny(401);
  if(new URL(request.url).search || request.headers.get('sec-fetch-site')==='cross-site') deny(400);
  if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type')||'') ||
      request.headers.has('content-encoding')) deny(415);
  const bytes=new Uint8Array(256),length=request.headers.get('content-length');
  if(length!==null && (!/^\d+$/.test(length)||Number(length)>bytes.length)) deny(413);
  if(!request.body) deny(400);
  const reader=request.body.getReader();
  const stop=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',stop,{once:true});
  let n=0,raw,input;
  try {
    for(;;){
      signal.throwIfAborted();
      const {done,value}=await reader.read();
      if(done)break;
      if(!value.byteLength || n+value.byteLength>bytes.length){stop();deny(413);}
      bytes.set(value,n);n+=value.byteLength;
    }
  } finally {signal.removeEventListener('abort',stop);}
  signal.throwIfAborted();
  try {
    raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n));
    input=JSON.parse(raw);
  } catch {deny(400);}
  // The only two values are strings containing no colon. A third key,
  // including a duplicate silently accepted by JSON.parse, is invalid.
  if((length!==null&&Number(length)!==n) || raw.split(':').length!==3 ||
      input?.action!=='phone_target' || !validId(input.client_id) || Object.keys(input).length!==2)deny(400);
  return input.client_id;
}

async function check(request,id,signal){
  signal.throwIfAborted();
  const user=await requireCrmUser(request,{signal,namedOnly:true});
  if(!validId(user.id)||!['owner','admin','agent'].includes(user.profile.role))deny();
  signal.throwIfAborted();
  const bearer=request.headers.get('authorization');
  const row=one(await viewerRows('/rest/v1/clients?id=eq.'+id+
    '&select=id,assigned_agent_id,phone,status&limit=2',bearer,signal));
  if(row?.id!==id || !canAccessClient(user,row) || !validId(row.assigned_agent_id) ||
      !['active','inactive','prospect'].includes(row.status))deny();
  const agent=row.assigned_agent_id;
  const phone=strictPhone(row.phone);
  // Never use an arbitrary suffix or a number supplied by the browser.
  // Exclude the same private note line as the Office handoff.
  if(!phone || !/^\+?[\d.\s()-]+$/.test(row.phone.trim()) || !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(phone) ||
      createHash('sha256').update(phone.slice(2)).digest('hex')===
        '246b6988ae6f8e4684767675013107017686a2e8dba0bc4be67b8784fe51b1fa')deny();
  // Directory, owner and campaign reads use the service identity only to
  // veto access. A viewer may see only a subset of duplicate contacts or holds.
  const [directory,owners,holds,grants]=await Promise.all([
    getAllClientPhones(signal),
    adminRest('/rest/v1/profiles?id=eq.'+agent+'&select=id,active,role&limit=2',{signal}),
    adminRest('/rest/v1/campaign_members?select=id&client_id=eq.'+id+
      '&contact_status=eq.do_not_call&limit=1',{signal}),
    viewerPhoneGrant(id,bearer,signal)
  ]);
  signal.throwIfAborted();
  const owner=one(owners),grant=one(grants);
  const current=one(directory.filter(c=>strictPhone(c.phone)===phone));
  if(owner?.id!==agent || owner.active!==true || !['owner','agent'].includes(owner.role) ||
      !Array.isArray(holds) || holds.length || grant?.client_id!==id || Object.keys(grant).length!==1 ||
      current?.id!==id || current.assigned_agent_id!==agent)deny();
  return {viewer:user.id,role:user.profile.role,client:{id,phone,status:row.status,assigned_agent_id:agent}};
}

// Only a saved dial target. No provider request, sync, history or write.
export async function phoneTarget(request){
  try {
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(15000)]);
    const id=await requestedId(request,signal);
    const prior=await check(request,id,signal);
    const fresh=await check(request,id,signal);
    if(JSON.stringify(prior)!==JSON.stringify(fresh))deny();
    signal.throwIfAborted();
    return Response.json({client:fresh.client},{headers});
  }catch(error){
    const status=[400,401,403,405,413,415].includes(error?.status)?error.status:503;
    return Response.json({error:'Calling is unavailable.'},{status,headers});
  }
}

function strictPhone(value) {
  if (typeof value!=='string')return '';
  const compact=value.trim().replace(/[.\s()-]/g,'');
  const match=/^(?:\+?1)?(\d{10})$/.exec(compact);
  return match?'+1'+match[1]:'';
}
