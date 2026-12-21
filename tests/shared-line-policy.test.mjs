import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {sharedLinePolicy} from '../server/shared-line-policy.js';
import {sharedThreadTag} from '../server/shared-twilio-router.js';
import {ISAIAH_AGENT_ID} from '../server/platinum-sms.js';

const md5=value=>createHash('md5').update(value).digest('hex');
const stamp=ms=>new Date(Date.now()+ms).toISOString();
const deny=promise=>assert.rejects(promise,error=>
  error.message==='Shared messaging unavailable.'&&error.status===503&&!error.cause);
const key=randomBytes(32).toString('hex');
const original={...process.env};
test.beforeEach(t=>{
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.PLATINUM_DEDICATED_SMS_SENDER;
  Object.assign(process.env,{VERCEL_ENV:'production',ARCTOS_SMS_INBOUND_MODE:'shared',OFFICE_SHARED_SMS_ENABLED:'true',
    ARCTOS_SMS_THREAD_KEY:key,OFFICE_PRIVATE_NUMBERS:''});
  const transport=t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected fetch');});
  t.after(()=>assert.equal(transport.mock.callCount(),0));
});
test.after(()=>{
  for(const k of Object.keys(process.env))if(!(k in original))delete process.env[k];
  Object.assign(process.env,original);
});

function fixture(scope='arctos') {
  const platinum=scope==='platinum',clientId=randomUUID(),agentId=platinum?ISAIAH_AGENT_ID:randomUUID();
  const input={scope,clientId,agentId,accountSid:'AC'+'a'.repeat(32),from:'+13125550100',to:'+12125550101',
    serviceSid:'MG'+'b'.repeat(32),actorId:randomUUID(),route:'office',operationId:randomUUID(),
    messageHash:randomBytes(32).toString('hex'),bulk:false};
  const tag=sharedThreadTag({account_sid:input.accountSid,to:input.from,from:input.to},key);
  const fingerprint=md5(clientId+':'+agentId);
  const head={tag,revision:2,previous:1,scope,evidence:'office_reply',claim_ref:randomUUID(),
    fingerprint,published_at:stamp(-40000),expires_at:stamp(180000)};
  const owner={eligible:true,count:1,client_id:clientId,fingerprint};
  const empty={eligible:false,count:0,client_id:null,fingerprint:md5('')};
  const entry=[scope,'office','mayer_insurance_group','transactional',input.accountSid,input.serviceSid,input.from];
  process.env.SHARED_SMS_TRANSACTIONAL_ROUTES=JSON.stringify([entry]);
  const state={head,owner,empty,reminders:[],claims:[[head],[head]],history:[],entry,
    revisions:[{revision:'12',veto:false},{revision:'12',veto:false}],
    clients:[{id:clientId,assigned_agent_id:agentId,status:'active',phone:'(212) 555-0101'}],
    profiles:[{id:agentId,role:'agent',active:true}],grant:[{client_id:clientId}],stops:[]};
  const controller=new AbortController();
  function adapter(remote) {
    return async(path,{signal,method='GET',body})=>{
      const url=new URL(path,'https://fixture.invalid'),name=url.pathname.split('/').at(-1);
      state.history.push({remote,name,method,body,path});
      assert.equal(signal,controller.signal);
      assert.ok(!JSON.stringify({path,body}).includes(key));
      if(remote)assert.ok(state.history.some(row=>row.name==='sms_shared_thread_claims'));
      if(state.reject===name)throw Object.assign(Error('private transport failure'),{status:401});
      if(name==='sms_shared_thread_claims'){
        assert.equal(remote,false);
        assert.equal(url.searchParams.get('tag'),'eq.'+tag);
        assert.equal(url.searchParams.get('order'),'revision.desc');
        assert.equal(url.searchParams.get('limit'),'1');
        assert.deepEqual([...url.searchParams.keys()].sort(),['limit','order','select','tag']);
        assert.deepEqual(url.searchParams.get('select').split(',').sort(),Object.keys(head).sort());
        return state.claims.shift();
      }
      if(name==='arctos_reminder_phone'){
        assert.equal(remote,false);
        assert.equal(url.searchParams.get('phone'),'in.('+input.from+','+input.to+')');
        return state.reminders;
      }
      if(name==='clients'||name==='profiles'){
        assert.equal(remote,platinum);
        assert.equal(url.searchParams.get('id'),'eq.'+(name==='clients'?clientId:agentId));
        if(name==='clients')assert.equal(url.searchParams.get('platinum_removed_at'),platinum?'is.null':null);
        return state[name];
      }
      assert.equal(method,'POST');
      if(name==='shared_sms_stop_veto'){
        assert.equal(remote,false);
        assert.deepEqual(body,{p_phone:input.to,p_sender:input.from});
        return state.revisions.shift();
      }
      if(name===(remote?'platinum_shared_sms_probe_v1':'sms_recipient_probe')){
        assert.deepEqual(body,{p_phone:input.to});
        if(remote)state.afterPartnerProbe?.();
        return remote===platinum?state.owner:state.empty;
      }
      assert.equal(remote,platinum);
      if(name==='shared_line_eligible_clients'){
        assert.deepEqual(body,{p_ids:[clientId]});
        return state.grant;
      }
      assert.equal(name,platinum?'platinum_gateway_opted_out_clients':'native_sms_opted_out_clients');
      assert.deepEqual(body,platinum?{p_ids:[clientId]}:{p_ids:[clientId],p_sender:input.from});
      return state.stops;
    };
  }
  const options={local:adapter(false),partner:adapter(true),signal:controller.signal};
  return {state,input,run:(extra={})=>sharedLinePolicy({...input,...extra},options),controller};
}

for(const scope of ['arctos','platinum']){
  test(scope+' active producer requires a reviewed transactional route, claim and STOP revision',async()=>{
    for(const evidence of ['directory','reply','office_reply']){
      const {state,run}=fixture(scope);
      state.head.evidence=evidence;
      assert.deepEqual(await run(),{claim:state.head.claim_ref,revision:'12',brand:'mayer_insurance_group'});
      assert.equal(state.revisions.length,0);
      assert.equal(state.claims.length,0);
      assert.equal(state.history.filter(r=>r.name==='shared_line_eligible_clients').length,1);
      assert.equal(state.history.filter(r=>r.name.endsWith('opted_out_clients')).length,1);
      if(scope==='arctos')assert.deepEqual(state.history.filter(r=>r.remote).map(r=>r.name),['platinum_shared_sms_probe_v1']);
    }
  });
  test(scope+' accepts only the explicit same-agency brand and route',async()=>{
    const {state,run}=fixture(scope);
    const brand=scope==='arctos'?'arctos':'platinum_financial';
    state.entry[2]=brand;
    process.env.SHARED_SMS_TRANSACTIONAL_ROUTES=JSON.stringify([state.entry]);
    assert.equal((await run()).brand,brand);
    for(const [index,value] of [[0,'office'],[1,'native'],[2,scope==='arctos'?'platinum_financial':'arctos'],
      [2,''],[2,'*'],[3,'bulk'],[3,'marketing'],[3,''],[4,'AC'+'c'.repeat(32)],
      [5,'MG'+'c'.repeat(32)],[6,'+13125550102']]){
      const next=fixture(scope);
      next.state.entry[index]=value;
      process.env.SHARED_SMS_TRANSACTIONAL_ROUTES=JSON.stringify([next.state.entry]);
      await deny(next.run());
      assert.equal(next.state.history.length,0);
    }
  });
  test(scope+' selects only its own route when all four paths share one line',async()=>{
    const {state,run}=fixture(scope);
    const routes=['arctos','platinum'].flatMap(agency=>['native','office'].map(origin=>[
      agency,origin,origin==='native'?'mayer_insurance_group':agency==='arctos'?'arctos':'platinum_financial',
      ...state.entry.slice(3)]));
    process.env.SHARED_SMS_TRANSACTIONAL_ROUTES=JSON.stringify(routes);
    assert.equal((await run()).brand,scope==='arctos'?'arctos':'platinum_financial');
  });
  test(scope+' refuses an absent, ambiguous or malformed release setting before lookups',async()=>{
    const {state,run}=fixture(scope);
    delete process.env.SHARED_SMS_TRANSACTIONAL_ROUTES;
    await deny(run({brand:'mayer_insurance_group',purpose:'transactional'}));
    for(const invalid of ['true','false','',null,'{}','[]','{',JSON.stringify([state.entry,state.entry]),
      JSON.stringify([state.entry,null]),JSON.stringify([[...state.entry,'extra']])]){
      process.env.SHARED_SMS_TRANSACTIONAL_ROUTES=invalid;
      await deny(run());
    }
    assert.equal(state.history.length,0);
  });
  test(scope+' holds bulk regardless of UI confirmation or actor',async()=>{
    for(const route of ['native','office']){
      const {state,run}=fixture(scope);
      state.entry[1]=route;
      process.env.SHARED_SMS_TRANSACTIONAL_ROUTES=JSON.stringify([state.entry]);
      await deny(run({route,bulk:true,consentConfirmed:true}));
      assert.equal(state.history.length,0);
    }
  });
  test(scope+' rechecks the reviewed route after a directory lookup',async()=>{
    const {state,run}=fixture(scope);
    state.afterPartnerProbe=()=>{delete process.env.SHARED_SMS_TRANSACTIONAL_ROUTES;};
    await deny(run());
  });
  test(scope+' missing, expired, held or mismatched approval cannot expose the contact to Platinum',async()=>{
    for(const change of [null,...['office','private','legacy','disputed'].map(scope=>({scope})),
      {evidence:'hold'},{scope:scope==='arctos'?'platinum':'arctos'},{tag:'b'.repeat(64)},
      {fingerprint:md5('old')},{claim_ref:'bad'},{revision:1},{published_at:stamp(9000)},
      {expires_at:stamp(-500)},{expires_at:stamp(86400000)},{expires_at:'2026-02-31T00:00:00Z'}]){
      const {state,run}=fixture(scope);
      state.claims[0]=change?[{...state.head,...change}]:[];
      await deny(run());
      assert.ok(!state.history.some(r=>r.remote));
    }
  });
  test(scope+' excludes duplicates, missing assignments, bad probes and withdrawn grants',async()=>{
    for(const change of [
      s=>s.owner.count++,s=>s.owner.client_id=randomUUID(),s=>s.owner.fingerprint=md5('changed'),
      s=>s.empty.count++,s=>s.empty.eligible=true,s=>s.empty={...s.owner},s=>s.empty=null,
      s=>s.clients=[],s=>s.clients[0].status='inactive',s=>s.clients[0].phone='+12125550178',
      s=>s.clients[0].assigned_agent_id=randomUUID(),s=>s.profiles[0].active=false,
      s=>s.profiles[0].role='admin',s=>s.grant=[],s=>s.grant[0].client_id=randomUUID(),
      s=>s.grant.push(s.grant[0]),s=>s.grant[0].unsafe=true
    ]){
      const {state,run}=fixture(scope);
      change(state);
      await deny(run());
    }
  });
  test(scope+' rejects STOP before, during or after consent and rechecks the latest claim',async()=>{
    for(const change of [
      s=>s.revisions[0].veto=true,s=>s.revisions[1].veto=true,s=>s.revisions[1].revision='13',
      s=>s.revisions[0].revision='01',s=>s.revisions[0].revision=12,s=>s.revisions[1]=null,
      s=>s.stops=null,s=>s.stops=[{client_id:s.head.claim_ref}],s=>s.stops=[{client_id:s.clients[0].id}],
      s=>s.claims[1]=[],s=>s.claims[1]=[{...s.head,claim_ref:randomUUID()}],
      s=>s.claims[1]=[{...s.head,scope:'legacy'}],s=>s.claims[1]=[{...s.head,revision:3,previous:2}]
    ]){
      const {state,run}=fixture(scope);
      change(state);
      await deny(run());
    }
  });
  test(scope+' transport errors stay private and never authorize a send',async()=>{
    const {state,run}=fixture(scope);
    await run();
    for(const operation of new Set(state.history.map(row=>row.name))){
      const denied=fixture(scope);
      denied.state.reject=operation;
      await deny(denied.run());
    }
  });
  test(scope+' ownership changes or expiry during the live directory check invalidate the result',async t=>{
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    const moved=fixture(scope);
    moved.state.afterPartnerProbe=()=>{
      if(scope==='platinum')moved.state.empty.count=1;
      else moved.state.owner.fingerprint=md5('different agent');
    };
    await deny(moved.run());
    assert.equal(moved.state.claims.length,0);
    const elapsed=fixture(scope);
    elapsed.state.afterPartnerProbe=()=>{now+=181000;};
    await deny(elapsed.run());
    assert.equal(elapsed.state.claims.length,0);
  });
}
test('invalid context, missing key, canceled requests and a substituted Platinum producer fail closed',async()=>{
  for(const fields of [{scope:'office'},{scope:'other'},{scope:'platinum'},{clientId:''},{agentId:'bad'},
    {serviceSid:'wrong'},{operationId:null},{actorId:undefined},{route:'legacy'},{route:''},
    {messageHash:'bad'},{bulk:1},{bulk:'false'},{bulk:undefined},
    {agentId:randomUUID()},{from:'+12125550101'},{to:'2125550101'},{from:'+13125550100 '},{accountSid:'wrong'}]){
    const {state,run}=fixture(fields.agentId?'platinum':'arctos');
    await deny(run(fields));
    assert.equal(state.history.length,0);
  }
  const {state,run,controller}=fixture();
  controller.abort();
  await deny(run());assert.deepEqual(state.history,[]);
  delete process.env.ARCTOS_SMS_THREAD_KEY;
  await deny(fixture().run());
  process.env.ARCTOS_SMS_THREAD_KEY=key;
  process.env.ARCTOS_SMS_INBOUND_MODE='local';
  await deny(fixture().run());
  await deny(sharedLinePolicy(null,null));
});
test('private sender, private contact and dynamic reminders stop before any partner request',async()=>{
  for(const field of ['from','to']){
    const {state,input,run}=fixture('platinum');
    process.env.OFFICE_PRIVATE_NUMBERS=input[field];
    await deny(run());assert.deepEqual(state.history,[]);
  }
  delete process.env.OFFICE_PRIVATE_NUMBERS;
  const {state,run}=fixture('platinum');
  state.reminders=[{user_id:randomUUID()}];
  await deny(run());assert.ok(!state.history.some(r=>r.remote));
  const inbound=await readFile(new URL('../server/twilio-inbound.js',import.meta.url),'utf8');
  const policy=await readFile(new URL('../server/shared-line-policy.js',import.meta.url),'utf8');
  assert.ok(inbound.includes('export const privateLine='));
  assert.ok(policy.includes('!privateLine(number)'));
});
