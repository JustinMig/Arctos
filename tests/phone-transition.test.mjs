import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {GET as syncCalls} from '../api/ringcentral-sync.js';
import {GET as syncVoicemail} from '../api/ringcentral-voicemail-sync.js';
import {GET as recording} from '../api/ringcentral-recording.js';
import {GET as voicemail} from '../api/ringcentral-voicemail-audio.js';

const base='https://platform.ringcentral.com/restapi/v1.0/account/1';
const target=base+'/extension/345';
const phone='+12025550109',at='2026-12-15T09:51:00.000Z',session='Bearer fixture';
const permissions={ReadCallLog:'Account',ReadCallRecordings:'AllExtensions',ReadMessages:'Account'};

function fixture(t,kind,mode='mixed'){
  const call=kind==='calls',actor=randomUUID(),client={id:randomUUID(),assigned_agent_id:actor,phone};
  const row={id:randomUUID(),client_id:client.id,verified_extension_id:'345',hidden_at:null,from_phone:phone,
    ...(call?{source:'ringcentral',direction:'Inbound',contact_phone:phone,to_phone:'+12025550110',recording_id:'818',
      source_call_id:'c-990',started_at:at}:{source_voicemail_id:'997',audio_attachment_id:'919',received_at:at})};
  const download=call?base+'/recording/818/content':target+'/message-store/997/content/919';
  const item={extensionId:'345',direction:'Inbound',from:{phoneNumber:phone},
    ...(call?{id:'c-990',startTime:at,recording:{id:'818'},type:'Voice',duration:5}:
      {id:'997',type:'VoiceMail',availability:'Alive',creationTime:at,
        attachments:[{id:'919',type:'AudioRecording',uri:download,vmDuration:5}]})};
  const env={ARCTOS_PHONE_MODE:mode,SUPABASE_SECRET_KEY:'fixture-service',
    RINGCENTRAL_ENABLED:'true',RINGCENTRAL_SYNC_ENABLED:'true',
    RINGCENTRAL_SHARED_MAILBOX:'true',RINGCENTRAL_SHARED_EXTENSION_NUMBER:'101',
    RINGCENTRAL_CLIENT_ID:'fixture',RINGCENTRAL_CLIENT_SECRET:'fixture',RINGCENTRAL_JWT:randomUUID(),
    ARCTOS_EXPECTED_RINGCENTRAL_CLIENT_ID_SHA256:createHash('sha256').update('fixture').digest('hex'),
    RINGCENTRAL_EXTENSION_ID:'345',ARCTOS_EXPECTED_RINGCENTRAL_ACCOUNT_ID:'1',PLATINUM_EXPECTED_RINGCENTRAL_ACCOUNT_ID:'1',
    ARCTOS_EXPECTED_RINGCENTRAL_EXTENSION_ID:'345',PLATINUM_EXPECTED_RINGCENTRAL_EXTENSION_ID:'345'};
  const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  const req=(auth=session,query='')=>new Request('https://example.invalid/api?id='+(call?'818':row.id)+query,{headers:{authorization:auth}});
  const s={row,client,item,allowed:true,eligible:true,legacy:0,legacyWrites:0,provider:0,downloads:0,checks:0,writes:[],requests:0,
    sync:auth=>(call?syncCalls:syncVoicemail)(req(auth)),play:(auth,query)=>(call?recording:voicemail)(req(auth,query))};
  const faults=[];
  const fail=()=>{faults.push('unexpected transport');throw Error();};
  t.after(()=>{
    for(const [key,v] of old)if(v===undefined)delete process.env[key];else process.env[key]=v;
    assert.deepEqual(faults,[]);
  });
  t.mock.method(globalThis,'fetch',async(input,init={})=>{
    s.requests++;
    const u=new URL(input),h=new Headers(init.headers),path=u.pathname;
    const viewer=h.get('authorization')===session,admin=h.get('apikey')===env.SUPABASE_SECRET_KEY;
    const json=value=>Response.json(value);
    const bytes=()=>{s.downloads++;s.afterDownload?.();return new Response(new Uint8Array([1,2,3]),{headers:{'content-type':'audio/wav'}});};
    if(init.cache!=='no-store'||!init.signal)return fail();
    if(u.hostname.endsWith('.supabase.co')){
      if(viewer===admin)return fail();
      if(path==='/auth/v1/user'&&viewer)return s.allowUser===false?new Response('',{status:401}):json({id:actor});
      if(path==='/rest/v1/profiles'&&admin)return json([{id:actor,active:true,role:'agent'}]);
      if(path==='/rest/v1/clients'){
        if(u.searchParams.has('id'))return json(s.allowed?[client]:[]);
        if(!admin||!u.searchParams.has('offset'))return fail();
        return json(s.ambiguous?[client,{...client,id:randomUUID()}]:[client]);
      }
      if(path==='/rest/v1/rpc/shared_line_eligible_clients'&&admin&&init.method==='POST')
        return json(s.eligible?[{client_id:client.id}]:[]);
      if(path==='/rest/v1/rpc/shared_line_eligible_dated_events'&&admin&&init.method==='POST'){
        s.checks++;
        const body=JSON.parse(init.body);
        if(body.p_kind!==kind||body.p_items.length!==1||body.p_items[0].client_id!==client.id||
           body.p_items[0].occurred_at!==at||body.p_items[0].party!==phone)return fail();
        return json(s.held?[]:[{ordinal:1}]);
      }
      if(path==='/rest/v1/ringcentral_'+kind){
        if(viewer&&u.searchParams.get('hidden_at')==='is.null'&&u.searchParams.get('limit')==='2')
          return json(s.visible===false?[]:s.duplicate?[row,row]:[row]);
        if(!admin)return fail();
        if(init.method==='GET'){
          if(u.searchParams.get('select')==='id')return json(s.duplicateHidden?[row,row]:[{id:row.id}]);
          s.beforeWrite?.();
          return json(s.saved?[s.saved]:[]);
        }
        if(['POST','PATCH'].includes(init.method)){
          const payload=JSON.parse(init.body);
          s.writes.push(payload);
          if(!Array.isArray(payload)||!payload[0].verified_extension_id)s.legacyWrites++;
          return json(payload);
        }
      }
      return fail();
    }
    if(u.origin==='https://crm.mayerig.com'){
      if(!viewer||admin)return fail();
      s.legacy++;
      if(path.endsWith('/calls')||path.endsWith('/voicemails')){
        s.beforeLegacy?.();
        return json({[kind]:[row]});
      }
      if(!call||!path.endsWith('/recordings/818'))return fail();
      return bytes();
    }
    if(admin||viewer||init.redirect!=='error')return fail();
    s.provider++;
    if(u.href==='https://platform.ringcentral.com/restapi/oauth/token'&&init.method==='POST')
      return json({owner_id:'345',access_token:'synthetic',token_type:'Bearer',expires_in:3600,
        scope:'ReadAccounts ReadCallLog ReadCallRecording ReadMessages'});
    if(h.get('authorization')!=='Bearer synthetic'||(init.method||'GET')!=='GET')return fail();
    if(u.href===target)return json({id:'345',status:'Enabled',type:'User',account:{id:'1'},extensionNumber:s.otherLine?'102':'101'});
    if(u.origin+path===target+'/authz-profile/check'&&u.searchParams.get('targetExtensionId')==='345'){
      const id=u.searchParams.get('permissionId');
      if(!Object.hasOwn(permissions,id))return fail();
      return json({successful:true,details:{permission:{id},scopes:[permissions[id]]}});
    }
    if(u.origin+path===target+(call?'/call-log':'/message-store'))return json({records:[item]});
    if(u.href===target+(call?'/call-log/c-990':'/message-store/997'))return json(item);
    if(call&&u.href===base+'/recording/818')return json({id:'818',contentUri:download});
    if(u.href===download)return bytes();
    return fail();
  });
  return s;
}

for(const kind of ['calls','voicemails']){
  for(const mode of ['mixed','native']){
    test(kind+' '+mode+' only inserts dated extension 101 records',async t=>{
      const s=fixture(t,kind,mode);
      const response=await s.sync();
      assert.equal(response.status,200);
      assert.equal((await response.json()).matched,1);
      assert.equal(s.writes.length,1);
      assert.equal(s.writes[0][0].verified_extension_id,'345');
      assert.equal(s.writes[0][0].client_id,s.client.id);
      if(kind==='calls')assert.equal(s.writes[0][0].source,'ringcentral');
      assert.deepEqual([s.legacy,s.legacyWrites,s.checks],[0,0,1]);
    });
    test(kind+' '+mode+' plays only after authorization both sides of download',async t=>{
      const s=fixture(t,kind,mode);
      const r=await s.play();
      assert.equal(r.status,200);assert.deepEqual([...new Uint8Array(await r.arrayBuffer())],[1,2,3]);
      assert.deepEqual([s.legacy,s.downloads,s.checks],[0,1,2]);
    });
  }
  test(kind+' paused or unknown mode never writes or syncs',async t=>{
    const s=fixture(t,kind,'drain');
    for(const mode of ['drain','other','',undefined]){
      if(mode===undefined)delete process.env.ARCTOS_PHONE_MODE;
      else process.env.ARCTOS_PHONE_MODE=mode;
      assert.equal((await s.sync()).status,503);
    }
    assert.equal(s.requests,0);
  });
  test(kind+' old importer stops when drain begins',async t=>{
    const s=fixture(t,kind);
    delete process.env.ARCTOS_PHONE_MODE;
    delete process.env.RINGCENTRAL_ENABLED;
    delete process.env.RINGCENTRAL_SYNC_ENABLED;
    s.beforeLegacy=()=>{process.env.ARCTOS_PHONE_MODE='drain';};
    const res=await s.sync();
    assert.equal(res.status,503);
    assert.equal(res.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(await res.json(),{error:kind==='calls'?'RingCentral call sync failed.':'Voicemail sync failed.'});
    assert.deepEqual([s.legacy,s.writes.length,s.provider],[1,0,0]);
  });
  test(kind+' unchanged legacy mode still imports',async t=>{
    const s=fixture(t,kind);
    delete process.env.ARCTOS_PHONE_MODE;
    delete process.env.RINGCENTRAL_ENABLED;
    delete process.env.RINGCENTRAL_SYNC_ENABLED;
    const res=await s.sync();
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'private, no-store');
    assert.deepEqual([s.legacy,s.legacyWrites,s.provider],[1,1,0]);
  });
  test(kind+' sync cannot claim an unverified prior row',async t=>{
    const s=fixture(t,kind);
    s.saved={...s.row,source:'mayer_ringcentral',verified_extension_id:null};
    const r=await s.sync();
    assert.equal(r.status,200);assert.equal((await r.json()).matched,0);
    assert.deepEqual([s.writes.length,s.legacy],[0,0]);
  });
  test(kind+' native sync aborts before a write on phase change',async t=>{
    const s=fixture(t,kind);
    s.beforeWrite=()=>{process.env.ARCTOS_PHONE_MODE='drain';};
    assert.equal((await s.sync()).status,503);
    assert.deepEqual([s.writes.length,s.legacy],[0,0]);
  });
  for(const [label,change] of [
    ['withdrawn eligibility',s=>s.eligible=false],['held event',s=>s.held=true],
    ['no access',s=>s.allowed=false],['duplicate phone',s=>s.ambiguous=true],
    ['different extension',s=>s.item.extensionId='777'],['wrong extension number',s=>s.otherLine=true],
    ['unapproved number',()=>process.env.RINGCENTRAL_SHARED_EXTENSION_NUMBER='102'],
    ['missing extension pin',()=>delete process.env.RINGCENTRAL_SHARED_EXTENSION_NUMBER],
    ['missing session',s=>s.allowUser=false]
  ])test(kind+' rejects '+label+' with no bridge fallback',async t=>{
    const s=fixture(t,kind);
    change(s);
    assert.notEqual((await s.play()).status,200);
    const r=await s.sync();if(r.ok)assert.equal((await r.json()).matched,0);
    assert.deepEqual([s.legacy,s.downloads,s.writes.length],[0,0,0]);
  });
  for(const [label,change] of [
    ['wrong stored extension',s=>s.row.verified_extension_id='777'],
    ['duplicate event',s=>s.duplicate=true],['duplicate hidden event',s=>s.duplicateHidden=true],
    ['hidden event',s=>s.row.hidden_at=at],['lost event',s=>s.visible=false],
    ['revoked after download',s=>s.afterDownload=()=>s.held=true],
    ['changed configuration after download',s=>s.afterDownload=()=>process.env.ARCTOS_PHONE_MODE='drain']
  ])test(kind+' protects audio on '+label,async t=>{
    const s=fixture(t,kind);change(s);
    assert.notEqual((await s.play()).status,200);
    assert.equal(s.legacy,0);
  });
}
test('prior unverified calls use only the guarded M&M reader until retired',async t=>{
  const s=fixture(t,'calls');s.row.source='mayer_ringcentral';s.row.verified_extension_id=null;
  for(const mode of ['drain','mixed','native']){
    process.env.ARCTOS_PHONE_MODE=mode;
    assert.equal((await s.play()).status,mode==='native'?404:200);
  }
  assert.deepEqual([s.legacy,s.provider],[2,0]);
});
test('denied verified imported call never falls back to old playback',async t=>{
  const s=fixture(t,'calls');s.row.source='mayer_ringcentral';s.held=true;
  assert.equal((await s.play()).status,404);assert.deepEqual([s.legacy,s.provider],[0,0]);
});
for(const kind of ['calls','voicemails'])test(kind+' unmarked origin does not authorize bridge',async t=>{
  const s=fixture(t,kind);s.row.verified_extension_id=null;
  assert.equal((await s.play()).status,404);assert.deepEqual([s.legacy,s.provider],[0,0]);
});
for(const kind of ['calls','voicemails']){
  test(kind+' drain can play verified audio without starting a writer',async t=>{
    const s=fixture(t,kind,'drain');
    process.env.RINGCENTRAL_SYNC_ENABLED='false';
    assert.equal((await s.play()).status,200);
    assert.equal((await s.sync()).status,503);
    assert.deepEqual([s.downloads,s.legacy,s.writes.length],[1,0,0]);
  });
  test(kind+' malformed and unsigned reads never initiate a download',async t=>{
    const s=fixture(t,kind);
    assert.equal((await s.play('')).status,401);
    assert.equal((await s.play(session,'&id=999')).status,404);
    assert.equal((await s.sync('')).status,401);
    assert.deepEqual([s.downloads,s.legacy,s.provider,s.writes.length],[0,0,0,0]);
  });
  test(kind+' inactive provider in mixed mode never tries old sync',async t=>{
    const s=fixture(t,kind);
    process.env.RINGCENTRAL_ENABLED='false';
    assert.equal((await s.sync()).status,503);
    assert.equal((await s.play()).status,404);
    assert.deepEqual([s.legacy,s.provider],[0,0]);
  });
}
test('a changed mode invalidates old audio before any bytes reach the client',async t=>{
  const s=fixture(t,'calls');s.row.verified_extension_id=null;s.row.source='mayer_ringcentral';
  s.afterDownload=()=>process.env.ARCTOS_PHONE_MODE='native';
  assert.notEqual((await s.play()).status,200);
  assert.deepEqual([s.legacy,s.provider],[1,0]);
});
