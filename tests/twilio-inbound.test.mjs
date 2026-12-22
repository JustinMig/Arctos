import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {sharedThreadTag} from '../server/shared-twilio-router.js';
import {POST} from '../api/twilio-inbound.js';
import {POST as fallbackPOST} from '../api/twilio-fallback.js';

// Synthetic signed forms and simulated dependencies. The real gateway makes
// every routing decision here. No database access or provider action.
const key=randomBytes(32).toString('hex');
const from='+12025550101',to='+12025550102',account_sid='AC'+'a'.repeat(32);
const inbound=extra=>({sid:'MM'+randomBytes(16).toString('hex'),from,to,account_sid,body:'Synthetic private reply',
  occurred_at:new Date(Date.now()-1000).toISOString(),media:[{id:'ME'+'a'.repeat(32),mime:'image/png'}],...extra});

const primaryUrl='https://mh.mayerig.com/api/twilio-inbound';
const fallbackUrl='https://mh.mayerig.com/api/twilio-fallback';
function signedEndpoints(t,{picture=false,book='arctos'}={}) {
  const original={...process.env},token=randomBytes(32).toString('hex'),service='MG'+'c'.repeat(32);
  t.after(()=>{
    for(const name in process.env)if(!(name in original))delete process.env[name];
    Object.assign(process.env,original);
  });
  delete process.env.VERCEL_TARGET_ENV;
  Object.assign(process.env,{ARCTOS_SMS_THREAD_KEY:key,VERCEL_ENV:'production',ARCTOS_SMS_FALLBACK_ENABLED:'true',
    ARCTOS_SMS_INBOUND_MODE:'shared',SUPABASE_SECRET_KEY:'fixture',PLATINUM_SMS_BRIDGE_KEY:'fixture',
    TWILIO_ACCOUNT_SID:account_sid,TWILIO_PHONE_NUMBER:to,TWILIO_MESSAGING_SERVICE_SID:service,TWILIO_AUTH_TOKEN:token});
  const m=inbound(picture?{}:{sid:'SM'+randomBytes(16).toString('hex'),media:[]});
  const provider={...m,date_sent:m.occurred_at,num_media:String(m.media.length),
    messaging_service_sid:service,direction:'inbound'};
  const probe={eligible:book==='platinum',count:book==='platinum'?1:0,
    client_id:book==='platinum'?randomUUID():null,fingerprint:'a'.repeat(32)};
  const state={requests:[],provider,m,plans:[],receipts:[],faults:[],finalized:0};
  t.after(()=>assert.deepEqual(state.faults,[]));
  async function local(path,{body}) {
    if (path==='/rest/v1/rpc/plan_shared_thread_message') {
      state.plans.push(body.p_message);
      assert.equal(body.p_tag,sharedThreadTag(m,key));
      assert.equal(JSON.stringify(body).includes(key),false);
      if(state.completed)return {ok:true,status:'completed'};
      if(state.held)return {ok:true,status:'conflict'};
      if(!body.p_platinum_probe&&!state.heldStop)return {ok:true,status:'planned',requires_probe:true};
      const target=state.heldStop?'unmatched':book;
      if(!state.heldStop)assert.deepEqual(body.p_platinum_probe,probe);
      const plan={version:1,provider_sid:m.sid,target,platinum_probe:state.heldStop?{}:{...probe,...state.changedProbe}};
      state.beforeDelivery?.();
      return {ok:true,status:'planned',authorized:!state.heldStop&&!state.revoked,arctos_current:!state.heldStop,plan};
    }
    assert.equal(path,'/rest/v1/rpc/complete_shared_twilio_message');
    assert.equal(body.p_sid,m.sid);
    assert.equal(body.p_platinum_receipt.provider_sid,m.sid);
    state.finalized++;
    state.completed=true;
    return {ok:true,status:'completed'};
  }
  function partner(path,{body}){
    if(path==='/rest/v1/rpc/platinum_shared_sms_probe_v1'){
      assert.deepEqual(body,{p_phone:from});
      state.onProbe?.();
      return probe;
    }
    assert.equal(path,'/rest/v1/rpc/platinum_shared_sms_receive_v1');
    state.receipts.push(body);
    state.afterReceipt?.();
    return {ok:true,provider_sid:m.sid,route_valid:true,
      status:book==='platinum'?'matched':state.heldStop?'unmatched':'forwarded',...state.badReceipt};
  }
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    try {
    const dest=new URL(input);
    assert.ok(init.signal&&!init.signal.aborted);
    assert.equal(init.cache,'no-store');
    assert.equal(dest.protocol,'https:');
    const media=dest.pathname.endsWith('/Media.json');
    assert.equal(dest.searchParams.size,dest.pathname.endsWith('/arctos_reminder_phone')?3:media?1:0);
    state.requests.push(dest.hostname);
    assert.equal(init.redirect,'error');
    if(dest.hostname==='api.twilio.com'){
      if(media){
        assert.equal(dest.pathname,'/2010-04-01/Accounts/'+account_sid+'/Messages/'+m.sid+'/Media.json');
        assert.equal(dest.search,'?PageSize=11');
        assert.equal(init.headers.Authorization,'Basic '+Buffer.from(account_sid+':'+token).toString('base64'));
        return Response.json({page:0,next_page_uri:null,media_list:m.media.map(x=>({
          account_sid,parent_sid:m.sid,sid:x.id,content_type:x.mime,...state.changeFile
        })),...state.changePage},{status:state.mediaDown?503:200});
      }
      assert.equal(dest.pathname,'/2010-04-01/Accounts/'+account_sid+'/Messages/'+m.sid+'.json');
      assert.equal(init.method||'GET','GET');
      assert.equal(init.headers.Authorization,'Basic '+Buffer.from(account_sid+':'+token).toString('base64'));
      state.onVerify?.();
      return Response.json(provider,{status:state.providerDown?503:200});
    }
    assert.equal(init.headers.Authorization,undefined);
    if(dest.pathname==='/rest/v1/arctos_reminder_phone'){
      assert.equal(init.headers.apikey,'fixture');
      assert.equal(dest.searchParams.get('phone'),'eq.'+from);
      return Response.json([{phone:from}]);
    }
    assert.equal(init.method,'POST');
    const body=JSON.parse(init.body);
    assert.ok(!init.body.includes('ErrorUrl')&&!init.body.includes('ErrorCode')&&!init.body.includes(primaryUrl));
    if(dest.hostname==='sggzshbdfgkyyvxbebul.supabase.co') {
      assert.equal(dest.pathname,'/functions/v1/platinum-sms-data');
      if((state.probeDown && body.body.p_phone)||(state.receiptDown && body.body.p_message))
        return Response.json({error:'private partner details'},{status:503});
      assert.equal(init.headers['x-platinum-sms-key'],'fixture');
      assert.equal(body.method,'POST');
      const receipt=await partner(body.path,body);
      if(state.loseAck && body.body.p_message)return Response.json({},{status:503});
      return Response.json(receipt);
    }
    assert.equal(dest.hostname,'bogusfmvdrlvxscopgaw.supabase.co');
    assert.equal(init.headers.apikey,'fixture');
    return Response.json(await local(dest.pathname,{body}));
    }catch{state.faults.push('unexpected transport');throw Error();}
  });
  state.post=async(fallback,{url=fallback?fallbackUrl:primaryUrl,signAs=url,extra={},omit=[],duplicate,headers={},handler,unread}={})=>{
    const fields=new URLSearchParams({From:from,To:to,AccountSid:account_sid,MessagingServiceSid:service,
      MessageSid:m.sid,SmsMessageSid:m.sid,Body:m.body,NumMedia:String(m.media.length),
      ...(picture?{MediaContentType0:m.media[0].mime,MediaUrl0:'https://api.twilio.com/2010-04-01/Accounts/'+
        account_sid+'/Messages/'+m.sid+'/Media/'+m.media[0].id}:{}),
      ...(fallback?{ErrorUrl:primaryUrl,ErrorCode:'11200'}:{}),...extra});
    for(const name of omit)fields.delete(name);
    if(duplicate)fields.append(duplicate,fields.get(duplicate));
    const payload=signAs+[...new Set(fields.keys())].sort().map(k=>fields.getAll(k).sort().map(v=>k+v).join('')).join('');
    const signature=createHmac('sha1',token).update(payload).digest('base64');
    const request=new Request(url,{method:'POST',body:fields,headers:{'x-twilio-signature':signature,...headers}});
    const result=await (handler||(fallback?fallbackPOST:POST))(request);
    if(unread)assert.equal(request.bodyUsed,false);
    assert.equal(result.headers.get('cache-control'),'private, no-store');
    const text=await result.text();
    if(result.ok)assert.match(text,/<Response\/>$/);
    assert.ok(!text.includes(m.body)&&!text.includes(m.sid));
    assert.ok(!text.includes('private partner details')&&!text.includes(token)&&!text.includes(key));
    return result.status;
  };
  return state;
}
test('both hosted receivers require explicit production approval and the guarded planner before reading a signed form',async t=>{
  const {post,requests}=signedEndpoints(t);
  const noApproval={ARCTOS_SMS_FALLBACK_ENABLED:undefined,VERCEL_ENV:undefined};
  for(const patch of [
    ...[undefined,'','false','1','TRUE'].map(value=>({ARCTOS_SMS_FALLBACK_ENABLED:value})),
    {VERCEL_ENV:undefined},{VERCEL_ENV:'preview'},{VERCEL_ENV:'development'},{VERCEL_TARGET_ENV:'preview'},
    {ARCTOS_SMS_INBOUND_MODE:'local'},{ARCTOS_SMS_INBOUND_MODE:undefined},
    {ARCTOS_SMS_THREAD_KEY:undefined},{ARCTOS_SMS_THREAD_KEY:'z'.repeat(64)},
    {...noApproval,VERCEL:'1'},{...noApproval,VERCEL_ENV:''},{...noApproval,NODE_ENV:'production'},
    {...noApproval,VERCEL_TARGET_ENV:'production'},{...noApproval,VERCEL_PROJECT_ID:'fixture'},
    {...noApproval,VERCEL_URL:'preview.invalid'},{...noApproval,ARCTOS_SMS_FALLBACK_ENABLED:'false'}
  ]) {
    const before={...process.env};
    for(const [name,value] of Object.entries(patch)){
      if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
    for(const fallback of [false,true])assert.equal(await post(fallback,{unread:true}),503);
    for(const name of Object.keys(patch)){
      if(before[name]===undefined)delete process.env[name];else process.env[name]=before[name];
    }
  }
  assert.deepEqual(requests,[]);
});
test('neither hosted receiver can downgrade its planner or change ownership keys during provider verification',async t=>{
  const state=signedEndpoints(t);
  for(const fallback of [false,true]){
    for(const change of [
      ()=>{delete process.env.ARCTOS_SMS_THREAD_KEY;},
      ()=>{process.env.ARCTOS_SMS_THREAD_KEY=randomBytes(32).toString('hex');},
      ()=>{delete process.env.ARCTOS_SMS_FALLBACK_ENABLED;}
    ]){
      Object.assign(process.env,{ARCTOS_SMS_THREAD_KEY:key,ARCTOS_SMS_FALLBACK_ENABLED:'true'});
      state.requests.length=0;
      state.onVerify=change;
      assert.equal(await state.post(fallback),503);
      assert.deepEqual(state.requests,['api.twilio.com']);
    }
  }
});
test('fallback requires exact signed failure metadata and the correct destination',async t=>{
  const {post,requests}=signedEndpoints(t);
  for(const invalid of [{signAs:primaryUrl},{url:primaryUrl},{url:fallbackUrl+'?relay=true'},
    {headers:{'x-forwarded-host':'other.invalid'}},{headers:{'x-twilio-signature':'invalid'}}])
    assert.equal(await post(true,invalid),403);
  assert.equal(await post(false,{signAs:fallbackUrl}),403);
  for(const invalid of [{omit:['ErrorUrl']},{omit:['ErrorCode']},{extra:{ErrorUrl:'https://other.invalid/'}},
    {extra:{ErrorCode:'0'}},{duplicate:'ErrorUrl'},{duplicate:'ErrorCode'},{duplicate:'SmsMessageSid'},
    {extra:{SmsMessageSid:'SM'+'9'.repeat(32)}},{extra:{SmsSid:''}}])assert.equal(await post(true,invalid),400);
  assert.equal(await post(false,{extra:{ErrorUrl:primaryUrl,ErrorCode:'11200'}}),400);
  assert.equal(await post(false,{extra:{MessageSid:''}}),400);
  assert.deepEqual(requests,[]);
});

test('both routes are private and closed without any credentials, including unhosted execution',async t=>{
  const s=signedEndpoints(t);
  for(const name of Object.keys(process.env)){
    if(/^(ARCTOS_SMS_|VERCEL|TWILIO_|PLATINUM_SMS_|SUPABASE_|NODE_ENV)/.test(name))delete process.env[name];
  }
  for(const retry of [false,true])assert.equal(await s.post(retry,{unread:true}),503);
  assert.deepEqual(s.requests,[]);
});
for(const book of ['arctos','platinum'])for(const picture of [false,true]){
  test(book+' '+(picture?'MMS':'SMS')+' requires the guarded planner and a fresh, exclusive recipient on signed fallback',async t=>{
    const s=signedEndpoints(t,{book,picture});
    s.providerDown=true;
    assert.equal(await s.post(false),503);
    assert.equal(s.plans.length,0);
    s.providerDown=false;
    assert.equal(await s.post(true),200);
    assert.equal(await s.post(false),200);
    assert.equal(s.finalized,1);
    assert.equal(s.receipts.length,1);
    assert.equal(s.plans.length,3);
    for(const plan of s.plans){
      assert.equal(plan.sid,s.m.sid);
      assert.equal(plan.body,s.m.body);
      assert.deepEqual(plan.media,s.m.media);
      assert.equal(plan.occurred_at,s.m.occurred_at);
      assert.equal(plan.from,from);
      assert.equal(plan.to,to);
      assert.equal(plan.opt_out_type,null);
    }
    const {p_message:delivered,p_routing:routing}=s.receipts[0];
    assert.equal(routing.mode,book==='platinum'?'deliver':'quarantine');
    assert.equal(delivered.body,book==='platinum'?s.m.body:'');
    assert.deepEqual(delivered.media,book==='platinum'?s.m.media:[]);
  });
}
test('no delivery for a legacy, Office or disputed thread held by the guarded planner',async t=>{
  const s=signedEndpoints(t,{picture:true});
  s.held=true;
  for(const retry of [false,true])assert.equal(await s.post(retry),200);
  assert.equal(s.receipts.length,0);
  assert.equal(s.plans.length,2);
  assert.equal(s.requests.length,6);
  assert.equal(s.finalized,0);
});
for(const retry of [false,true])test('reject changed MMS parent, account, type and incomplete lists on '+(retry?'fallback':'primary'),async t=>{
  const s=signedEndpoints(t,{picture:true});
  for(const change of [{sid:'ME'+'1'.repeat(32)},{account_sid:'AC'+'b'.repeat(32)},
    {parent_sid:'MM'+'e'.repeat(32)},{content_type:'image/jpeg'}]){
    s.changeFile=change;
    assert.equal(await s.post(retry),403);
  }
  s.changeFile={};
  for(const change of [{page:1},{next_page_uri:'https://example.invalid'},{media_list:[]}]){
    s.changePage=change;
    assert.equal(await s.post(retry),503);
  }
  s.mediaDown=true;
  assert.equal(await s.post(retry),503);
  assert.equal(s.plans.length,0);
  assert.equal(s.receipts.length,0);
  assert.ok(s.requests.every(host=>host==='api.twilio.com'));
});
test('a held STOP forwards a redacted veto only, even with conflicting metadata',async t=>{
  const s=signedEndpoints(t,{picture:true});
  s.heldStop=true;
  for(const word of ['STOP','stopall','unsubscribe','cancel','end','quit','ReVoKe','optout']){
    s.completed=false;
    const Body=s.provider.body=' '+word+' ';
    assert.equal(await s.post(true,{extra:{OptOutType:'START',Body}}),200);
    const {p_message:sent,p_routing:routing}=s.receipts.at(-1);
    assert.equal(sent.opt_out_type,'STOP');
    assert.equal(sent.body,'');
    assert.deepEqual(sent.media,[]);
    assert.equal(routing.mode,'quarantine');
    assert.equal(routing.context_valid,false);
    assert.equal(routing.status,'unmatched');
  }
});
test('unrelated text does not imply consent, linked private notes bypass agency readers',async t=>{
  const s=signedEndpoints(t);
  for(const Body of ['note, private fixture','link arctos aabbccddeeff']){
    s.provider.body=Body;
    assert.equal(await s.post(true,{extra:{Body}}),200);
  }
  assert.equal(s.plans.length,0);
  assert.equal(s.receipts.length,0);
  s.provider.body='START';
  assert.equal(await s.post(false,{extra:{Body:'START'}}),200);
  assert.equal(s.plans[0].opt_out_type,null);
});
test('rejects duplicate, out-of-range and foreign media descriptors before lookup',async t=>{
  const s=signedEndpoints(t,{picture:true});
  const url='https://api.twilio.com/2010-04-01/Accounts/'+account_sid+'/Messages/'+s.m.sid+'/Media/'+s.m.media[0].id;
  for(const extra of [{NumMedia:'0'},{NumMedia:'11'},{MediaUrl1:url},{MediaContentType01:'image/png'},
    {MediaUrl0:url+'?preview=1'},{MediaUrl0:url.replace(s.m.sid,'MM'+'1'.repeat(32))},
    {MediaUrl0:url.replace('api.twilio.com','external.invalid')},{MediaUrl0:url.replace(account_sid,'AC'+'9'.repeat(32))},
    {MediaContentType0:'text/plain; charset=utf-8'},{NumMedia:'2',MediaUrl1:url,MediaContentType1:'image/png'}]){
    assert.equal(await s.post(false,{extra}),400);
  }
  for(const duplicate of ['MediaUrl0','MediaContentType0','From','NumMedia','Body','OptOutType']){
    assert.equal(await s.post(true,{duplicate,extra:{OptOutType:'STOP'}}),400);
  }
  assert.deepEqual(s.requests,[]);
});
test('only exact sender, service, account, signature and a bounded form reach provider lookup',async t=>{
  const s=signedEndpoints(t);
  for(const extra of [{From:'abc'+from},{From:'+442025550101'},{From:'+2025550101'},
    {From:to},{To:from},{AccountSid:'AC'+'f'.repeat(32)},{MessagingServiceSid:'MG'+'d'.repeat(32)}])
    assert.equal(await s.post(false,{extra}),403);
  for(const headers of [{'x-forwarded-proto':'http'},{'x-forwarded-host':'different.invalid'},{'x-twilio-signature':'wrong'}])
    assert.equal(await s.post(false,{headers}),403);
  assert.equal(await s.post(true,{extra:{Body:'x'.repeat(65537)}}),413);
  for(const headers of [{'content-encoding':'gzip'},{'content-type':'text/plain'}])
    assert.equal(await s.post(true,{headers}),415);
  assert.equal(await s.post(false,{extra:{Body:'x'.repeat(5001)}}),400);
  assert.equal(await s.post(false,{headers:{'content-length':'1'}}),400);
  assert.deepEqual(s.requests,[]);
});
test('carrier mismatch never reaches either database',async t=>{
  const s=signedEndpoints(t),base={...s.provider};
  for(const change of [{from:to},{to:from},{direction:'outbound-api'},{body:'different'},{num_media:1},
    {num_media:'invalid'},{date_sent:'invalid'},{sid:'SM'+'f'.repeat(32)},{messaging_service_sid:'MG'+'d'.repeat(32)},
    {account_sid:'AC'+'9'.repeat(32)}]){
    Object.assign(s.provider,base,change);
    assert.ok([403,503].includes(await s.post(true)));
  }
  assert.ok(s.requests.every(host=>host==='api.twilio.com'));
});
for(const book of ['arctos','platinum'])test(book+' stale grants and directory conflicts never reach delivery',async t=>{
  const s=signedEndpoints(t,{book,picture:true});
  for(const changedProbe of [{fingerprint:'c'.repeat(32)},{count:2},{client_id:randomUUID()},{unexpected:true}]){
    s.changedProbe=changedProbe;
    assert.equal(await s.post(true),503);
  }
  s.changedProbe={};s.revoked=true;
  assert.equal(await s.post(false),503);
  assert.equal(s.receipts.length,0);
  assert.equal(s.finalized,0);
});
for(const phase of ['onProbe','beforeDelivery','afterReceipt'])test('activation revocation at '+phase+' prevents subsequent writes',async t=>{
  const s=signedEndpoints(t,{book:'platinum',picture:true});
  s[phase]=()=>{delete process.env.ARCTOS_SMS_FALLBACK_ENABLED;};
  assert.equal(await s.post(true),503);
  assert.equal(s.receipts.length,phase==='afterReceipt'?1:0);
  assert.equal(s.finalized,0);
});
test('partner outages and malformed acknowledgments never invoke legacy or complete the plan',async t=>{
  const s=signedEndpoints(t);
  for(const flag of ['probeDown','receiptDown','loseAck']){
    s[flag]=true;
    assert.equal(await s.post(true),503);
    s[flag]=false;
  }
  for(const badReceipt of [{ok:false},{provider_sid:'SM'+'8'.repeat(32)},{status:'matched'},{route_valid:false}]){
    s.badReceipt=badReceipt;
    assert.equal(await s.post(false),503);
  }
  assert.equal(s.finalized,0);
});
