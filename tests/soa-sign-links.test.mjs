import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {JSDOM} from 'jsdom';

const page = await readFile(new URL('../soa-sign.html', import.meta.url), 'utf8');
const site = 'https://mh.mayerig.com';
const endpoint = 'https://bogusfmvdrlvxscopgaw.supabase.co/functions/v1/soa-sign-v2';
const synthetic = () => randomBytes(32).toString('base64url');
const pending = {status:'pending',request:{appointment_date:'2030-01-03',coverage_year:2030,products:['Example']}};

// No resource loading, user session, real signature or provider transport.
async function open(t, path, respond) {
  const dom = new JSDOM(page,{url:site+path,runScripts:'outside-only'});
  const w = dom.window, doc = w.document, calls = [];
  t.after(() => w.close());
  w.fetch = async (url, options) => {
    calls.push({url,options,address:w.location.href});
    return respond(options);
  };
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {get:() => () => ({width:1})});
  w.HTMLCanvasElement.prototype.setPointerCapture = () => {};
  w.HTMLCanvasElement.prototype.toBlob = cb => cb(new w.Blob(['synthetic canvas']));
  w.eval(doc.querySelector('script').textContent);
  await new Promise(resolve => setImmediate(resolve));
  const submit = async () => {
    const canvas = doc.querySelector('#sig');
    const point = {preventDefault(){},pointerId:1,clientX:2,clientY:2};
    canvas.onpointerdown(point);
    canvas.onpointermove({...point,clientX:5});
    canvas.onpointerup(point);
    doc.querySelector('#agree').checked = true;
    const button = doc.querySelector('#submit');
    await button.onclick({currentTarget:button});
  };
  return {w,doc,calls,submit};
}

for (const path of ['/soa-sign.html','/soa-sign']) {
  for (const separator of ['?','#']) {
    test(path+' accepts '+(separator==='?'?'legacy query':'fragment')+' links and clears them before both requests', async t => {
      const value = synthetic();
      const {doc,calls,submit} = await open(t,path+separator+'token='+encodeURIComponent(value),
        options => Response.json(options.method==='POST'?{ok:true,status:'signed'}:pending));
      assert.equal(doc.querySelector('meta[name=referrer]').content,'no-referrer');
      assert.equal(calls.length,1);
      assert.equal(calls[0].options.method || 'GET','GET');
      assert.ok(doc.querySelector('#agree'));
      await submit();
      assert.match(doc.querySelector('#app').textContent,/Thank you/);
      assert.equal(calls.length,2);
      assert.equal(calls[1].options.method,'POST');
      assert.deepEqual(JSON.parse(calls[1].options.body),{signature_png_base64:btoa('synthetic canvas')});
      for (const {url,options,address} of calls) {
        assert.equal(address,site+path);
        assert.equal(url,endpoint);
        assert.ok(options.headers['X-SOA-Token']===value);
        assert.equal(options.referrerPolicy,'no-referrer');
        assert.equal(options.credentials,'omit');
        assert.equal(options.cache,'no-store');
        assert.equal(options.redirect,'error');
      }
    });
  }
}

test('missing, invalid or ambiguous links never contact a signer', async t => {
  const v=synthetic();
  for(const suffix of ['', '?token=%00', '#token=short', '?token='+v+'#token='+v,
    '?token='+v+'&token='+v, '#token='+v+'&token='+v]) {
    const {w,doc,calls}=await open(t,'/soa-sign'+suffix);
    assert.equal(calls.length,0);
    assert.equal(w.location.href,site+'/soa-sign');
    assert.match(doc.querySelector('#app').textContent,/invalid/);
  }
});

test('a prior signature or expired link never opens a second signing form', async t => {
  for(const status of [200,404,410]) {
    const {doc,calls}=await open(t,'/soa-sign?token='+synthetic(),
      () => Response.json(status===200?{status:'signed'}:{error:'private error'},{status}));
    assert.equal(calls.length,1);
    assert.equal(doc.querySelector('#submit'),null);
    assert.match(doc.querySelector('#app').textContent,status===200?/already signed/:/invalid or expired/);
    assert.doesNotMatch(doc.querySelector('#app').textContent,/private error/);
  }
});

test('a transport failure does not echo the link or attempt another agency', async t => {
  const v=synthetic();
  const {doc,calls}=await open(t,'/soa-sign#token='+v,()=>{throw Error(v)});
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,endpoint);
  assert.ok(!doc.querySelector('#app').textContent.includes(v));
  assert.match(doc.querySelector('#app').textContent,/Unable to load/);
});

test('an unconfirmed submission never shows success', async t => {
  for(const result of [{},pending,{ok:false,status:'signed'},{status:'signed',error:'not saved'}]) {
    const {doc,calls,submit}=await open(t,'/soa-sign.html?token='+synthetic(),
      options=>Response.json(options.method==='POST'?result:pending));
    await submit();
    assert.equal(calls.length,2);
    assert.doesNotMatch(doc.querySelector('#app').textContent,/Thank you/);
    assert.match(doc.querySelector('#status').textContent,/Unable to save/);
  }
});
