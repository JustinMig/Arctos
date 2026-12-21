import {webcrypto} from 'node:crypto';
import {IDBFactory} from 'fake-indexeddb';
import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {JSDOM} from 'jsdom';
import {resolve} from 'node:path';

const bundle=await build({
  stdin:{contents:"import {createWorkspace} from './workspace.js';window.workspace=createWorkspace(document.querySelector('#app'),window.repo);",resolveDir:resolve(import.meta.dirname,'..')},
  write:false,format:'iife',bundle:true,logLevel:'silent',
  plugins:[{name:'fixture-db',setup(b){
    b.onResolve({filter:/supabase-(client|repository)\.js(?:\?|$)/},()=>({path:'db',namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const supabase=window.db, mhRepository=window.repo, initialAuthUrl="";'}));
    b.onResolve({filter:/^\.\.?\//},args=>args.resolveDir.includes('node_modules') ? undefined :
      {path:resolve(args.resolveDir,args.path.split('?')[0])});
  }}]
});
async function load(t,route='medicare-clients'){
  const {window:w}=new JSDOM('<main id="app"></main>',{url:'https://fixture.invalid/#/'+route,
    runScripts:'outside-only',pretendToBeVisual:true});
  t.after(()=>{w.workspace?.destroy();w.close();});
  const errors=[],queries=[];
  w.addEventListener('error',event=>errors.push(event.message));
  w.fetch=async()=>{errors.push('Unexpected transport');throw Error();};
  w.scrollTo=()=>{};
  w.CSS={escape:v=>String(v)};
  w.structuredClone=structuredClone;
  w.indexedDB=new IDBFactory();
  Object.defineProperty(w,'crypto',{value:webcrypto});
  Object.assign(w,{TextEncoder,TextDecoder});
  w.repo={connected:false,agents:[],user:{id:'synthetic-owner'},profile:{role:'owner'}};
  w.db={auth:{getUser:async()=>({data:{user:w.repo.user},error:null})},from(table){
    const calls=[];
    const q={};
    for(const method of ['select','neq','is','order','range'])q[method]=(...args)=>{
      calls.push([method,...args]);
      if(method==='range'){queries.push({table,calls});return Promise.resolve({data:[]});}
      return q;
    };
    return q;
  }};
  w.eval(bundle.outputFiles[0].text);
  const settle=async()=>{for(let i=0;i<5;i++)await new Promise(done=>setImmediate(done));};
  await settle();
  const doc=w.document;
  const click=async node=>{
    const changed=new Promise(resolve=>w.addEventListener('hashchange',resolve,{once:true}));
    node.click();
    await changed;
    await settle();
  };
  return {w,doc,click,errors,queries,settle};
}

for(const [entry,kind] of [['new-intake','new_intake'],['annual-review','annual_review'],['saved-reviews',null]]){
  test('Medicare Workspace opens the actual '+entry+' workflow', {timeout:5000}, async t=>{
    const {w,doc,click,errors,queries}=await load(t);
    const links=[...doc.querySelectorAll('.medicare-athena-entry-grid a')];
    assert.deepEqual(links.map(a=>a.hash),['#/medicare-new-intake','#/medicare-annual-review','#/medicare-saved-reviews','#/medicare-stage-two-intake']);
    await click(links.find(a=>a.hash==='#/medicare-'+entry));
    assert.equal(w.location.hash,'#/athena-medicare');
    assert.ok(doc.querySelector('.nav-primary.active[href="#/medicare-clients"]'));
    assert.equal(doc.querySelector('[data-at-compare],a[href="#/ma-plans"]'),null);
    const host=doc.querySelector('#athena-medicare-host');
    if(kind){
      assert.equal(host.querySelector('[name="review_kind"]').value,kind);
      assert.equal(host.querySelectorAll('details[data-at-step]').length,9);
      assert.ok(host.querySelector('[data-at-save]'));
      assert.equal(host.querySelector('[data-at-saved-list]'),null);
    }else{
      assert.equal(host.querySelector('[name="review_kind"]'),null);
      assert.match(host.querySelector('[data-at-saved-list]').textContent,/No matching unfinished Medicare reviews/);
      assert.ok(queries.some(({table,calls})=>table==='athena_medicare_reviews'&&
        calls.some(([op,k,v])=>op==='neq'&&k==='workflow_status'&&v==='completed')&&
        calls.some(([op,k,v])=>op==='is'&&k==='office_stage_two_at'&&v===null)));
    }
    assert.deepEqual(errors,[]);
  });
}

test('the Home disclosure opens and closes the full calendar',{timeout:5000},async t=>{
  const {doc,errors,settle}=await load(t,'dashboard');
  const details=doc.querySelector('details[data-daily-calendar]');
  const summary=details.querySelector('summary');
  assert.match(summary.textContent,/Monthly Calendar/);
  assert.equal(details.open,false);
  assert.equal(details.querySelector('[data-day]'),null);
  const toggle=async()=>{
    const changed=new Promise(resolve=>details.addEventListener('toggle',resolve,{once:true}));
    summary.click();await changed;await settle();
  };
  await toggle();
  assert.equal(details.open,true);
  assert.ok(details.querySelectorAll('[data-day]').length>=28);
  await toggle();
  assert.equal(details.open,false);
  assert.equal(details.querySelector('[data-day]'),null);
  assert.deepEqual(errors,[]);
});
