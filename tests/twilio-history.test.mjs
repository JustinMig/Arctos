import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { providerPage, storeHistory } from '../server/twilio-history.js';
import * as arctos from '../server/communications.js';
import * as platinum from '../server/platinum-sms.js';

// The extra local run uses the trusted sibling checkout's matching v5 Edge
// implementation. In both runs every transport is intercepted in-process.
const edge=process.env.TEST_PLATINUM_V5==='1'
  ? (await import('../../Platinum-Financial-CRM/supabase/functions/platinum-sms-data/index.js')).handler : null;
const account='AC'+'a'.repeat(32),service='MG'+'b'.repeat(32),sid='SM'+'c'.repeat(32);
const sender='+12025550101',to='+12025550102',inbound='MM'+'d'.repeat(32);
const config={accountSid:account,messagingServiceSid:service,officeNumber:sender};
const page={sid,account_sid:account,messaging_service_sid:service,from:sender,to,status:'delivered',
  direction:'outbound-api',body:'Synthetic outgoing',date_sent:'2026-12-20T00:00:00Z'};
const reply={...page,sid:inbound,from:to,to:sender,direction:'inbound',status:'received',body:'Synthetic incoming'};

function matches(row,query){
  for(const [field,value] of query){
    if(['select','limit','order','offset','and'].includes(field))continue;
    if(field==='or'){
      const ids=value.match(/^\(twilio_message_sid\.in\.\(([^)]+)\),and\(twilio_message_sid\.is\.null,status\.eq\.sending,occurred_at\.gte\./);
      assert.ok(ids && ids[1].split(',').length<=75);
      if(!ids[1].split(',').includes(row.twilio_message_sid)&&!(row.twilio_message_sid===null&&row.status==='sending'))return false;
    }else if(value==='is.null'){if(row[field]!=null)return false;}
    else if(value.startsWith('eq.')){if(row[field]!==value.slice(3))return false;}
    else if(value.startsWith('in.(')){if(!value.slice(4,-1).split(',').includes(row[field]))return false;}
    else if(value.startsWith('lt.')){if(!(row[field]<value.slice(3)))return false;}
    else assert.fail('unexpected predicate');
  }
  return true;
}

function fixture(t,scope){
  const pf=scope==='platinum';
  const env={TWILIO_ACCOUNT_SID:account,TWILIO_MESSAGING_SERVICE_SID:service,TWILIO_AUTH_TOKEN:'local-test',
    TWILIO_PHONE_NUMBER:sender,SUPABASE_SECRET_KEY:'synthetic-local',PLATINUM_SMS_BRIDGE_KEY:'f'.repeat(64)};
  const old=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  const oldDeno=globalThis.Deno;
  globalThis.Deno={env:{get:name=>({SUPABASE_URL:'https://edge.invalid',SUPABASE_SERVICE_ROLE_KEY:'synthetic'})[name]}};
  const user={id:pf?platinum.ISAIAH_AGENT_ID:randomUUID(),profile:{active:true,role:'owner'}};
  const client={id:randomUUID(),assigned_agent_id:user.id,phone:to,status:'active'};
  const saved={id:randomUUID(),client_id:client.id,user_id:randomUUID(),twilio_message_sid:sid,status:'queued',
    direction:'outbound',body:'Original saved outgoing',text_attachment:{id:randomUUID()},from_number:sender,to_number:to};
  const s={clients:[client],rows:[saved],saved,client,user,provider:[page,reply],lists:0,writes:[],inserts:0,errors:[]};
  const api=pf?platinum:arctos;
  s.refresh=()=>api.syncRecentMessages(user.id,user);
  s.thread=()=>api.syncClientMessages(client,user.id);
  t.after(()=>{
    if(oldDeno)globalThis.Deno=oldDeno;else delete globalThis.Deno;
    for(const [key,value] of Object.entries(old)){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    assert.deepEqual(s.errors,[]);
  });
  function database(path,method,body,prefer){
    const {pathname,searchParams:query}=new URL(path,'https://mock.invalid');
    if(pathname==='/rest/v1/clients'){
      assert.equal(method,'GET');
      if(query.has('id'))return Response.json(s.clients.filter(c=>matches(c,query)));
      return Response.json(s.clients);
    }
    assert.equal(pathname,'/rest/v1/client_sms_messages');
    if(method==='POST'){
      assert.equal(prefer,'resolution=ignore-duplicates,return=minimal');
      assert.equal(query.get('on_conflict'),'twilio_message_sid');
      for(const row of body){
        if(!s.rows.some(existing=>existing.twilio_message_sid===row.twilio_message_sid)){
          s.rows.push({...row,id:randomUUID()});s.inserts++;
        }
      }
      return new Response(null,{status:204});
    }
    if(method==='GET'){
      if(query.has('or')&&s.unavailable)return new Response(null,{status:503});
      return Response.json(s.rows.filter(row=>matches(row,query)));
    }
    assert.equal(method,'PATCH');
    if(body.status){
      for(const name of ['id','client_id','twilio_message_sid','direction','from_number','to_number','status','hidden_at'])
        assert.ok(query.has(name),name);
      assert.deepEqual(Object.keys(body).sort(),['error_code','error_message','last_synced_at','status','updated_at']);
      s.beforeWrite?.(s.saved);
    }
    for(const record of s.rows.filter(row=>matches(row,query))){
      if(body.status)s.writes.push(body.status);
      Object.assign(record,body);
    }
    return new Response(null,{status:204});
  }
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    try{
      const {hostname,pathname,search}=new URL(url);
      if(hostname==='api.twilio.com'){
        assert.equal(opts.method,'GET');assert.ok(pathname.endsWith('/Messages.json'));s.lists++;
        return Response.json({messages:s.provider});
      }
      if(pf&&pathname==='/functions/v1/platinum-sms-data'){
        assert.equal(opts.method,'POST');
        if(edge)return edge(new Request(url,opts));
        const payload=JSON.parse(opts.body);
        return database(payload.path,payload.method,payload.body,payload.prefer);
      }
      if(pf)assert.equal(hostname,'edge.invalid');
      if(pathname==='/rest/v1/rpc/verify_platinum_sms_gateway')return Response.json(true);
      return database(pathname+search,opts.method,opts.body&&JSON.parse(opts.body),opts.headers.Prefer);
    }catch(e){s.errors.push(e.name);throw e;}
  });
  return s;
}

for(const scope of ['arctos','platinum']){
  test(scope+' repairs a missed receipt from a refresh and still imports legitimate incoming messages once',async t=>{
    const s=fixture(t,scope),before=structuredClone(s.saved);
    await s.refresh();
    assert.equal(s.lists,1);assert.deepEqual(s.writes,['delivered']);assert.equal(s.inserts,1);
    assert.equal(s.rows[1].twilio_message_sid,inbound);assert.equal(s.rows[1].body,reply.body);
    for(const field of ['id','client_id','user_id','body','text_attachment','direction'])assert.deepEqual(s.saved[field],before[field]);
    s.provider=[{...page,status:'sent'},reply];await s.thread();
    assert.equal(s.lists,3);assert.equal(s.saved.status,'delivered');assert.equal(s.inserts,1);
    assert.deepEqual(s.writes,['delivered']);
  });

  test(scope+' CAS retains a terminal state or identity changed during the update',async t=>{
    const s=fixture(t,scope),baseline={...s.saved};
    s.provider=[page];
    for(const patch of [{status:'undelivered'},{status:'sent'},{hidden_at:'2026-12-20'}, {direction:'inbound'},
      {from_number:to},{to_number:sender},{client_id:randomUUID()},{twilio_message_sid:'SM'+'f'.repeat(32)},{id:randomUUID()}]){
      Object.assign(s.saved,baseline,{hidden_at:null});
      s.beforeWrite=row=>Object.assign(row,patch);
      const result=await s.refresh();assert.equal(result.statusRepairPending,undefined);
      assert.deepEqual(s.writes,[]);assert.equal(s.inserts,0);
    }
  });

  test(scope+' refuses conflicting saved SIDs and never transfers an existing message to a second client',async t=>{
    const s=fixture(t,scope);
    s.saved.client_id=randomUUID();
    const former={...s.saved};s.provider=[page,{...reply,sid:'MM'+'2'.repeat(32)}];
    await s.refresh();
    assert.deepEqual(s.saved,former);assert.equal(s.inserts,1);
    s.provider=[{...reply,sid}];await s.thread();
    assert.deepEqual(s.saved,former);assert.equal(s.inserts,1);
  });

  test(scope+' defers a race with a sending reservation and recovers only after the exact SID is linked',async t=>{
    const s=fixture(t,scope);
    s.saved.status='sending';s.saved.twilio_message_sid=null;
    const first=await s.refresh();assert.equal(first.statusRepairPending,true);
    assert.equal(s.inserts,1);assert.equal(s.rows[1].direction,'inbound');assert.equal(s.writes.length,0);
    s.saved.twilio_message_sid=sid;s.saved.status='queued';
    await s.refresh();assert.equal(s.inserts,1);assert.deepEqual(s.writes,['delivered']);
  });

  test(scope+' unavailable outbound lookup preserves incoming discovery without blindly merging',async t=>{
    const s=fixture(t,scope);s.unavailable=true;
    const result=await s.refresh();
    assert.equal(result.statusRepairPending,true);assert.equal(s.inserts,1);
    assert.equal(s.saved.status,'queued');assert.equal(s.rows[1].direction,'inbound');
  });

  test(scope+' preserves previously unseen outbound history and rejects ambiguous single-client imports',async t=>{
    const s=fixture(t,scope);s.rows=[];
    await s.refresh();assert.equal(s.inserts,2);assert.equal(s.lists,1);
    s.clients.push({...s.client,id:randomUUID()});
    assert.equal((await s.thread()).synced,0);assert.equal(s.lists,1);
  });
}

test('repeated provider pages cannot select a different client, status or body for the same SID',()=>{
  for(const change of [{from:'+12025550103'},{to:'+12025550103'},{body:'other'},{status:'failed'},
    {account_sid:'AC'+'d'.repeat(32)},{messaging_service_sid:'MG'+'d'.repeat(32)},{direction:'inbound'}]){
    assert.deepEqual(providerPage([page,{...page,...change}],config),[]);
    assert.deepEqual(providerPage([{...page,...change},page],config),[]);
  }
  assert.deepEqual(providerPage([page,page],config),[page]);
});

test('a truncated outbound snapshot cannot create new records or advance history',async()=>{
  const row={client_id:randomUUID(),twilio_message_sid:sid,direction:'outbound',from_number:sender,to_number:to};
  const writes=[];
  const result=await storeHistory([row],async(path,opts)=>{
    if(opts.method==='PATCH'&&opts.body.read_at)return;
    if(!opts.method)return Array(1000).fill(row);
    writes.push(path);
  },sender,'2026-01-01T00:00:00Z');
  assert.equal(result.statusRepairPending,true);assert.deepEqual(writes,[]);
});

test('large history pages split into bounded reads and insert-only writes without dropping candidates',async()=>{
  const client=randomUUID();
  const rows=Array.from({length:376},(_,i)=>({client_id:client,twilio_message_sid:'SM'+i.toString(16).padStart(32,'0'),
    direction:'outbound',from_number:sender,to_number:to,status:'sent'}));
  let reads=0,active=0,maximum=0;
  const added=[];
  const result=await storeHistory(rows,async(path,opts)=>{
    if(opts.method==='PATCH'&&opts.body.read_at)return;
    if(opts.method==='POST'){
      assert.equal(opts.prefer,'resolution=ignore-duplicates,return=minimal');
      assert.ok(opts.body.length<=100);added.push(...opts.body);return;
    }
    const query=new URL(path,'https://mock.invalid').searchParams;
    const ids=query.get('or').match(/in\.\(([^)]+)\)/)[1].split(',');
    assert.ok(ids.length<=75);reads++;active++;maximum=Math.max(active,maximum);
    await new Promise(setImmediate);active--;return [];
  },sender,'2026-01-01T00:00:00Z');
  assert.equal(result.synced,rows.length);assert.equal(reads,6);assert.equal(maximum,4);
  assert.deepEqual(added,rows);
});
