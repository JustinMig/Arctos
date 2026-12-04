import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {bindTurning65} from '../turning-65.js';
import {clientSearchMarkup} from '../client-search.js';

test('Turning 65 opens records and dismisses only eligible list entries', async () => {
  const dom = new JSDOM(clientSearchMarkup({}));
  const doc = dom.window.document;
  globalThis.window = dom.window;
  globalThis.Event = dom.window.Event;
  try {
    const search = doc.querySelector('#client-active-search');
    search.insertAdjacentHTML('afterbegin','<button data-open-turning></button>');
    let rows = [false,true].map((can_remove,i)=>({id:String(i),first_name:'Client',last_name:String(i),birthday:'2026-10-03',removable_on:'2026-11-03',can_remove}));
    let opened;
    const db = {rpc(name,args) {
      if(name === 'turning_65_clients') return {order(){return this;},range:async()=>({data:rows})};
      assert.equal(name,'dismiss_turning_65_client');
      assert.deepEqual(args,{p_id:'1',p_birthday:'2026-10-03'});
      rows = rows.filter(row=>row.id !== args.p_id);
      return Promise.resolve({});
    }};
    bindTurning65(doc,db,id=>{opened=id;});
    search.querySelector('[data-open-turning]').click();
    await new Promise(setImmediate);
    assert.equal(search.hidden,true);
    doc.querySelector('[data-turning-client]').click();
    assert.equal(opened,'0');
    assert.equal(doc.querySelectorAll('[data-dismiss-turning]').length,1);
    doc.querySelector('[data-dismiss-turning]').click();
    await new Promise(setImmediate);
    assert.equal(doc.querySelectorAll('[data-turning-client]').length,1);
    doc.querySelector('[data-close-turning]').click();
    assert.equal(search.hidden,false);
  } finally {dom.window.close(); delete globalThis.window;}
});
