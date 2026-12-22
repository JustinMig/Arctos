import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { handleOfficeSmsPermit } from '../server/office-sms-permit.js';
import { POST } from '../api/office-sms-permit.js';
import { ISAIAH_AGENT_ID } from '../server/platinum-sms.js';
import { sharedThreadTag } from '../server/shared-twilio-router.js';

const endpoint='https://mh.mayerig.com/api/office-sms-permit';
const freshKey=()=>randomBytes(32).toString('hex');
const digest=text=>createHash('sha256').update(text).digest('hex');

function fixture(t,scope) {
  const env={
    VERCEL_ENV:'production',ARCTOS_SMS_INBOUND_MODE:'shared',OFFICE_SHARED_SMS_ENABLED:'true',
    OFFICE_ARCTOS_SMS_PERMIT_KEY:freshKey(),OFFICE_PLATINUM_SMS_PERMIT_KEY:freshKey(),
    ARCTOS_SMS_THREAD_KEY:freshKey(),PLATINUM_SMS_BRIDGE_KEY:freshKey(),TWILIO_AUTH_TOKEN:freshKey(),
    TWILIO_PHONE_NUMBER:'+12025550100',TWILIO_ACCOUNT_SID:'AC'+'a'.repeat(32),
    TWILIO_MESSAGING_SERVICE_SID:'MG'+'b'.repeat(32)
  };
  const entry=[scope,'office','mayer_insurance_group','transactional',
    env.TWILIO_ACCOUNT_SID,env.TWILIO_MESSAGING_SERVICE_SID,env.TWILIO_PHONE_NUMBER];
  env.SHARED_SMS_TRANSACTIONAL_ROUTES=JSON.stringify([entry]);
  const prior={...process.env};
  for(const name of ['VERCEL_TARGET_ENV','PLATINUM_DEDICATED_SMS_SENDER','OFFICE_PRIVATE_NUMBERS'])delete process.env[name];
  Object.assign(process.env,env);
  t.after(()=>{
    for(const k of Object.keys(process.env))if(!(k in prior))delete process.env[k];
    Object.assign(process.env,prior);
  });
  const transport=t.mock.method(globalThis,'fetch',async()=>assert.fail('unexpected transport'));
  const key=scope==='arctos'?env.OFFICE_ARCTOS_SMS_PERMIT_KEY:env.OFFICE_PLATINUM_SMS_PERMIT_KEY;
  const line=[env.TWILIO_PHONE_NUMBER,env.TWILIO_ACCOUNT_SID,env.TWILIO_MESSAGING_SERVICE_SID];
  const sign=value=>createHmac('sha256',Buffer.from(key,'hex')).update(value).digest('hex');
  const input={scope,clientId:randomUUID(),agentId:scope==='platinum'?ISAIAH_AGENT_ID:randomUUID(),actorId:randomUUID(),operationId:randomUUID(),
    messageHash:digest('fixture'),bulk:false,to:'+12025550101'};
  const state={claim:randomUUID(),revision:'3',brand:entry[2]};
  const calls=[];
  async function request({version=2,changes={},tamper={}}={}) {
    const fields={...input,issued:Date.now(),nonce:randomUUID(),...changes};
    const mac=sign('office-sms-request-v'+version+'\n'+JSON.stringify(fields)+'\n'+JSON.stringify(line));
    const body=JSON.stringify({...fields,...tamper});
    const response=await handleOfficeSmsPermit(new Request(endpoint,{method:'POST',body,
      headers:{'content-type':'application/json','x-office-signature':mac}}),
      async params=>{calls.push(params);return state;});
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    if(response.status===403){assert.equal(await response.text(),'');return null;}
    assert.equal(response.status,200);
    const reply=await response.json();
    assert.deepEqual(Object.keys(reply).sort(),['marker','signature']);
    assert.match(reply.marker,/^[0-9a-f]{64}$/);
    assert.equal(reply.signature,sign('office-sms-response-v2\n'+body+'\n'+reply.marker));
    return reply.marker;
  }
  return {state,request,calls,input,line,entry,sign,env,transport};
}

for(const scope of ['arctos','platinum']) {
  test(scope+' delegated permits reject downgrade and unsigned changes before lookups',async t=>{
    const {request,calls}=fixture(t,scope);
    assert.equal(await request({version:1}),null);
    for(const tamper of [{actorId:randomUUID()},{messageHash:digest('other')},{operationId:randomUUID()},{bulk:true}])
      assert.equal(await request({tamper}),null);
    for(const changes of [{bulk:undefined},{bulk:'false'},{nonce:'A'+randomUUID().slice(1)},{actorId:undefined},
      {operationId:'invalid'},{messageHash:undefined},{issued:Date.now()-20000},{body:'unexpected'}])
      assert.equal(await request({changes}),null);
    assert.equal(calls.length,0);
  });
  test(scope+' delegated proof binds the actor, payload, decision and original sender',async t=>{
    const {request,state,calls,input,line,entry}=fixture(t,scope);
    const first=await request();
    assert.ok(first);
    const [from,accountSid,serviceSid]=line;
    assert.deepEqual(calls[0],{...input,from,accountSid,serviceSid,route:'office'});
    assert.equal(await request(),first);
    for(const changes of [{actorId:randomUUID()},{messageHash:digest('other')},{operationId:randomUUID()}]){
      const next=await request({changes});
      assert.ok(next&&next!==first);
    }
    state.revision='4';
    assert.notEqual(await request(),first);
    state.revision='3';
    state.claim=randomUUID();
    assert.notEqual(await request(),first);
    const count=calls.length;
    assert.equal(await request({changes:{bulk:true}}),null);
    assert.equal(calls.length,count);
    state.brand=scope==='platinum'?'platinum_financial':'arctos';
    assert.equal(await request(),null);
    entry[2]=state.brand;
    process.env.SHARED_SMS_TRANSACTIONAL_ROUTES=JSON.stringify([entry]);
    assert.ok(await request());
    delete process.env.SHARED_SMS_TRANSACTIONAL_ROUTES;
    assert.equal(await request(),null);
  });
}

// Exercise the actual exported route and both read-only database adapters.
function exchange(t,scope){
  const f=fixture(t,scope);
  const {env,input,line,sign,state,transport}=f;
  const [from,account,service]=line;
  const remote=scope==='platinum';
  const tag=sharedThreadTag({account_sid:account,from:input.to,to:from},env.ARCTOS_SMS_THREAD_KEY);
  const md5=s=>createHash('md5').update(s).digest('hex');
  const fingerprint=md5(input.clientId+':'+input.agentId);
  const used=[],faults=[];
  const head={scope,revision:1,previous:null,claim_ref:state.claim,evidence:'office_reply',fingerprint,tag,
    published_at:new Date(Date.now()-10000).toISOString(),expires_at:new Date(Date.now()+120000).toISOString()};
  process.env.SUPABASE_SECRET_KEY='synthetic';
  t.after(()=>assert.deepEqual(faults,[]));
  transport.mock.mockImplementation(async(url,init)=>{
    try{
      const target=new URL(url);
      assert.equal(init.cache,'no-store');
      assert.equal(init.redirect,'error');
      assert.ok(init.signal&&!init.signal.aborted);
      assert.ok(!JSON.stringify({url,...init}).includes(input.messageHash));
      assert.ok(!JSON.stringify({url,...init}).includes(input.actorId));
      assert.ok(!JSON.stringify({url,...init}).includes(input.operationId));
      const partner=target.pathname==='/functions/v1/platinum-sms-data';
      const method=init.method||'GET';
      const req=partner?JSON.parse(init.body):{method,path:target.pathname+target.search};
      if(partner){
        assert.equal(init.headers['x-platinum-sms-key'],env.PLATINUM_SMS_BRIDGE_KEY);
        assert.equal(method,'POST');
      }else assert.equal(init.headers.apikey,'synthetic');
      assert.ok(target.protocol==='https:'&&target.hostname.endsWith('.supabase.co'));
      const path=new URL(req.path,'https://fixture.invalid');
      const op=path.pathname.split('/').at(-1);
      used.push([partner,op]);
      assert.equal(req.method,path.pathname.startsWith('/rest/v1/rpc/')?'POST':'GET');
      if(op==='crm_message_gate')return Response.json({paused:!!state.paused,revision:'1'});
      if(op==='sms_shared_thread_claims'){
        assert.equal(partner,false);
        assert.equal(path.searchParams.get('tag'),'eq.'+tag);
        return Response.json([head]);
      }
      if(op==='arctos_reminder_phone')return Response.json(state.reminder?[{user_id:input.agentId}]:[]);
      if(op==='shared_sms_stop_veto')return Response.json({veto:!!state.stopped,revision:'3'});
      if(op==='sms_recipient_probe'||op==='platinum_shared_sms_probe_v1'){
        if(partner)state.afterProbe?.();
        return Response.json(remote===partner?{count:1,client_id:input.clientId,eligible:true,fingerprint}:
          {count:0,client_id:null,eligible:false,fingerprint:md5('')});
      }
      assert.equal(partner,remote);
      if(op==='clients'){
        if(remote)assert.equal(path.searchParams.get('platinum_removed_at'),'is.null');
        return Response.json([{id:input.clientId,phone:state.phone||input.to,status:'active',assigned_agent_id:input.agentId}]);
      }
      if(op==='profiles')return Response.json([{id:input.agentId,role:'owner',active:true}]);
      if(op==='shared_line_eligible_clients')return Response.json([{client_id:input.clientId}]);
      assert.equal(op,remote?'platinum_gateway_opted_out_clients':'native_sms_opted_out_clients');
      return Response.json([]);
    }catch{
      faults.push('unexpected transport');
      throw Error();
    }
  });
  async function post(options={}){
    const fields={...input,issued:Date.now(),nonce:randomUUID()};
    const raw=JSON.stringify(fields);
    const signature=sign('office-sms-request-v2\n'+raw+'\n'+JSON.stringify([from,account,service]));
    const request=new Request(options.url||endpoint,{body:options.raw??raw,method:'POST',
      headers:{'content-type':'application/json','x-office-signature':signature,...options.headers}});
    const response=await POST(request,{policy:()=>assert.fail('untrusted runtime context')});
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'),null);
    if(options.unread)assert.equal(request.bodyUsed,false);
    if(response.status!==200){
      assert.equal(await response.text(),'');
      return response.status;
    }
    const proof=await response.json();
    assert.deepEqual(Object.keys(proof).sort(),['marker','signature']);
    assert.equal(proof.signature,sign('office-sms-response-v2\n'+raw+'\n'+proof.marker));
    return response.status;
  }
  return {post,used,state,input,env};
}
for(const scope of ['arctos','platinum']){
  test(scope+' canonical Office request receives a bounded read-only permit and fails closed on withdrawal',async t=>{
    const {post,used,state,input}=exchange(t,scope);
    assert.equal(await post(),200);
    assert.equal(used.filter(([,op])=>op==='sms_shared_thread_claims').length,2);
    assert.equal(used.filter(([,op])=>op==='shared_sms_stop_veto').length,2);
    state.paused=true;assert.equal(await post(),403);state.paused=false;
    state.phone='carrier:'+input.to;
    assert.equal(await post(),403);
    delete state.phone;
    state.stopped=true;
    assert.equal(await post(),403);
    state.stopped=false;
    state.reminder=true;
    used.length=0;
    assert.equal(await post(),403);
    assert.ok(!used.some(([remote])=>remote));
    state.reminder=false;
    process.env.OFFICE_PRIVATE_NUMBERS=input.to;
    used.length=0;
    assert.equal(await post(),403);
    assert.equal(used.length,0);
    delete process.env.OFFICE_PRIVATE_NUMBERS;
    state.afterProbe=()=>{process.env.OFFICE_SHARED_SMS_ENABLED='false';};
    assert.equal(await post(),403);
  });
}
test('unauthorized URLs, browser requests, duplicate or oversized bodies never query either database',async t=>{
  const {post,used}=exchange(t,'arctos');
  for(const url of [endpoint+'?key=invalid',endpoint+'/',endpoint.replace('mh.','other.')])
    assert.equal(await post({url,unread:true}),403);
  for(const headers of [{'x-forwarded-host':'other.invalid'},{'x-forwarded-proto':'http'},
      {origin:'https://example.invalid'},{authorization:'Bearer fixture'},{cookie:'a=1'},
      {'content-encoding':'gzip'},{'content-type':'text/plain'},{'content-length':'513'}])
    assert.equal(await post({headers,unread:true}),403);
  for(const raw of ['a'.repeat(513),'{"scope":"arctos","scope":"platinum"}','{}',new Uint8Array([255])])
    assert.equal(await post({raw}),403);
  assert.equal(used.length,0);
});
test('disabled, non-production, wrong sender and duplicate credentials fail privately before any data lookup',async t=>{
  const {post,used,env}=exchange(t,'platinum');
  for(const [key,value] of [['VERCEL_TARGET_ENV','preview'],['VERCEL_ENV','preview'],['ARCTOS_SMS_INBOUND_MODE','local'],
      ['PLATINUM_DEDICATED_SMS_SENDER','true'],['OFFICE_SHARED_SMS_ENABLED','1']]){
    process.env[key]=value;
    assert.equal(await post({unread:true}),503);
    if(env[key]===undefined)delete process.env[key];else process.env[key]=env[key];
  }
  process.env.TWILIO_PHONE_NUMBER='carrier:'+env.TWILIO_PHONE_NUMBER;
  assert.equal(await post(),403);
  process.env.TWILIO_PHONE_NUMBER=env.TWILIO_PHONE_NUMBER;
  process.env.OFFICE_ARCTOS_SMS_PERMIT_KEY=env.OFFICE_PLATINUM_SMS_PERMIT_KEY;
  assert.equal(await post(),403);
  for(const name of Object.keys(env))delete process.env[name];
  assert.equal(await post({unread:true}),503);
  assert.equal(used.length,0);
});

import {handleRelay} from '../server/office-sms-relay.js';
for(const scope of ['arctos','platinum']){
  function relay(t,photo=false){
    const f=fixture(t,scope),{input,sign,state}=f;
    process.env.OFFICE_SMS_RELAY_MODE='active';
    const {actorId,clientId,agentId,operationId,to}=input;
    const attachmentId=photo?randomUUID():null;
    const project=scope==='arctos'?'bogusfmvdrlvxscopgaw':'sggzshbdfgkyyvxbebul';
    const mediaUrl=photo?'https://'+project+'.supabase.co/storage/v1/object/sign/'+scope+'-sms-files/'+actorId+'/'+attachmentId+'?token=test':null;
    const body='Fixture only',messageHash=digest(JSON.stringify(['shared-sms-operation-v1',body,attachmentId]));
    const marker=sign('office-sms-marker-v2\n'+JSON.stringify([JSON.stringify(f.line),scope,clientId,agentId,
      actorId,operationId,messageHash,false,to,state.claim,state.revision,state.brand,'1']));
    f.sends=0;f.locks=0;f.checks=0;
    const hooks={
      read:async(path,{body})=>{
        if(path==='/rest/v1/rpc/crm_message_gate')return {paused:f.paused===true,revision:'1'};
        assert.equal(path,'/rest/v1/rpc/reserve_office_delivery');
        assert.equal(body.p_operation,operationId);assert.equal(body.p_scope,scope);
        if(f.stopAfter)state.revision='4';
        return f.locks++===0;
      },
      policy:async req=>{f.checks++;return state;},
      send:async(url,opts)=>{
        f.sends++;
        assert.equal(url,'https://api.twilio.com/2010-04-01/Accounts/'+f.line[1]+'/Messages.json');
        assert.equal(opts.redirect,'error');
        assert.equal(opts.body.get('MediaUrl'),mediaUrl);
        assert.equal(opts.body.get('To'),to);
        assert.equal(opts.body.get('StatusCallback'),'https://mh.mayerig.com/api/'+(scope==='arctos'?'twilio-status':'platinum-twilio-status'));
        if(f.lost)throw Error();
        return Response.json({sid:'SM'+'1'.repeat(32),account_sid:f.line[1],messaging_service_sid:f.line[2],
          from:f.line[0],to,status:'queued'},{status:201});
      }
    };
    f.send=async(extra={},tamper=false,kind='submit')=>{
      const start={kind,scope,actorId,issued:Date.now(),nonce:randomUUID()};
      const raw=JSON.stringify({...start,...(kind==='line'?{}:{clientId,agentId,operationId,to,body,attachmentId,mediaUrl,marker}),...extra});
      const req=new Request('https://mh.mayerig.com/api/office-sms-relay',{method:'POST',body:raw,
        headers:{'content-type':'application/json','x-office-relay':sign('office-relay-request-v1\n'+raw+(tamper?'a':''))}});
      const res=await handleRelay(req,hooks);
      if(res.status===403){assert.equal(await res.text(),'');return null;}
      const r=await res.json();
      assert.equal(r.signature,sign('office-relay-response-v1\n'+raw+'\n'+r.result));
      return JSON.parse(r.result);
    };
    return f;
  }
  test(scope+' verification mode cannot submit',async t=>{
    const f=relay(t);process.env.OFFICE_SMS_RELAY_MODE='verify';
    assert.equal((await f.send({},false,'line')).active,false);
    assert.equal(await f.send(),null);assert.equal(f.sends+f.locks+f.checks,0);
  });
  for(const photo of [false,true])test(scope+' relay only submits once with photo='+photo,async t=>{
    const f=relay(t,photo);assert.equal((await f.send()).status,'queued');
    assert.equal(f.checks,2);assert.equal(await f.send(),null);assert.equal(f.sends,1);
  });
  test(scope+' relay refuses replay after timeout',async t=>{
    const f=relay(t);f.lost=true;
    assert.equal(await f.send(),null);assert.equal(await f.send(),null);assert.equal(f.sends,1);
  });
  test(scope+' stale, altered and mismatched submissions fail',async t=>{
    const f=relay(t,true);
    assert.equal(await f.send({},true),null);
    for(const extra of [{issued:0},{scope:scope==='platinum'?'arctos':'platinum'},{marker:'0'.repeat(64)},
      {body:'changed'},{actorId:randomUUID()},{bulk:true},{to:'+12025550102'},{mediaUrl:'https://invalid.invalid/doc'}]){
      assert.equal(await f.send(extra),null);
    }
    f.paused=true;assert.equal(await f.send(),null);assert.equal(f.locks,0);
    f.paused=false;f.stopAfter=true;assert.equal(await f.send(),null);assert.equal(f.locks,1);assert.equal(f.sends,0);
  });
}
