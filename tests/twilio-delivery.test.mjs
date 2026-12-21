import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { POST as arctos } from '../api/twilio-status.js';
import { POST as platinum } from '../api/platinum-twilio-status.js';

const a='https://mh.mayerig.com/api/twilio-status',p='https://mh.mayerig.com/api/platinum-twilio-status';
const forwards=['https://pf.mayerig.com/api/twilio-status','https://platinum-financial-crm.vercel.app/api/twilio-status'];
const account='AC'+'a'.repeat(32),service='MG'+'b'.repeat(32),sid='SM'+'c'.repeat(32);
const sender='+12025550111',to='+12025550122';
const fields={AccountSid:account,MessagingServiceSid:service,MessageSid:sid,MessageStatus:'delivered',From:sender,To:to};
const token='synthetic-only';

function form(url,values={},options={}) {
  const params=new URLSearchParams(fields);
  for(const [key,value] of Object.entries(values)) {
    if(value===null) params.delete(key);
    else params.set(key,value);
  }
  if(options.duplicate)params.append(options.duplicate,params.get(options.duplicate));
  let input=options.signedUrl||url;
  for(const key of [...new Set(params.keys())].sort())
    for(const value of params.getAll(key).sort())input+=key+value;
  const signature=createHmac('sha1',token).update(input).digest('base64');
  return new Request(url,{method:'POST',body:params,signal:options.signal,headers:{
    'x-twilio-signature':signature,...options.headers
  }});
}

function fixture(t){
  const env={TWILIO_ACCOUNT_SID:account,TWILIO_MESSAGING_SERVICE_SID:service,TWILIO_AUTH_TOKEN:token,
    TWILIO_PHONE_NUMBER:sender,SUPABASE_SECRET_KEY:'synthetic-local',PLATINUM_SMS_BRIDGE_KEY:'f'.repeat(64),
    ARCTOS_SMS_FALLBACK_ENABLED:'false',ARCTOS_SMS_INBOUND_MODE:'disabled'};
  const before=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  t.after(()=>{for(const [key,value] of Object.entries(before)){
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }});
  const row=()=>({twilio_message_sid:sid,status:'queued',direction:'outbound',from_number:sender,to_number:to});
  const s={arctos:row(),platinum:row(),mutations:0,requests:[],fail:false};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const dest=new URL(url);
    const pf=dest.pathname==='/functions/v1/platinum-sms-data';
    const payload=pf?JSON.parse(options.body):{path:dest.pathname+dest.search,body:JSON.parse(options.body),method:options.method};
    const scope=pf?'platinum':'arctos';
    s.requests.push(scope);
    assert.equal(options.method,pf?'POST':'PATCH');
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    assert.equal(options.headers['x-platinum-sms-key'],pf?env.PLATINUM_SMS_BRIDGE_KEY:undefined);
    assert.equal(payload.method,'PATCH');
    if(s.fail)throw Error('synthetic sensitive database detail');
    const target=new URL(payload.path,'https://db.invalid');
    assert.equal(target.pathname,'/rest/v1/client_sms_messages');
    const filters=target.searchParams;
    assert.equal(filters.get('direction'),'eq.outbound');
    assert.equal(filters.get('from_number'),'eq.'+sender);
    assert.ok(filters.has('twilio_message_sid')&&filters.has('status'));
    const record=s[scope];
    const matches=[...filters].every(([field,v])=>v.startsWith('eq.')?
      record[field]===v.slice(3):v.startsWith('in.(')&&v.slice(4,-1).split(',').includes(record[field]));
    if(matches){Object.assign(record,payload.body);s.mutations++;}
    return pf?Response.json(null):new Response(null,{status:204});
  });
  return s;
}

for(const [scope,handler,url,other] of [['arctos',arctos,a,'platinum'],['platinum',platinum,p,'arctos']]){
  test(scope+' accepts a signed report only on its original endpoint and account',async t=>{
    const s=fixture(t);
    for(const req of [form(url,{}, {headers:{'x-twilio-signature':'invalid'}}),
      form(url,{}, {signedUrl:forwards[0]}),form(url+'?other=1'),
      form(url,{}, {headers:{'x-forwarded-host':'alternate.invalid'}}),form(url,{}, {headers:{'x-forwarded-proto':'http'}}),
      form(url,{}, {headers:{'x-platinum-original-url':a},signedUrl:a}),
      form(url,{AccountSid:null}),form(url,{AccountSid:'AC'+'0'.repeat(32)}),
      form(url,{MessagingServiceSid:'MG'+'0'.repeat(32)}),form(url,{From:to})]){
      const response=await handler(req);
      assert.equal(response.status,403);
      assert.match(response.headers.get('cache-control'),/no-store/);
    }
    for(const req of [form(url,{MessageSid:'synthetic'}),form(url,{MessageStatus:'unknown'}),
      form(url,{SmsSid:'MM'+'c'.repeat(32)}),form(url,{SmsMessageSid:'MM'+'c'.repeat(32)}),
      form(url,{SmsStatus:'sent'}),form(url,{To:'+442025550122'}),form(url,{ErrorCode:'invalid'})]){
      assert.equal((await handler(req)).status,400);
    }
    for(const key of Object.keys(fields))assert.equal((await handler(form(url,{},{duplicate:key}))).status,400);
    assert.equal((await handler(form(url,{}, {headers:{'Content-Type':'application/json'}}))).status,415);
    assert.equal((await handler(form(url,{Body:'x'.repeat(65536)}))).status,413);
    assert.equal((await handler(form(url,{}, {headers:{'content-length':'65537'}}))).status,413);
    assert.equal((await handler(form(url,{}, {signal:AbortSignal.abort()}))).status,503);
    assert.equal(s.requests.length,0);
  });

  test(scope+' filters outbound SID and parties and preserves delivered and failed states on replay',async t=>{
    const s=fixture(t),record=s[scope];
    for(const values of [{To:sender},{MessageSid:'MM'+'b'.repeat(32)}]){
      assert.equal((await handler(form(url,values))).status,200);
    }
    record.direction='inbound';await handler(form(url));record.direction='outbound';
    record.from_number=to;await handler(form(url));record.from_number=sender;
    assert.equal(s.mutations,0);
    for(const status of ['delivered','sent','queued','delivered','failed','undelivered']){
      assert.equal((await handler(form(url,{MessageStatus:status}))).status,200);
    }
    assert.equal(record.status,'delivered');assert.equal(s.mutations,1);
    record.status='sent';
    for(const status of ['undelivered','undelivered','queued','delivered']){
      assert.equal((await handler(form(url,{MessageStatus:status,ErrorCode:'30003',ErrorMessage:'sensitive raw content'}))).status,200);
    }
    assert.equal(record.status,'undelivered');assert.equal(s.mutations,2);
    assert.equal(record.error_code,'30003');assert.doesNotMatch(record.error_message,/sensitive/);
    assert.equal(s[other].status,'queued');assert.deepEqual([...new Set(s.requests)],[scope]);
  });

  test(scope+' accepts legacy SMS aliases and MMS while new inbound processing is disabled',async t=>{
    const s=fixture(t);const mediaSid='MM'+'1'.repeat(32);
    s[scope].twilio_message_sid=mediaSid;
    const req=form(url,{MessageSid:null,MessageStatus:null,SmsSid:mediaSid,SmsStatus:'delivered',
      To:null,From:null,MessagingServiceSid:null});
    assert.equal((await handler(req)).status,200);
    assert.equal(s.mutations,1);assert.equal(s[scope].status,'delivered');
  });

  test(scope+' reports a private retryable outage without switching books',async t=>{
    const s=fixture(t);s.fail=true;
    const response=await handler(form(url));
    assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/synthetic|sensitive/);
    assert.deepEqual(s.requests,[scope]);assert.equal(s.mutations,0);
    s.fail=false;assert.equal((await handler(form(url))).status,200);assert.equal(s.mutations,1);
  });
}

test('both original Platinum forwarding addresses retain their own signatures',async t=>{
  const s=fixture(t);
  for(const forwarded of forwards){
    const headers={'x-platinum-original-url':forwarded};
    assert.equal((await platinum(form(p,{}, {headers}))).status,403);
    assert.equal((await arctos(form(a,{}, {headers,signedUrl:forwarded}))).status,403);
    assert.equal((await platinum(form(p,{}, {headers,signedUrl:forwarded}))).status,200);
  }
  assert.deepEqual(s.requests,['platinum','platinum']);assert.equal(s.mutations,1);
});
