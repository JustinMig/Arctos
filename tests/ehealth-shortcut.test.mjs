import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { ehealthShortcutMarkup, bindEhealthShortcut } from '../ehealth-shortcut.js';

function fixture(data,error=null) {
  const dom=new JSDOM(ehealthShortcutMarkup());
  const calls=[];
  const query={};
  for(const method of ['from','select','eq','ilike','order','limit']) query[method]=(...args)=>{calls.push([method,...args]);return query;};
  query.maybeSingle=async()=>({data,error});
  return {dom,root:dom.window.document,calls,query};
}
test('eHealth uses the current saved website, only reads the URL, and opens externally',async()=>{
  const f=fixture({site_url:'https://www.ehealthinsurance.com/'});
  try{
    await bindEhealthShortcut(f.root,f.query,'current-agent');
    const link=f.root.querySelector('[data-ehealth-link]');
    assert.equal(link.href,'https://www.ehealthinsurance.com/');
    assert.equal(link.target,'_blank');
    assert.match(link.rel,/noopener/);
    assert.match(link.rel,/noreferrer/);
    assert.equal(link.hasAttribute('aria-disabled'),false);
    assert.deepEqual(f.calls.slice(0,4),[['from','carrier_credentials'],['select','site_url'],['eq','owner_id','current-agent'],['ilike','carrier_name','ehealth']]);
  }finally{f.dom.window.close();}
});
test('eHealth stays disabled for missing or unsafe websites and read failures',async()=>{
  for(const [data,error] of [[null,null],[{site_url:'javascript:alert(1)'},null],[{site_url:'https://a:b@example.com/'},null],[null,new Error('offline')]]){
    const f=fixture(data,error);
    try{
      await bindEhealthShortcut(f.root,f.query,'current-agent');
      const link=f.root.querySelector('[data-ehealth-link]');
      assert.equal(link.hasAttribute('href'),false);
      assert.equal(link.getAttribute('aria-disabled'),'true');
    }finally{f.dom.window.close();}
  }
});
