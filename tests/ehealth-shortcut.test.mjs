import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { ehealthShortcutMarkup, bindEhealthShortcut } from '../ehealth-shortcut.js';

function fixture(records={},errors={}) {
  const dom=new JSDOM(ehealthShortcutMarkup());
  const calls=[];
  const client={from(table){
    const chain={}; let key;
    const call=[['from',table]]; calls.push(call);
    for(const method of ['select','eq','ilike','order','limit']) chain[method]=(...args)=>{call.push([method,...args]);if(method==='ilike')key=args[1];return chain;};
    chain.maybeSingle=async()=>({data:records[key]??null,error:errors[key]??null});
    return chain;
  }};
  return {dom,root:dom.window.document,calls,client};
}
test('Both saved carrier URLs open externally and only website data is requested',async()=>{
  const urls={ehealth:'https://www.ehealthinsurance.com/',sunfire:'https://www.sunfirematrix.com/app/agent/int/#/dashboard'};
  const f=fixture(Object.fromEntries(Object.entries(urls).map(([key,site_url])=>[key,{site_url}])));
  try{
    await bindEhealthShortcut(f.root,f.client,'current-agent');
    for(const [key,url] of Object.entries(urls)){
      const link=f.root.querySelector('[data-'+key+'-link]');
      assert.equal(link.href,url);
      assert.equal(link.target,'_blank');
      assert.match(link.rel,/noopener/);
      assert.match(link.rel,/noreferrer/);
      assert.equal(link.hasAttribute('aria-disabled'),false);
      assert.ok(f.calls.some(call=>JSON.stringify(call.slice(0,4))===JSON.stringify([['from','carrier_credentials'],['select','site_url'],['eq','owner_id','current-agent'],['ilike','carrier_name',key]])));
    }
    assert.equal(f.calls.length,2);
  }finally{f.dom.window.close();}
});
test('Missing or unsafe carrier sites cannot affect the other links or public Medicare.gov',async()=>{
  for(const [data,error] of [[null,null],[{site_url:'javascript:alert(1)'},null],[{site_url:'https://a:b@example.com/'},null],[null,new Error('offline')]]){
    const f=fixture({ehealth:data,sunfire:{site_url:'https://www.sunfirematrix.com/'}},{ehealth:error});
    try{
      await bindEhealthShortcut(f.root,f.client,'current-agent');
      const link=f.root.querySelector('[data-ehealth-link]');
      assert.equal(link.hasAttribute('href'),false);
      assert.equal(link.getAttribute('aria-disabled'),'true');
      assert.equal(f.root.querySelector('[data-sunfire-link]').href,'https://www.sunfirematrix.com/');
      const medicare=f.root.querySelector('a[href="https://www.medicare.gov/"]');
      assert.equal(medicare.target,'_blank');
      assert.match(medicare.rel,/noopener/);
    }finally{f.dom.window.close();}
  }
});
