import test from 'node:test';
import assert from 'node:assert/strict';
import { POST } from '../api/ringcentral-sync.js';
const agent='00000000-0000-4000-8000-000000000004';
const id='00000000-0000-4000-8000-000000000001';
const actor='00000000-0000-4000-8000-000000000002';
const other='00000000-0000-4000-8000-000000000003';
const body={action:'phone_target',client_id:id};
const auth='Bearer synthetic',secret='synthetic-service-key';
function request(data=body,options={}){
  const {method='POST',headers={},suffix='',signal}=options;
  return new Request('https://example.invalid/api/ringcentral-sync'+suffix,{
    method,headers:{authorization:auth,'content-type':'application/json',...headers},signal,
    body:method==='GET'?undefined:typeof data==='string'?data:JSON.stringify(data)
  });
}

function fixture(t){
  const f={actor,role:'admin',active:true,visible:true,client:{
    id,phone:'(202) 555-0143',assigned_agent_id:agent,
    status:'active'
  },owner:{id:agent,role:'owner',active:true},holds:[],grants:[{client_id:id}],
  otherRows:[],checks:0,requests:[],failures:[],change:()=>{}};
  const config={SUPABASE_SECRET_KEY:secret,RINGCENTRAL_ENABLED:'false',
    RINGCENTRAL_SYNC_ENABLED:'false',ARCTOS_PHONE_MODE:undefined};
  const old=Object.fromEntries(Object.keys(config).map(key=>[key,process.env[key]]));
  function set(values){
    for(const [key,value] of Object.entries(values)){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  }
  set(config);
  t.after(()=>{set(old);assert.deepEqual(f.failures,[]);});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    try{
      const {origin,pathname,searchParams:q}=new URL(url);
      const {headers,method='GET'}=options;
      const viewer=headers.Authorization===auth;
      f.requests.push([pathname,viewer]);
      assert.ok(origin.startsWith('https://')&&origin.endsWith('.supabase.co'));
      assert.ok(options.signal);
      assert.equal(options.cache,'no-store');
      assert.equal(options.redirect,'error');
      assert.ok(headers.apikey);
      assert.equal(headers.apikey===secret,!viewer);
      assert.equal(method,pathname==='/rest/v1/rpc/shared_line_eligible_clients'?'POST':'GET');
      if(!viewer)assert.equal(headers.Authorization,undefined);
      if(pathname==='/auth/v1/user'){
        assert.ok(viewer);
        if(++f.checks===2)f.change(f);
        return Response.json({id:f.actor,is_anonymous:!!f.anonymous});
      }
      if(pathname==='/rest/v1/profiles'){
        assert.equal(viewer,false);
        const profile=q.get('limit')==='1';
        assert.equal(q.get('id'),'eq.'+(profile?f.actor:f.client.assigned_agent_id));
        return Response.json(profile?[{id:f.actor,role:f.role,active:f.active}]:[f.owner]);
      }
      if(pathname==='/rest/v1/clients'){
        if(viewer){
          assert.equal(q.get('id'),'eq.'+id);
          assert.equal(q.get('select'),'id,assigned_agent_id,phone,status');
          return Response.json(f.visible?[f.client]:[]);
        }
        assert.equal(q.get('phone'),'not.is.null');
        if(f.paged){
          assert.equal(q.get('limit'),'500');
          if(q.get('offset')==='500')return Response.json(f.otherRows);
          assert.equal(q.get('offset'),'0');
          return Response.json([f.client,...Array.from({length:499},(_,i)=>({
            id:'10000000-0000-4000-8000-'+String(i).padStart(12,'0'),phone:'',assigned_agent_id:other
          }))]);
        }
        assert.equal(q.get('offset'),'0');
        return Response.json(f.deleted?[]:[f.current??f.client,...f.otherRows]);
      }
      if(pathname==='/rest/v1/campaign_members'){
        assert.equal(viewer,false);
        assert.equal(q.get('client_id'),'eq.'+id);
        assert.equal(q.get('contact_status'),'eq.do_not_call');
        assert.equal(q.get('select'),'id');
        assert.equal(q.get('limit'),'1');
        assert.equal(q.has('campaign_id'),false);
        if(f.unavailable)return Response.json({message:'sensitive'},{status:503});
        return Response.json(f.holds);
      }
      if(pathname==='/rest/v1/rpc/shared_line_eligible_clients'){
        assert.ok(viewer);
        assert.deepEqual(JSON.parse(options.body),{p_ids:[id]});
        return Response.json(f.grants);
      }
      assert.fail('Unexpected destination');
    }catch{f.failures.push('Unexpected transport or authorization');throw Error('withheld');}
  });
  return f;
}

async function response(req=request(),status=403){
  const result=await POST(req);
  assert.equal(result.status,status);
  assert.equal(result.headers.get('cache-control'),'private, no-store');
  assert.equal(result.headers.get('access-control-allow-origin'),null);
  const data=await result.json();
  if(status!==200)assert.deepEqual(data,{error:'Calling is unavailable.'});
  return data;
}

for(const role of ['owner','admin','agent'])test(role+' sees only a freshly validated canonical saved target with sync off',async t=>{
  const f=fixture(t);
  f.role=role;
  if(role==='agent')f.actor=agent;
  const status=f.client.status=role==='agent'?'inactive':role==='admin'?'active':'prospect';
  assert.deepEqual(await response(request(),200),{client:{id,status,assigned_agent_id:agent,phone:'+12025550143'}});
  assert.equal(f.checks,2);
  for(const path of ['/rest/v1/clients','/rest/v1/profiles','/rest/v1/campaign_members','/rest/v1/rpc/shared_line_eligible_clients']){
    assert.equal(f.requests.filter(([p])=>p===path).length,['/rest/v1/clients','/rest/v1/profiles'].includes(path)?4:2);
  }
});
test('only the bounded two-field JSON POST and a bearer credential reach the database',async t=>{
  const f=fixture(t);
  for(const data of [null,[],{},'broken',{...body,phone:'+12025550142'},{...body,extension:'101'},
    {...body,action:'sync'},{...body,client_id:other+'&id=neq.'+id},{...body,client_id:[id]},
    '{"action":"other","action":"phone_target","client_id":"'+id+'"}'])await response(request(data),400);
  await response(request(' '.repeat(300)),413);
  await response(request(body,{method:'GET'}),405);
  await response(request(body,{suffix:'?phone=1'}),400);
  for(const [name,value,status] of [['authorization','',401],['authorization','Basic example',401],
      ['authorization','Bearer one, Bearer two',401],['sec-fetch-site','cross-site',400],
      ['content-length','999',413],['content-length','12',400],['content-type','text/plain',415]]){
    await response(request(body,{headers:{[name]:value}}),status);
  }
  assert.equal(f.requests.length,0);
});
test('rejects malformed, partial and international numbers rather than matching their suffix',async t=>{
  const f=fixture(t);
  for(const phone of ['','+2025550143','+442025550143','2025550143 ext. 5','2025550143#','1235550143','2021550143']){
    f.client.phone=phone;
    await response();
  }
});
test('service-side DNC check is mandatory even if viewer campaign data is incomplete',async t=>{
  const f=fixture(t);
  f.holds=[{id:other}];await response();
  f.holds={};await response();
  f.unavailable=true;await response(request(),503);
  assert.equal(f.requests.filter(([path])=>path==='/rest/v1/campaign_members').length,3);
});
for(const [label,change] of Object.entries({
  'unrelated viewer':f=>f.role='agent',
  'changed viewer':f=>f.actor=other,
  'revoked viewer':f=>f.active=false,
  'lost viewer RLS':f=>f.visible=false,
  'new owner':f=>f.client.assigned_agent_id=other,
  'inactive owner':f=>f.owner.active=false,
  'unauthorized assignee role':f=>f.owner.role='admin',
  'deleted client':f=>f.deleted=true,
  'deceased client':f=>f.client.status='deceased',
  'unknown status':f=>f.client.status=null,
  'changed status':f=>f.client.status='inactive',
  'changed phone':f=>f.client.phone='+12025550142',
  'crossed directory':f=>f.current={...f.client,id:other},
  'hidden duplicate':f=>f.otherRows=[{...f.client,id:other,phone:'+12025550143'}],
  'withdrawn grant':f=>f.grants=[],
  'wrong grant':f=>f.grants=[{client_id:other}],
  'duplicate grants':f=>f.grants.push({client_id:id}),
  'malformed permission':f=>f.grants[0].extra=true,
  'new Do Not Call':f=>f.holds=[{id:other}]
}))test('withholds a target on '+label+' during the second check',async t=>{
  const f=fixture(t);f.change=change;
  await response();
  assert.equal(f.checks,2);
});

test('a verified agent may be assigned an Arctos client, but an anonymous user cannot dial',async t=>{
  const f=fixture(t);
  f.owner.role='agent';
  await response(request(),200);
  f.anonymous=true;
  await response(request(),401);
});
test('a cancelled request cannot return a number',async t=>{
  const f=fixture(t),controller=new AbortController();
  f.change=()=>controller.abort();
  await response(request(body,{signal:controller.signal}),503);
});
test('a hidden duplicate on a later page vetoes a previously eligible client',async t=>{
  const f=fixture(t);
  f.paged=true;
  f.change=()=>{f.otherRows.push({...f.client,id:other,phone:'+12025550143',assigned_agent_id:other});};
  await response();
  assert.equal(f.checks,2);
  assert.equal(f.requests.filter(([p,viewer])=>p==='/rest/v1/clients'&&!viewer).length,4);
});
