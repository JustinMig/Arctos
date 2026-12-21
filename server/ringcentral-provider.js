// Server-only RingCentral adapter. It never receives an end user's session.
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';

const platform = 'https://platform.ringcentral.com';
const base = '/restapi/v1.0/account/~';
const self = base+'/extension/~';
// RingCentral's recording OAuth scope is singular. The personal call log
// permission in the user authorization profile is plural.
const appScopes = ['ReadAccounts','ReadCallLog','ReadCallRecording','ReadMessages'];
const userPermissions = ['ReadCallLog','ReadCallRecordings','ReadMessages'];
// This opt-in describes a specific reviewed assignment. The provider grants
// remain broader than the URLs the adapter is allowed to use.
const reviewedScopes = {ReadCallLog:'Account',ReadCallRecordings:'AllExtensions',ReadMessages:'Account'};
const digits = value => ((typeof value==='number' && Number.isSafeInteger(value)) ||
  typeof value==='string') && /^[1-9][0-9]{0,29}$/.test(String(value));
const idOK = value => /^[A-Za-z0-9_-]{1,128}$/.test(String(value||''));
const seconds = value => Math.min(86400,Math.max(0,Math.round(Number(value)||0)));
const ten = value => String(value||'').trim().replace(/[.\s()-]/g,'').replace(/^(?:\+?1)?(\d{10})$/, '$1');
const fail = (status=502,message='Phone provider unavailable.') => {
  throw Object.assign(new Error(message),{status});
};
// These independent assignments belong to this release, never to the caller
// or to the credential bundle. Check them again before using a cached token.
function settings(metadataOnly=false){
  const env=process.env;
  const id=env.RINGCENTRAL_CLIENT_ID, secret=env.RINGCENTRAL_CLIENT_SECRET;
  const jwt=env.RINGCENTRAL_JWT, ext=env.RINGCENTRAL_EXTENSION_ID;
  const account=env.ARCTOS_EXPECTED_RINGCENTRAL_ACCOUNT_ID;
  const approved=env.ARCTOS_EXPECTED_RINGCENTRAL_EXTENSION_ID;
  const otherAccount=env.PLATINUM_EXPECTED_RINGCENTRAL_ACCOUNT_ID;
  const otherExtension=env.PLATINUM_EXPECTED_RINGCENTRAL_EXTENSION_ID;
  const expectedApp=env.ARCTOS_EXPECTED_RINGCENTRAL_CLIENT_ID_SHA256;
  const mode=env.RINGCENTRAL_SHARED_MAILBOX;
  const shared=mode==='true';
  const number=env.RINGCENTRAL_SHARED_EXTENSION_NUMBER;
  const enabled=metadataOnly===true
    ? env.RINGCENTRAL_ENABLED==='false' && [undefined,'false'].includes(env.RINGCENTRAL_SYNC_ENABLED) && number==='101'
    : env.RINGCENTRAL_ENABLED==='true';
  const partnerConfigured=otherAccount!==undefined || otherExtension!==undefined;
  // Sharing requires both independent approvals to name the exact same
  // mailbox. Never infer approval from the line, token, or request.
  const same=otherAccount===account && otherExtension===ext;
  if(!enabled || [id,secret,jwt].some(v=>!v||!/^[!-~]+$/.test(v)) ||
      id.includes(':') || !digits(account) || !digits(ext) || ext!==approved ||
      (number!==undefined && (number!=='101' || !shared)) ||
      (mode!==undefined && mode!=='false' && !shared) ||
      (partnerConfigured && (!digits(otherAccount) || !digits(otherExtension))) ||
      same!==shared ||
      (shared && expectedApp!==createHash('sha256').update(id,'utf8').digest('hex')) ||
      (env.RINGCENTRAL_SERVER_URL && env.RINGCENTRAL_SERVER_URL.replace(/\/$/,'')!==platform) ||
      env.NODE_TLS_REJECT_UNAUTHORIZED==='0' || env.NODE_DEBUG || env.NODE_DEBUG_NATIVE)
    fail(503,'RingCentral is not configured for this agency.');
  const root=number ? '/restapi/v1.0/account/'+account : base;
  return {id,secret,jwt,ext,account,shared,otherAccount,otherExtension,number,root,extension:root+'/extension/'+ext};
}
let session,refresh,assignment;
async function request(url,options){
  let res;
  try {
    const deadline=AbortSignal.timeout(12000);
    res=await fetch(url,{...options,redirect:'error',cache:'no-store',
      signal:options?.signal?AbortSignal.any([options.signal,deadline]):deadline});
  } catch {fail();}
  if(!res.ok || res.redirected){
    await res.body?.cancel().catch(()=>{});
    if(res.status===401||res.status===403)session=undefined;
    fail(res.status===429?429:502);
  }
  return res;
}
async function getJson(url,options){
  const res=await request(url,options);
  if(res.status!==200 || !/^application\/json(?:\s*;|$)/i.test(res.headers.get('content-type')||''))fail();
  const data=await res.json().catch(()=>null);
  if(!data || Array.isArray(data) || typeof data!=='object')fail();
  return data;
}
function featuresConfirmed(profile) {
  const enabled=name=>{
    const matches=profile.serviceFeatures.filter(item=>item?.featureName===name);
    return matches.length===1 && matches[0].enabled===true;
  };
  return Array.isArray(profile.serviceFeatures) && enabled('Voicemail') &&
    ['VoipCalling','VoipCallingOnMobile','WebPhone'].some(enabled) &&
    ['AutomaticInboundCallRecording','AutomaticOutboundCallRecording','OnDemandCallRecording'].some(enabled);
}
async function verifyProfile(headers,configured,verify,metadataOnly=false) {
  const {account,ext,number,extension}=configured;
  const reject=()=>fail(503,'RingCentral identity or permission verification failed.');
  const target=number ? extension : self;
  const profile=await getJson(platform+target,{headers});
  verify();
  if(!digits(profile.id)||String(profile.id)!==ext || profile.status!=='Enabled' ||
     !digits(profile.account?.id)||String(profile.account.id)!==account ||
     (number && (profile.type!=='User' || profile.extensionNumber!==number)) ||
     (metadataOnly && !featuresConfirmed(profile)))reject();
  checkAttribution(configured,profile,target);
  await Promise.all(userPermissions.map(async permission=>{
    verify();
    const query=new URLSearchParams({permissionId:permission,targetExtensionId:ext});
    const check=await getJson(platform+target+'/authz-profile/check?'+query,{headers});
    verify();
    const {details}=check;
    if(check.successful!==true || details?.permission?.id!==permission ||
       !Array.isArray(details.scopes) || !details.scopes.length ||
       (number ? details.scopes.length!==1 || details.scopes[0]!==reviewedScopes[permission]
               : !details.scopes.every(scope=>scope==='Self')))reject();
  }));
}
async function verifyIdentity(result,configured,verify,metadataOnly) {
  const {ext,shared,number}=configured;
  const reject=()=>fail(503,'RingCentral identity or permission verification failed.');
  const values=typeof result.scope==='string'?result.scope.trim().split(/\s+/):[];
  const scopes=new Set(values);
  // The approved shared apps are read-only, with no offline access.
  if(shared && (scopes.size!==appScopes.length || (number && values.length!==appScopes.length) ||
      (result.refresh_token!=null && result.refresh_token!=='')))reject();
  if(typeof result.access_token!=='string' || !/^[\x21-\x7e]+$/.test(result.access_token) ||
     typeof result.token_type!=='string' || result.token_type.toLowerCase()!=='bearer' ||
     !Number.isSafeInteger(result.expires_in) || result.expires_in<=0 ||
     !digits(result.owner_id) || String(result.owner_id)!==ext ||
     !appScopes.every(scope=>scopes.has(scope)))reject();
  const headers={Authorization:'Bearer '+result.access_token};
  await verifyProfile(headers,configured,verify,metadataOnly);
  return headers;
}
// Use a distinct identity for every observed assignment change, including
// removal and restoration of the same pins. Drop failed and stale authorizations.
function connection(){
  let configured;
  try { configured=settings(); }
  catch(error) { assignment=session=refresh=undefined; throw error; }
  const digest=createHash('sha256').update(JSON.stringify(configured)).digest('hex');
  if(assignment?.digest!==digest) {
    assignment={digest};
    session=refresh=undefined;
  }
  return {configured,key:assignment};
}
function guard(key) {
  return ()=>{
    if(connection().key!==key)fail(503,'RingCentral assignment changed.');
  };
}
export function verifyConnection(){
  return guard(connection().key);
}
// The calls and voicemail screens request sync automatically. Authorizing
// playback alone must never promote historical rows or import new events.
export function verifySyncConnection(){
  const checkSync=()=>{
    if(process.env.RINGCENTRAL_SYNC_ENABLED!=='true')fail(503,'Phone sync is disabled.');
  };
  checkSync();
  const verify=verifyConnection();
  return ()=>{
    checkSync();
    verify();
  };
}
async function exchange(configured,verify,metadataOnly=false) {
  const {id,secret,jwt}=configured,start=Date.now();
  const result=await getJson(platform+'/restapi/oauth/token',{
    method:'POST',headers:{Authorization:'Basic '+Buffer.from(id+':'+secret).toString('base64'),
      'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:jwt}),
  });
  verify();
  const headers=await verifyIdentity(result,configured,verify,metadataOnly);
  verify();
  const expires=start+1000*Math.min(result.expires_in,3600);
  if(expires<=Date.now())fail(503,'RingCentral assignment changed.');
  return {headers,until:expires-90000};
}

// Build-only check. Require disabled runtime gates and a fresh token. Never
// place credentials in the runtime cache or request history, media or users.
export async function verifyProviderMetadata(){
  const configured=settings(true);
  const verify=()=>{
    const current=settings(true);
    if(Object.keys(configured).some(k=>current[k]!==configured[k]))fail(503);
  };
  await exchange(configured,verify,true);
  verify();
  return true;
}

async function authorization(){
  const {configured,key}=connection(), {ext,account,shared,number,root,extension}=configured;
  const verify=guard(key);
  const cached=session?.key===key && session.until>Date.now() ? session : null;
  if(cached && !number)return cached;
  if(refresh?.key===key)return refresh.job;
  const job=(async()=>{
    // Recheck the broader role before each operation, even on a cached token.
    if(cached) {
      try {
        await verifyProfile(cached.headers,configured,verify);
        verify();
        if(session!==cached || cached.until<=Date.now())fail(503);
        return cached;
      } catch(error) {
        if(session===cached)session=undefined;
        throw error;
      }
    }
    const {headers,until}=await exchange(configured,verify);
    verify();
    session={key,verify,until,headers,account,ext,shared,number,root,extension};
    return session;
  })();
  refresh={job,key};
  try{return await job;}finally{if(refresh?.job===job)refresh=undefined;}
}

// Duplicate numbers must not result in an arbitrary assignment. Pass the entire
// agency directory here, then enforce the logged-in user's scope before writing.
export function mapHistory(kind,clients,records) {
  if(!['calls','voicemails'].includes(kind))fail(400,'Invalid phone item type.');
  const index=new Map(),items=new Map(),identities=new Map();
  for(const client of clients){
    const phone=ten(client.phone);
    if(!client.id||!/^\d{10}$/.test(phone))continue;
    index.set(phone,index.has(phone)&&index.get(phone)!==client.id?null:client.id);
  }
  for (const entry of records) {
    const call=kind==='calls';
    if(!entry || (call?(entry.type!=='Voice'||!['Inbound','Outbound'].includes(entry.direction)||!idOK(entry.id)):
      (entry.type!=='VoiceMail'||!digits(entry.id)))) continue;
    const phone=ten((call&&entry.direction==='Outbound'?entry.to:entry.from)?.phoneNumber);
    const client_id=index.get(phone), at=new Date((call?entry.startTime:entry.creationTime)||'');
    const key=String(entry.id);
    const identity=JSON.stringify([phone,at.getTime(),call?entry.direction:null]);
    if(!client_id||!Number.isFinite(at.getTime()) ||
       (identities.has(key) && identities.get(key)!==identity)){
      items.set(key,null);
      continue;
    }
    identities.set(key,identity);
    // A page may repeat an event. Never grant access to two clients under
    // one event ID, or switch a recording when pages disagree.
    const prior=items.get(key);
    if(prior===null)continue;
    const audio=call?null:entry.attachments?.find(a=>a?.type==='AudioRecording');
    const media=call?entry.recording?.id:audio?.id;
    const previousMedia=call?prior?.recording_id:prior?.audio_attachment_id;
    if(prior && (prior.client_id!==client_id || (call && prior.direction!==entry.direction) ||
        (previousMedia && digits(media) && previousMedia!==String(media)))){
      items.set(key,null);
      continue;
    }
    if(previousMedia && !digits(media))continue;
    if(call){
      items.set(String(entry.id),{client_id,source_call_id:String(entry.id),direction:entry.direction,
        result:entry.result||null,started_at:at.toISOString(),duration_seconds:seconds(entry.duration),contact_phone:phone,
        from_phone:entry.from?.phoneNumber||null,to_phone:entry.to?.phoneNumber||null,
        recording_id:digits(entry.recording?.id)?String(entry.recording.id):null});
    }else{
      items.set(String(entry.id),{client_id,source_voicemail_id:String(entry.id),received_at:at.toISOString(),
        from_phone:entry.from?.phoneNumber||null,duration_seconds:seconds(audio?.vmDuration),
        audio_attachment_id:digits(audio?.id)?String(audio.id):null,read_status:entry.readStatus||null});
    }
  }
  return [...items.values()].filter(Boolean);
}
// The reviewed role could read other mailboxes. Validate the provider's
// attribution, even for records returned by an extension-specific endpoint.
// Never use a supplied URI as a navigation or pagination target.
function checkAttribution(grant,item,path,requireOwner=false) {
  if(!grant.number)return;
  const {account,ext,extension}=grant;
  const same=(value,id)=>digits(value) && String(value)===id;
  const onTarget=(uri,target)=>{
    if(uri==null)return false;
    if(typeof uri!=='string' || uri.includes('#') ||
       uri.split('?')[0].replace('/account/~/','/account/'+account+'/')
        .replace('/extension/~/','/extension/'+ext+'/')!==platform+target)fail(503);
    return true;
  };
  if(!item || typeof item!=='object' || Array.isArray(item) || item.deleted===true ||
     item.delegate!=null || item.delegationType!=null ||
     (item.account!=null && !same(item.account.id,account)) ||
     (item.accountId!=null && !same(item.accountId,account)) ||
     (item.extension!=null && !same(item.extension.id,ext)) ||
     (item.extensionId!=null && !same(item.extensionId,ext)) ||
     (item.owner!=null && (!same(item.owner.extensionId,ext) ||
       (item.owner.extensionType!=null && item.owner.extensionType!=='User'))))fail(503);
  onTarget(item.extension?.uri,extension);
  const bound=onTarget(item.uri,path) || item.extension!=null || item.extensionId!=null || item.owner!=null;
  if(requireOwner && !bound)fail(503);
}
function checkEvent(grant,item,call) {
  if(!grant.number)return;
  if(call ? typeof item?.id!=='string' || !idOK(item.id) : !digits(item?.id) || item.direction!=='Inbound' ||
      item.availability!=='Alive' || item.type!=='VoiceMail')fail(503);
  checkAttribution(grant,item,grant.extension+(call?'/call-log/':'/message-store/')+item.id,true);
  if(!call && item.attachments!=null && (!Array.isArray(item.attachments) ||
      item.attachments.filter(a=>a?.type==='AudioRecording').length>1))fail(503);
}
export async function agencyHistory(kind,clients){
  if(!['calls','voicemails'].includes(kind))fail(400,'Invalid phone item type.');
  if(!clients.length)return [];
  const grant=await authorization(),{headers,extension,verify}=grant,calls=kind==='calls';
  verify();
  const windowEnd=Date.now(), path=calls?'/call-log':'/message-store';
  const params=new URLSearchParams({...(calls?{view:'Simple'}:{messageType:'VoiceMail'}),
    ...(!calls && grant.number ? {direction:'Inbound',availability:'Alive'} : {}),
    dateFrom:new Date(windowEnd-(calls?7:90)*86400000).toISOString(),
    dateTo:new Date(windowEnd).toISOString(),perPage:'100'});
  const records=[];
  for(let page=1;page<=10;page++){
    params.set('page',String(page));
    const batch=await getJson(platform+extension+path+'?'+params,{headers});
    verify();
    if(!Array.isArray(batch.records))fail();
    if(grant.number) {
      checkAttribution(grant,batch,extension+path);
      for(const item of batch.records)checkEvent(grant,item,calls);
    }
    records.push(...batch.records);
    const total=Number(batch.paging?.totalPages);
    if(!batch.records.length||(Number.isFinite(total)?page>=total:batch.records.length<100))
      return mapHistory(kind,clients,records);
  }
  fail(503,'Phone sync exceeded the history limit. Review the provider window before retrying.');
}

// Match the raw URL so traversal, redirects, extra query fields and a second
// valid RingCentral resource cannot change the requested recording or message.
function mediaUrl(link,account,ext,call,id,attachment) {
  for(const host of [platform,'https://media.ringcentral.com']) {
    for(const owner of [account,'~']) {
      const root=host+'/restapi/v1.0/account/'+owner;
      if(call && link===root+'/recording/'+id+'/content')return link;
      if(!call && [ext,'~'].some(e=>link===root+'/extension/'+e+'/message-store/'+id+'/content/'+attachment))return link;
    }
  }
  fail();
}

// A shared mailbox grants access to many recordings. Bind this one to a
// fresh extension-scoped call event, including the party outside the office.
async function verifySharedCall(grant,id,row,checkDetail) {
  const {headers,extension,verify,ext}=grant;
  const reject=()=>fail(404,'Audio unavailable.');
  if(typeof row?.source_call_id!=='string'||!idOK(row.source_call_id)||
     row.verified_extension_id!==ext || row.recording_id!==String(id) ||
     !['Inbound','Outbound'].includes(row.direction))reject();
  const inbound=row.direction==='Inbound';
  const party=inbound?row.from_phone:row.to_phone;
  if(typeof party!=='string' || typeof row.contact_phone!=='string' ||
     !/^\d{10}$/.test(ten(party)) || ten(party)!==ten(row.contact_phone))reject();
  const item=await getJson(platform+extension+'/call-log/'+row.source_call_id,{headers});
  verify();
  checkEvent(grant,item,true);
  const external=(inbound?item.from:item.to)?.phoneNumber;
  if(item.type!=='Voice' || item.id!==row.source_call_id || item.direction!==row.direction ||
     typeof item.startTime!=='string' || Date.parse(item.startTime)!==Date.parse(row.started_at) ||
     typeof external!=='string' || ten(external)!==ten(party) ||
     !digits(item.recording?.id) || String(item.recording.id)!==String(id))reject();
  if(checkDetail)checkDetail(item);
}

// Explicit, short-lived test only. Use a fresh, sensitive Preview setting.
// A binding applies to a single project, commit, expiry, event kind and time.
// The phone itself is never an environment setting, response or log field.
function controlledSample(gate,env){
  const minute=gate?.startsWith('minute101:')||gate?.startsWith('minuteDecode101:');
  if(!minute&&!gate?.startsWith('controlled101:')&&!gate?.startsWith('wave101:')&&!gate?.startsWith('decode101:'))return null;
  const spec=env.RINGCENTRAL_CONTROLLED_SAMPLE;
  const m=/^(voicemail|recording):([0-9]{13}):([a-f0-9]{64}):([a-f0-9]{64})$/.exec(spec||'');
  if(!m||m[0]!==spec||/^0+$/.test(m[3]))fail(503);
  const [,kind,t,key,tag]=m,center=Number(t);
  if(minute&&(kind!=='recording'||center%60000!==0))fail(503);
  const verify=()=>{
    const now=Date.now();
    if(env.RINGCENTRAL_CONTROLLED_SAMPLE!==spec||center>now||(minute&&center+60000>now)||center<now-86400000)fail(503);
  };
  verify();
  // Only a completed owner-specified minute can qualify. Filter again
  // locally even if the provider returns records beyond the requested dates.
  return {kind,verify,start:minute?center:center-90000,end:minute?center+59999:Math.min(Date.now(),center+90000),
    matches(party){
      verify();
      if(!/^\+?1?[0-9]{10}$/.test(party)||!/^\d{10}$/.test(ten(party)))return false;
      const value=[env.VERCEL_PROJECT_ID,gate,kind,t,ten(party)].join('|');
      const actual=createHmac('sha256',Buffer.from(key,'hex')).update(value).digest();
      return timingSafeEqual(actual,Buffer.from(tag,'hex'));
    }};
}

// Use playback's GET without a Range request. Read only a file signature
// from the owner's explicitly scoped test, cancel immediately and return
// a fixed status. No media is returned to a browser or written to storage.
async function controlledHeader(url,headers,verify){
  verify();
  const res=await fetch(url,{method:'GET',headers,redirect:'error',cache:'no-store',
    signal:AbortSignal.timeout(12000)});
  let reader;
  const prefix=new Uint8Array(12);
  try{
    verify();
    const mime=res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if(res.redirected||res.status!==200||!res.body||
        !(/^(audio\/[a-z0-9.+-]+|application\/octet-stream)$/.test(mime||'')))fail(503);
    reader=res.body.getReader({mode:'byob'});
    let n=0;
    while(n<prefix.length){
      verify();
      const {value,done}=await reader.read(new Uint8Array(prefix.length-n));
      verify();
      if(done||!value?.length)fail(503);
      prefix.set(value,n); n+=value.length;
      value.fill(0);
    }
    const has=(offset,s)=>[...s].every((c,i)=>prefix[offset+i]===c.charCodeAt(0));
    const wav=has(0,'RIFF')&&has(8,'WAVE');
    const mp3=has(0,'ID3')||(prefix[0]===255&&(prefix[1]&224)===224&&
      (prefix[1]&24)!==8&&(prefix[1]&6)===2&&(prefix[2]&12)!==12&&(prefix[2]&240)!==240);
    if(!wav&&!mp3&&!has(0,'OggS')&&!has(0,'fLaC'))fail(503);
    return 'audio_header';
  } finally {
    prefix.fill(0);
    if(reader)await reader.cancel();
    else if(res.body)await res.body.cancel();
    verify();
  }
}

// Build-only. Ordinary route checks never consume a media body. The
// controlled test has its own caller, timestamp and event requirements.
export async function verifyProviderRoutes(permitted,validateVoicemail){
  const configured=settings(true);
  const gate=process.env.RINGCENTRAL_PREVIEW_CHECK_SHA;
  const match=/^(?:routes101|transport101|controlled101|minute101|minuteDecode101|wave101|decode101):([a-f0-9]{40}):([0-9]{13})$/.exec(gate || '');
  const control=controlledSample(gate,process.env);
  const minute=gate?.startsWith('minute101:')||gate?.startsWith('minuteDecode101:');
  const recordingDecode=gate?.startsWith('minuteDecode101:');
  if(minute&&control?.kind!=='recording')fail(503);
  if(recordingDecode&&typeof validateVoicemail!=='function')fail(503);
  const decode=gate?.startsWith('decode101:');
  const wave=gate?.startsWith('wave101:')||decode;
  if(wave && (control?.kind!=='voicemail'||typeof validateVoicemail!=='function'))fail(503);
  function verify(){
    control?.verify();
    const env=process.env,now=Date.now(),current=settings(true);
    if(!match || env.VERCEL!=='1' || env.VERCEL_ENV!=='preview' ||
       env.VERCEL_PROJECT_ID!=='prj_bnTKKBIULhxBkO9U1kHlsa0jpP9n' || env.VERCEL_GIT_REPO_OWNER!=='JustinMig' ||
       env.VERCEL_GIT_REPO_SLUG!=='Arctos-Standalone' || env.VERCEL_GIT_COMMIT_REF!=='independence-release-20261214' ||
       env.VERCEL_GIT_COMMIT_SHA!==match[1] || env.RINGCENTRAL_PREVIEW_CHECK_SHA!==gate ||
       Number(match[2])<=now || Number(match[2])>now+300000 ||
       Object.keys(configured).some(k=>current[k]!==configured[k]) || permitted()!==true)fail(503);
  }
  verify();
  const {headers}=await exchange(configured,verify,true);
  verify();
  const grant={...configured,headers,verify};
  const {extension,ext}=grant;
  async function sample(call){
    let stage='list';
    try {
      verify();
      const end=control?.end??Date.now(),start=control?.start??(end-(call?30:90)*86400000);
      const path=extension+(call?'/call-log':'/message-store');
      // Leave a spare slot for the bounded minute. A full one-row page
      // can advertise a next page even when the caller made just one call.
      // Never follow a link or choose between two returned records.
      const limit=minute?2:1;
      const query=new URLSearchParams({
        ...(call?{type:'Voice',view:'Simple',recordingType:'All',showDeleted:'false'}
                 :{messageType:'VoiceMail',direction:'Inbound',availability:'Alive'}),
        ...(control&&call?{direction:'Inbound'}:{}),
        dateFrom:new Date(start).toISOString(),dateTo:new Date(end).toISOString(),page:'1',perPage:String(limit)});
      const page=await getJson(platform+path+'?'+query,{headers});
      verify();
      stage=minute?'page':'ownership';
      checkAttribution(grant,page,path);
      if(!Array.isArray(page.records) || page.records.length>limit ||
         (page.paging?.perPage!=null && page.paging.perPage!==limit) ||
         (page.paging?.page!=null && page.paging.page!==1 &&
            (page.records.length || page.paging.page!==0)))fail(503);
      if(!page.records.length)return 'empty';
      if(minute){
        if(page.records.length!==1)return 'multiple_held';
        if(page.navigation?.nextPage)return 'pagination_held';
        stage='ambiguity';
      }
      if(control && ((page.paging?.totalElements!=null && page.paging.totalElements!==1) ||
           (page.paging?.totalPages!=null && page.paging.totalPages!==1) || page.navigation?.nextPage))fail(503);
      const item=page.records[0];
      if(minute)stage='attribution';
      checkEvent(grant,item,call);
      if(minute)stage='timing';
      const at=call?item.startTime:item.creationTime;
      if(typeof at!=='string'||!(Date.parse(at)>=start && Date.parse(at)<=end) ||
         (call && (item.type!=='Voice'||!['Inbound','Outbound'].includes(item.direction))))fail(503);
      const party=(call && item.direction==='Outbound'?item.to:item.from)?.phoneNumber;
      if(typeof party!=='string' || !/^\d{10}$/.test(ten(party)))return 'no_party';
      if(minute)stage='caller';
      if(control && (item.direction!=='Inbound' || !control.matches(party)))fail(503);
      const audio=call?null:item.attachments?.find(a=>a?.type==='AudioRecording');
      if(wave && (call || !audio || (audio.vmDuration!=null &&
         (!Number.isSafeInteger(audio.vmDuration)||audio.vmDuration<0||audio.vmDuration>60))))fail(503);
      const attachment=audio?.id;
      const id=call?item.recording?.id:item.id;
      if(minute)stage='reference';
      if(id==null || (!call && attachment==null))return 'no_media';
      if(!digits(id) || (!call && !digits(attachment)))fail(503);
      // Full validation is limited to a short, connected, owner-authorized
      // test. Require the same outcome and length on the fresh detail read.
      let checkDetail;
      if(recordingDecode){
        stage='duration';
        if(!call||!Number.isSafeInteger(item.duration)||item.duration<1||item.duration>60)fail(503);
        stage='outcome';
        if(!['Accepted','Call connected','Connected','Answered'].includes(item.result))fail(503);
        checkDetail=detail=>{
          verify();
          if(detail.duration!==item.duration||detail.result!==item.result||
             !control.matches(detail.from?.phoneNumber))fail(503);
        };
      }
      stage='detail';
      const expected=call?{
        verified_extension_id:ext,source_call_id:item.id,recording_id:String(id),direction:item.direction,
        started_at:at,contact_phone:ten(party),from_phone:item.from?.phoneNumber,to_phone:item.to?.phoneNumber
      }:{
        verified_extension_id:ext,source_voicemail_id:String(id),audio_attachment_id:String(attachment),
        received_at:at,from_phone:party
      };
      const url=await audioLocation(grant,call?'calls':'voicemails',String(id),String(attachment),expected,checkDetail);
      verify();
      stage='headers';
      if(wave||recordingDecode){
        if(recordingDecode)stage='decode';
        const response=await fetch(url,{method:'GET',headers:{...headers,'Accept-Encoding':'identity'},
          redirect:'error',cache:'no-store',signal:AbortSignal.timeout(12000)});
        return await validateVoicemail(response,verify,decode||recordingDecode);
      }
      if(control)return await controlledHeader(url,headers,verify);
      // The service may return 404 for HEAD while accepting playback GET.
      // A separate opt-in requests validation of an existing representation,
      // asks for at most one byte, and cancels without reading any body.
      const transport=gate.startsWith('transport101:');
      const response=await fetch(url,{method:transport?'GET':'HEAD',
        headers:transport?{...headers,'If-None-Match':'*',Range:'bytes=0-0','Accept-Encoding':'identity'}:headers,
        redirect:'error',cache:'no-store',signal:AbortSignal.timeout(12000)});
      if(transport && response.body)await response.body.cancel();
      verify();
      if(response.redirected || (!transport && response.body!==null))fail(503);
      if(transport && response.status===304)return 'conditional';
      if(transport && response.status===416)return 'range_unavailable';
      if([405,501].includes(response.status))return 'unsupported';
      if([401,403].includes(response.status))return 'denied';
      if(response.status===404)return 'not_found';
      if(response.status===429)return 'rate_limited';
      if(transport && response.status===206){
        // RFC 9110 section 14.4 permits an unknown representation length.
        // Content-Length can be omitted, including on a chunked response.
        const range=response.headers.get('content-range');
        if(range===null)return 'absent_range';
        if(!/^bytes 0-0\/(?:[1-9][0-9]*|\*)$/i.test(range.trim()))return 'wrong_range';
        const size=response.headers.get('content-length');
        if(size!==null&&size!=='1')return 'wrong_length';
      } else if(response.status!==200)return response.status>=500?'server_error':'other_status';
      const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if(!type)return 'no_type';
      if(!/^audio\/[a-z0-9.+-]+$/.test(type) && type!=='application/octet-stream')return 'other_type';
      if(response.headers.get('content-length')==='0')return 'zero_length';
      if(transport && response.status===206)
        return response.headers.has('content-length')?'partial':'partial_unsized';
      if(transport)return 'headers_only';
      return 'verified';
    } catch {
      verify();
      return stage+'_held';
    }
  }
  const recording=control?.kind==='voicemail'?'skipped':await sample(true);
  const voicemail=control?.kind==='recording'?'skipped':await sample(false);
  verify();
  await verifyProfile(headers,configured,verify,true);
  verify();
  return {recording,voicemail};
}

async function audioLocation(grant,kind,id,audioAttachmentId,expected,checkDetail){
  const {headers,extension,account,ext,verify}=grant;
  verify();
  const call=kind==='calls', path=call?grant.root+'/recording/'+id:extension+'/message-store/'+id;
  if(!call && grant.number && (expected?.verified_extension_id!==ext ||
      expected.source_voicemail_id!==String(id) || expected.audio_attachment_id!==String(audioAttachmentId)))
    fail(404,'Audio unavailable.');
  if(checkDetail&&(!call||!grant.shared||grant.number!=='101'))fail(503);
  if(call && grant.shared){
    await verifySharedCall(grant,id,expected,checkDetail);
    verify();
  }
  const metadata=await getJson(platform+path,{headers});
  verify();
  if(!digits(metadata.id)||String(metadata.id)!==String(id))fail(404,'Audio unavailable.');
  if(call)checkAttribution(grant,metadata,path);
  else checkEvent(grant,metadata,false);
  if(!call && (!expected?.from_phone || !expected.received_at ||
     ten(metadata.from?.phoneNumber)!==ten(expected.from_phone) ||
     Date.parse(metadata.creationTime)!==Date.parse(expected.received_at)))fail(404,'Audio unavailable.');
  let link=metadata.contentUri;
  if(!call){
    if(metadata.type!=='VoiceMail'||!Array.isArray(metadata.attachments))fail(404,'Audio unavailable.');
    const matches=metadata.attachments.filter(a=>digits(a?.id)&&String(a.id)===String(audioAttachmentId));
    if(matches.length!==1 || matches[0].type!=='AudioRecording')fail(404,'Audio unavailable.');
    link=matches[0].uri;
  }
  if(!link)fail(404,'Audio unavailable.');
  const checked=mediaUrl(link,account,ext,call,id,audioAttachmentId);
  return grant.number ? checked.replace('/account/~/','/account/'+account+'/')
    .replace('/extension/~/','/extension/'+ext+'/') : checked;
}

// The caller must resolve the identifiers from an authorized, visible local record.
export async function agencyAudio(kind,id,audioAttachmentId,expected,signal){
  if(!digits(id)||!['calls','voicemails'].includes(kind)||(kind==='voicemails'&&!digits(audioAttachmentId)))
    fail(404,'Audio unavailable.');
  const grant=await authorization();
  const {headers,verify}=grant,call=kind==='calls';
  const url=await audioLocation(grant,kind,id,audioAttachmentId,expected);
  verify();
  signal?.throwIfAborted();
  const response=await request(url,{headers,signal});
  try { verify(); }
  catch(error) {
    await response.body?.cancel().catch(()=>{});
    throw error;
  }
  const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if(response.status!==200||response.headers.has('content-range')||
     Number(response.headers.get('content-length'))>64*1024*1024||
     (type&&!/^audio\/[a-z0-9.+-]+$/.test(type)&&type!=='application/octet-stream')){
    await response.body?.cancel().catch(()=>{});
    fail(502);
  }
  return new Response(response.body,{headers:{
    'Content-Type':type?.startsWith('audio/')?type:call?'audio/mpeg':'audio/wav',
    'X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store',
    'Content-Disposition':call?'inline; filename="call.mp3"':'inline; filename="voicemail.wav"'
  }});
}
