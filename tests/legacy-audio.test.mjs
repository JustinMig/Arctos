import test from 'node:test';
import assert from 'node:assert/strict';
import { GET as call, config as callConfig } from '../api/ringcentral-recording.js';
import { GET as voicemail, config as voicemailConfig } from '../api/ringcentral-voicemail-audio.js';

const actor = '10000000-0000-4000-8000-000000000001';
const client = '20000000-0000-4000-8000-000000000001';
const event = '30000000-0000-4000-8000-000000000001';
const other = '40000000-0000-4000-8000-000000000001';
const auth = 'Bearer fixture';
const key = 'synthetic-privileged';
const bytes = [82,73,70,70,38,39,50,72];

function fixture(t,isCall) {
  const original = global.fetch, old = process.env.SUPABASE_SECRET_KEY;
  process.env.SUPABASE_SECRET_KEY = key;
  t.after(() => {
    global.fetch = original;
    if (old === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = old;
  });
  const state = {
    access:true, visible:true, local:true, active:true, duplicate:false, duplicateHidden:false,
    user:actor, profile:{id:actor,role:'agent',active:true},
    client:{id:client,phone:'(202) 555-0101',assigned_agent_id:actor},
    row:{id:event, client_id:client, hidden_at:null,verified_extension_id:null,
      ...(isCall ? {direction:'Inbound',source:'mayer_ringcentral',source_call_id:'log-id', recording_id:'318',
        contact_phone:'2025550101',from_phone:'+12025550101',to_phone:'+12025550106',
        started_at:'2026-12-13T12:34:56Z'} : {source_voicemail_id:'411', audio_attachment_id:'812',
        from_phone:'+12025550101', received_at:'2026-12-13T12:34:56Z'})},
    api:[], bridges:0, checks:0, clientReads:0, errors:[], finished:false, bridge:null,
    signals:[], cancel:new AbortController(),
    get:(suffix='',authorization=auth) => (isCall ? call : voicemail)(new Request(
      'https://example.invalid/api?id='+(isCall ? '318' : event)+suffix,
      {headers:{authorization,'X-CRM-Attachment-ID':'999'}, signal:state.cancel.signal}))
  };
  const deny = label => { state.errors.push(label); throw Error('fixture'); };
  global.fetch = async (url,init) => {
    const u=new URL(url), headers=new Headers(init.headers);
    const actorRead = headers.get('authorization') === auth && headers.get('apikey') !== key;
    const privileged = headers.get('apikey') === key && !headers.has('authorization');
    if (init.cache !== 'no-store') deny('cache');
    if (init.redirect !== 'error' || !init.signal || init.signal.aborted) deny('missing request boundary');
    state.signals.push(init.signal);
    const expectedAttachment = !isCall && u.origin==='https://crm.mayerig.com' ? '812' : null;
    if (headers.get('X-CRM-Attachment-ID') !== expectedAttachment) deny('unexpected attachment header');
    if (u.pathname === '/auth/v1/user') {
      if (!actorRead || (state.bridges && !state.finished)) deny('auth access or ordering');
      return Response.json({id:state.user},{status:state.active ? 200 : 401});
    }
    if (u.pathname === '/rest/v1/profiles') {
      if (!privileged) deny('unexpected profile request');
      return Response.json([state.profile]);
    }
    if (u.pathname === '/rest/v1/clients') {
      if (!actorRead || init.redirect !== 'error' || u.searchParams.get('id') !== 'eq.'+state.row.client_id)
        deny('expected viewer for client');
      state.clientReads++;
      return Response.json(state.local ? [state.client] : []);
    }
    if (u.pathname === '/rest/v1/'+(isCall ? 'ringcentral_calls' : 'ringcentral_voicemails')) {
      if (u.searchParams.get('limit') !== '2') deny('duplicate check');
      if (privileged) {
        const field=isCall ? 'recording_id' : 'source_voicemail_id';
        if (u.searchParams.get('select') !== 'id' || u.searchParams.has('hidden_at') ||
            u.searchParams.get(field) !== 'eq.'+state.row[field]) deny('privileged lookup too broad');
        state.checks++;
        return Response.json(state.duplicateHidden ? [{id:event},{id:other}] : [{id:event}]);
      }
      if (!actorRead || init.redirect !== 'error' || u.searchParams.get('hidden_at') !== 'is.null') deny('expected viewer for event');
      const fields = u.searchParams.get('select').split(',');
      if (!fields.includes('verified_extension_id') || !fields.includes(isCall ? 'source' : 'audio_attachment_id'))
        deny('missing source evidence');
      state.api.push(state.finished);
      if (!state.access) return Response.json({message:'private fixture detail'},{status:403});
      if (state.duplicate) return Response.json([state.row,{...state.row,id:other}]);
      return Response.json(state.visible ? [state.row] : []);
    }
    if (u.origin !== 'https://crm.mayerig.com' ||
        u.pathname !== '/api/mh-ringcentral/'+(isCall ? 'recordings/318' : 'voicemails/411') ||
        headers.get('authorization') !== auth || headers.has('apikey') || init.redirect !== 'error')
      deny('unexpected destination or headers');
    state.bridges++;
    if (state.bridge) return state.bridge();
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.from(bytes)); },
      pull(controller) { state.change?.(); state.finished=true;controller.close(); }
    }), {headers:{'Content-Type':isCall ? 'audio/mpeg' : 'audio/wav'}});
  };
  t.after(()=>assert.deepEqual(state.errors,[]));
  return state;
}

async function denied(state,before=true){
  const res=await state.get();
  assert.equal(res.ok,false);
  assert.equal(res.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await res.json(),{error:'Audio unavailable.'});
  assert.equal(state.bridges,before?0:1);
}

for (const isCall of [true,false]) {
  const kind=isCall?'call':'voicemail';
  test(kind+' requires a single ID and a signed-in user',async t=>{
    const s=fixture(t,isCall);
    assert.equal((await s.get('','')).status,401);
    assert.equal((await s.get('&id=other')).status,400);
    assert.equal(s.bridges,0);
    assert.deepEqual(s.api,[]);
  });
  test(kind+' releases bytes only after two viewer reads and global ID checks',async t=>{
    const s=fixture(t,isCall),r=await s.get();
    assert.equal(r.status,200);
    assert.equal(r.headers.get('cache-control'),'private, no-store');
    assert.equal(r.headers.get('x-content-type-options'),'nosniff');
    assert.equal(r.headers.get('content-type'),isCall?'audio/mpeg':'audio/wav');
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer())],bytes);
    assert.deepEqual(s.api,[false,true]);
    assert.equal(s.checks,2);
    assert.equal(s.clientReads,2);
  });
  test(kind+' cancels every upstream read if the browser disconnects',async t=>{
    const s=fixture(t,isCall);
    s.change=()=>s.cancel.abort();
    await denied(s,false);
    assert.equal(s.signals.length,6);
    assert.ok(s.signals.every(signal=>signal.aborted));
    assert.deepEqual(s.api,[false]);
  });
  test(kind+' uses a single total deadline shorter than the route budget',async t=>{
    const s=fixture(t,isCall), deadline=new AbortController();
    const timeout=AbortSignal.timeout.bind(AbortSignal);
    let count=0;
    t.mock.method(AbortSignal,'timeout',ms=>{
      if(ms!==55000)return timeout(ms);
      count++;
      return deadline.signal;
    });
    assert.equal((isCall?callConfig:voicemailConfig).maxDuration,60);
    assert.equal((await s.get()).status,200);
    assert.equal(count,1);
    assert.equal(s.signals.length,11);
    deadline.abort();
    assert.ok(s.signals.every(signal=>signal.aborted));
  });
  const invalid=[
    ['a denied viewer query',s=>s.access=false],
    ['an invisible row',s=>s.visible=false],
    ['an inaccessible client',s=>s.local=false],
    ['a disabled profile',s=>s.profile.active=false],
    ['a different assignment',s=>s.client.assigned_agent_id=other],
    ['a conflicting client',s=>s.client.id=other],
    ['a duplicate',s=>s.duplicate=true],
    ['a hidden duplicate',s=>s.duplicateHidden=true],
    ['a hidden row',s=>s.row.hidden_at='2026-12-13T12:35:00Z'],
    ['a native verified extension',s=>s.row.verified_extension_id='902'],
    ['missing extension evidence',s=>delete s.row.verified_extension_id],
    ['a different external phone',s=>s.row.from_phone='+12025550105'],
    ['a matching suffix only',s=>s.row.from_phone='+442025550101'],
    ['a foreign ten-digit number',s=>s.row.from_phone='+2025550101'],
    ['a missing phone',s=>s.client.phone=null],
    ...(isCall ? [
      ['a native source',s=>s.row.source='ringcentral'],
      ['an omitted source',s=>delete s.row.source],
      ['a changed recording',s=>s.row.recording_id='319'],
      ['an unknown direction',s=>s.row.direction='other'],
      ['a conflicting contact phone',s=>s.row.contact_phone='2025550104']
    ]:[
      ['a changed local ID',s=>s.row.id=other],
      ['an invalid provider ID',s=>s.row.source_voicemail_id='../'],
      ['an invalid attachment ID',s=>s.row.audio_attachment_id='812/other'],
      ['a missing audio attachment',s=>s.row.audio_attachment_id=null]
    ])
  ];
  for(const [label,mutate] of invalid){
    test(kind+' denies '+label+' prior to fetching audio',async t=>{
      const s=fixture(t,isCall);mutate(s);await denied(s);
    });
  }
  for(const [label,mutate] of [
    ['expired login',s=>s.active=false],['lost row access',s=>s.visible=false],
    ['revoked client',s=>s.local=false],['ID collision',s=>s.duplicateHidden=true],
    ['agent reassignment',s=>s.client.assigned_agent_id=other],
    ['extension changed',s=>s.row.verified_extension_id='902'],
    ['timestamp changed',s=>s.row[isCall?'started_at':'received_at']='2026-12-14T12:34:56Z'],
    ['source changed',s=>s.row[isCall?'source_call_id':'source_voicemail_id']='123'],
    ...(isCall?[['call origin changed',s=>s.row.source='ringcentral']]:[['attachment changed',s=>s.row.audio_attachment_id='123']])
  ]){
    test(kind+' withholds downloaded bytes after '+label,async t=>{
      const s=fixture(t,isCall);s.profile.role='owner';s.change=()=>mutate(s);await denied(s,false);
    });
  }
  test(kind+' refuses upstream redirects, errors, oversized bodies and non-audio',async t=>{
    const s=fixture(t,isCall);
    for(const init of [{status:302},{status:500},{headers:{'content-type':'text/html'}},
      {headers:{'content-type':'audio/wav','content-length':String(65*1024*1024)}}]){
      s.bridges=0;s.bridge=()=>new Response('private fixture detail',init);
      await denied(s,false);
    }
  });
}

test('outbound call resolves the destination, not the shared business line',async t=>{
  const s=fixture(t,true);
  Object.assign(s.row,{direction:'Outbound',from_phone:'+12025550106',to_phone:'202 555 0101'});
  assert.equal((await s.get()).status,200);
  s.bridges=0;s.row.to_phone='2025550105';
  await denied(s);
});
