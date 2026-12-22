import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {JSDOM} from 'jsdom';
import {mountMessageControl} from '../owner-message-control.js';
import {checkSendGate} from '../server/emergency-gate.js';
import {sendClientSms} from '../server/communications.js';
import {createAttachmentStore} from '../server/attachment-store.js';

const on={paused:false,revision:'1'},off={paused:true,revision:'2'};
test('only a current active owner sees the control and confirms each operation',async t=>{
 const dom=new JSDOM('<div id="actions"></div>');
 globalThis.window=dom.window;globalThis.document=dom.window.document;
 t.after(()=>{dom.window.close();delete globalThis.window;delete globalThis.document;});
 const id=randomUUID(),repo={user:{id},profile:{id,active:true,role:'admin'}};
 const host=document.querySelector('#actions'),log=[];
 const db={async rpc(name,{p_action,p_revision}){
   assert.equal(name,'crm_emergency_control');log.push([p_action,p_revision]);
   return {data:p_action==='pause'?off:on};
 }};
 await mountMessageControl(host,repo,db);
 assert.deepEqual(log,[]);
 repo.profile.role='owner';
 await mountMessageControl(host,repo,{rpc:async()=>({error:{code:'42501'}})});
 assert.equal(host.childElementCount,0);
 await mountMessageControl(host,repo,db);
 const button=host.querySelector('button');
 assert.match(button.textContent,/Pause/);
 window.confirm=()=>false;await button.onclick();assert.equal(log.length,1);
 window.confirm=()=>true;await button.onclick();assert.match(button.textContent,/Resume/);
 await button.onclick();repo.user.id=randomUUID();await button.onclick();
 assert.deepEqual(log,[['read',null],['pause','1'],['resume','2']]);
});
test('unreadable, stale, stopped and ambiguous controls deny authorization',async()=>{
 for(const invalid of [null,{},false,{paused:false,revision:1},{paused:'false',revision:'1'},off,{paused:false,revision:'3'}])
   await assert.rejects(checkSendGate(async()=>invalid,'1'),{status:503});
 await assert.rejects(checkSendGate(async()=>{throw Error('private reason');}),{status:503});
 assert.equal(await checkSendGate(async()=>on,'1'),'1');
});
test('pause and pause-resume race prevent an actual Arctos submission',async t=>{
 Object.assign(process.env,{SUPABASE_SECRET_KEY:'fixture',TWILIO_ACCOUNT_SID:'ACfixture',
 TWILIO_AUTH_TOKEN:'fixture',TWILIO_MESSAGING_SERVICE_SID:'MGfixture',TWILIO_PHONE_NUMBER:'+12025550101'});
 let states=[],external=0,reserved=0,marked=0;
 t.mock.method(globalThis,'fetch',async(url,init)=>{
   if(url.includes('api.twilio.com')){external++;throw Error('Forbidden');}
   if(url.endsWith('bulk_sms_opted_out_clients'))return Response.json([]);
   if(url.endsWith('crm_message_gate'))return Response.json(states.shift());
   if(init.method==='POST'){reserved++;return Response.json([{id:randomUUID()}]);}
   if(init.method==='PATCH'){marked++;return new Response(null,{status:204});}
   throw Error('unexpected path');
 });
 for(const sequence of [[off],[on,off],[on,{paused:false,revision:'3'}]]){
   states=sequence;
   await assert.rejects(sendClientSms({id:randomUUID(),phone:'2025550102'},randomUUID(),'fixture'),{status:503});
   assert.equal(states.length,0);
 }
 assert.equal(reserved,2);assert.equal(marked,2);assert.equal(external,0);
});
for(const scope of ['arctos','platinum'])test(scope+' separate private file store checks actor, link, bytes and revocation',async()=>{
 process.env.SUPABASE_SECRET_KEY='test';process.env.CRM_ATTACHMENT_SIGNING_KEY='a'.repeat(40);
 const user=randomUUID(),origin='https://mh.mayerig.com';
 let file,row,revoke=false;
 const query={async insert(data){row=data;return {};},select(){return this;},eq(){return this;},is(){return this;},gt(){return this;},
   async maybeSingle(){return {data:{...row}};}};
 const bucket={async upload(path,bytes,options){assert.equal(options.upsert,false);file=new Blob([bytes],{type:options.contentType});return {};},
   async download(path){assert.equal(path,row.object_path);if(revoke)row.revoked_at='revoked';return {data:file};}};
 const store=createAttachmentStore({scope,origin,supabaseUrl:'https://project.test'},()=>({from(){return query;},
   storage:{from(name){assert.equal(name,scope+'-sms-files');return bucket;}}}));
 const upload=(name,body,book=scope)=>store.upload(new Request(origin,{method:'POST',body,headers:{
   'X-File-Name':name,'Content-Type':'application/octet-stream','X-CRM-Scope':book}}),user);
 await assert.rejects(upload('foo.pdf','%PDF-1.5','other'),{status:403});
 await assert.rejects(upload('foo.pdf','hello'),{status:400});
 await assert.rejects(upload('foo.txt','x'.repeat(4194305)),{status:413});
 for(const [name,bytes,photo] of [['form.pdf','%PDF-1.5',false],['picture.gif','GIF89a',true]]){
   const {id}=await upload(name,bytes);
   await assert.rejects(store.resolve(id,randomUUID()),{status:404});
   const {attachment,mediaUrl}=await store.resolve(id,user);
   assert.equal(mediaUrl,photo?attachment.url:'');
   const download=url=>store.download(new Request(url));
   assert.equal(await (await download(attachment.url)).text(),bytes);
   for(const [key,value] of [['scope','foreign'],['expires','1000000000'],['signature','0'.repeat(64)]]){
     const url=new URL(attachment.url);url.searchParams.set(key,value);
     await assert.rejects(download(url),{status:404});
   }
   await assert.rejects(download(attachment.url+'&expires=1'),{status:404});
   await assert.rejects(download(attachment.url.replace('mh.mayerig.com','example.invalid')),{status:404});
   revoke=true;await assert.rejects(download(attachment.url),{status:404});revoke=false;
 }
});
