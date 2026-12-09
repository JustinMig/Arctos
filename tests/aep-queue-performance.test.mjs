import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { medicareReviewYear } from '../medicare-review-cycle.js';

const root=new URL('../',import.meta.url).pathname;
const bundle=await build({
  stdin:{contents:"import {createWorkspace} from './workspace.js'; window.workspace=createWorkspace(document.getElementById('app'),window.repository);",resolveDir:root},
  bundle:true,format:'iife',write:false,logLevel:'silent',
  plugins:[{name:'synthetic-aep-data',setup(b){
    b.onResolve({filter:/supabase-(repository|client)\.js(?:\?|$)/},()=>({path:'db',namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const supabase=window.database;export const mhRepository=window.repository;export const initialAuthUrl="";'}));
    b.onResolve({filter:/^\.\.?\/.*\?/},args=>({path:new URL(args.path.split('?')[0],'file://'+args.resolveDir+'/').pathname}));
  }}]
});
const settle=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));};
const syntheticClient=(id,last_name,county,products=['medicare'])=>({id,first_name:'Synthetic',last_name,county,products,status:'active',date_of_birth:'1940-01-01',assigned_agent_id:'agent-a'});

async function fixture(t,{route='medicare-clients',clients=[],progress=[],role='owner'}={}){
  const dom=new JSDOM('<main id="app"></main>',{url:'https://synthetic.invalid/#/'+route,runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window,requests=[],year=medicareReviewYear();
  const data={clients,aep_client_cycle_progress:progress.map(row=>({...row,cycle_year:year})),athena_medicare_reviews:[],client_medicare_reviews_current_cycle:[]};
  let fail=false;
  const query=table=>{
    let from=0,to=Infinity;
    const filters=[];
    const q={select(){return q;},order(){return q;},range(a,b){from=a;to=b;return q;},eq(key,value){filters.push([key,value]);return q;},
      then(resolve,reject){
        requests.push({table,from,to,filters:[...filters]});
        const result=fail?{error:new Error('Synthetic connection interruption')}:{data:(data[table]||[]).filter(row=>filters.every(([key,value])=>row[key]===value)).slice(from,to+1)};
        return Promise.resolve(result).then(resolve,reject);
      }};
    return q;
  };
  w.database={from:query,rpc:query,auth:{getUser:async()=>({data:{user:null}})}};
  w.repository={connected:true,user:{id:'agent-a'},profile:{role},agents:[],listEvents:async()=>[]};
  w.CSS={escape:String};w.scrollTo=()=>{};
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;};
  let storageReads=0;
  const getItem=w.Storage.prototype.getItem;
  w.Storage.prototype.getItem=function(key){if(String(key).startsWith('aep-stage-one-sort:'))storageReads++;return getItem.call(this,key);};
  w.eval(bundle.outputFiles[0].text);
  t.after(()=>{w.workspace.destroy();w.close();});
  await settle();
  return {w,doc:w.document,requests,data,storageReads:()=>storageReads,setFail:value=>{fail=value;},
    refresh:async()=>{w.dispatchEvent(new w.Event('mig:client-review-changed'));await settle();}};
}

test('Medicare dashboard shares each paginated read between its client and non-client queues',async t=>{
  const clients=Array.from({length:520},(_,i)=>syntheticClient('c'+i,String(i).padStart(4,'0'),'Alcorn',i%2?[]:['medicare']));
  const f=await fixture(t,{clients});
  assert.equal(f.doc.querySelector('[data-aep-review-client-count]').textContent,'260');
  assert.equal(f.doc.querySelector('[data-aep-review-non-client-count]').textContent,'260');
  assert.equal(f.requests.filter(r=>r.table==='clients').length,3,'One three-page client read feeds both queues');
  for(const table of ['aep_client_cycle_progress','client_medicare_reviews_current_cycle','athena_medicare_reviews'])assert.equal(f.requests.filter(r=>r.table===table).length,1,table);
  assert.equal(f.requests.length,6);
  f.data.clients[0].products=[];
  await f.refresh();
  assert.equal(f.doc.querySelector('[data-aep-review-client-count]').textContent,'259');
  assert.equal(f.doc.querySelector('[data-aep-review-non-client-count]').textContent,'261');
  assert.equal(f.requests.length,12,'A new refresh still reads live data instead of retaining a stale snapshot');
});

test('shared dashboard reads preserve assigned-agent scope and surface failures in both queues',async t=>{
  const f=await fixture(t,{role:'agent',clients:[syntheticClient('mine','Mine','Alcorn'),{...syntheticClient('other','Other','Tippah',[]),assigned_agent_id:'agent-b'}]});
  assert.equal(f.doc.querySelector('[data-aep-review-client-count]').textContent,'1');
  assert.equal(f.doc.querySelector('[data-aep-review-non-client-count]').textContent,'0');
  assert.deepEqual(f.requests.find(r=>r.table==='clients').filters,[['assigned_agent_id','agent-a']]);
  f.setFail(true);await f.refresh();
  assert.equal(f.doc.querySelector('[data-aep-review-client-count]').textContent,'—');
  assert.equal(f.doc.querySelector('[data-aep-review-non-client-count]').textContent,'—');
  f.setFail(false);await f.refresh();
  assert.equal(f.doc.querySelector('[data-aep-review-client-count]').textContent,'1');
});

for(const queue of ['clients','non-clients'])test(queue+' sorts both AEP stages locally and retains their row actions and saved order',async t=>{
  const products=queue==='clients'?['medicare']:[];
  const clients=[syntheticClient('a','Abel','Tippah',products),syntheticClient('b','Baker','Alcorn County',products),syntheticClient('z','Zero','',products),syntheticClient('s1','Able','Tippah',products),syntheticClient('s2','Bee','Alcorn',products)];
  const progress=[{client_id:'s1',stage:'signup',athena_review_id:'review-s1'},{client_id:'s2',stage:'signup',athena_review_id:'review-s2'}];
  const f=await fixture(t,{route:'aep-review-'+queue,clients,progress});
  const prefix=queue==='clients'?'data-aep':'data-aep-non-client';
  const intake=f.doc.querySelector('['+prefix+'-intake-list]');
  const signup=f.doc.querySelector('['+prefix+'-signup-list]');
  const ids=host=>Array.from(host.querySelectorAll('[data-aep-row-id]'),row=>row.dataset.aepRowId);
  const before=f.requests.length;
  const buttons=Array.from(intake.querySelectorAll('[data-aep-row-id] button'));
  for(const host of [intake,signup]){
    const select=host.querySelector('[data-aep-stage-one-sort]');
    select.value='county';select.dispatchEvent(new f.w.Event('change'));
  }
  await settle();
  assert.deepEqual(ids(intake),['b','a','z']);
  assert.deepEqual(ids(signup),['s2','s1']);
  assert.equal(f.requests.length,before,'Sorting starts no network requests');
  assert.ok(buttons.every(button=>button.isConnected&&typeof button.onclick==='function'),'Existing client buttons are moved, with actions intact');
  await f.refresh();
  assert.deepEqual(ids(f.doc.querySelector('['+prefix+'-intake-list]')),['b','a','z'],'A fresh render uses the saved county order');
  assert.deepEqual(ids(f.doc.querySelector('['+prefix+'-signup-list]')),['s2','s1']);
  const saved=f.w.localStorage.getItem('aep-stage-one-sort:agent-a:'+(queue==='clients'?'clients':'non_clients'));
  assert.equal(saved,'county');
  assert.ok(f.storageReads()<30,'Sort preference is read per sort, never per comparison');
});
