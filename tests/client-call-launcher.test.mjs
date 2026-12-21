import { bindCampaignCalls } from '../campaign-call-placeholder.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { normalizeCallPhone, callAppLink, clientDialogId, prepareClientCall, createClientCallLauncher } from '../client-call-launcher.js';

const owner = '50000000-0000-4000-8000-000000000005';
const clientId = '10000000-0000-4000-8000-000000000001';
const other = '20000000-0000-4000-8000-000000000002';
const phone = '+13125550101';
const groupId = '30000000-0000-4000-8000-000000000003';
const memberId = '40000000-0000-4000-8000-000000000004';
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const state = {
    reads: [], session: { user: { id: owner }, access_token: 'synthetic-session' }, user: { id: owner },
    holds: { data: [] }, group: { id: groupId, assigned_agent_id: owner, status: 'active' },
    member: { id: memberId, campaign_id: groupId, client_id: clientId, contact_status: 'not_contacted' },
    profile: { id: owner, active: true, role: 'agent' },
    saved: { id: clientId, first_name: 'Saved', last_name: '<Client>', phone, assigned_agent_id: owner, status: 'active' }
  };
  const sdk = {
    async fetcher(path, init) {
      state.reads.push('target');
      assert.equal(path, '/api/ringcentral-sync');
      assert.equal(init.method, 'POST');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal);
      assert.deepEqual(structuredClone(init.headers), {Authorization:'Bearer synthetic-session','Content-Type':'application/json'});
      assert.deepEqual(JSON.parse(init.body), {action:'phone_target',client_id:clientId});
      return state.response ?? Response.json({client:{id:clientId,phone,assigned_agent_id:owner,
        status:state.saved.status,...state.target}});
    },
    auth: {
      onAuthStateChange(handler) {
        state.authEvent = handler;
        return {data:{subscription:{unsubscribe(){state.authEvent=null;}}}};
      },
      async getSession() { state.reads.push('session'); return { data: { session: state.session } }; },
      async getUser(token) {
        assert.equal(token, 'synthetic-session'); state.reads.push('verified');
        return { data: { user: state.user } };
      }
    },
    async rpc(name, body) {
      state.reads.push('eligibility');
      assert.equal(name, 'shared_line_eligible_clients');
      assert.deepEqual(structuredClone(body),{p_ids:[clientId]});
      if (state.offline) throw Error('unavailable');
      if (state.revoke) state.session = null;
      return state.grants ?? {data:[{client_id:clientId}]};
    },
    from(table) {
      const ids = { profiles: owner, clients: clientId, campaigns: groupId, campaign_members: memberId };
      assert.ok(Object.hasOwn(ids, table)); state.reads.push(table);
      const filters = {};
      return { select(fields) {
        assert.doesNotMatch(fields, /\*|ssn|medicare|email/);
        return this;
      }, eq(field, value) {
        filters[field] = value; return this;
      }, async limit(size) {
        assert.equal(table, 'campaign_members'); assert.equal(size, 1);
        assert.deepEqual(filters, { client_id: clientId, contact_status: 'do_not_call' });
        return state.holds;
      }, async maybeSingle() {
        assert.deepEqual(filters, { id: ids[table] });
        if (table === 'clients' && state.afterRead) await state.afterRead();
        return { data: { profiles: state.profile, clients: state.saved, campaigns: state.group, campaign_members: state.member }[table] };
      } };
    }
  };
  return { state, sdk };
}
const prepare = sdk => prepareClientCall(sdk, { clientId, ownerId: owner, fetcher: sdk.fetcher });

test('app links normalize saved U.S. numbers and use only the RingCentral HTTPS route', () => {
  for (const number of ['3125550101', '+1 (312) 555-0101', '1.312.555.0101']) assert.equal(normalizeCallPhone(number), phone);
  for (const number of ['3125550101;123', '3125550101?number=evil', '3125550101 ext 2', '+443125550101', '+4420555010', '123', ''])
    assert.equal(normalizeCallPhone(number), '');
  assert.equal(callAppLink(phone), 'https://app.ringcentral.com/r/call?number=13125550101');
  assert.throws(() => callAppLink('javascript:alert(1)'), /complete U.S./);
});

test('preparing a call reads only the verified agency session and saved client fields', async () => {
  const { state, sdk } = fixture();
  const result = await prepare(sdk);
  assert.deepEqual(result, { clientId, ownerId: owner, phone, name: 'Saved <Client>' });
  assert.deepEqual(state.reads, ['session', 'verified', 'target', 'profiles', 'clients', 'campaign_members', 'eligibility', 'session']);
  for (const status of ['active', 'prospect', 'inactive']) {
    state.saved.status = status; assert.equal((await prepare(sdk)).phone, phone);
  }
});

test('anonymous, expired and changed accounts cannot prepare a client call', async () => {
  for (const change of [
    state => { state.session = null; },
    state => { state.session.user.id = other; },
    state => { state.user = null; },
    state => { state.user.is_anonymous = true; },
    state => { state.user.id = other; }
  ]) {
    const { state, sdk } = fixture(); change(state);
    await assert.rejects(prepare(sdk), /session or selected client changed/);
    assert.ok(!state.reads.includes('clients'));
  }
});

test('inactive accounts, foreign clients, deceased clients and invalid saved numbers remain unavailable', async () => {
  for (const [change, expected] of [
    [state => { state.profile.active = false; }, /active account/],
    [state => { state.saved.id = other; }, /not available/],
    [state => { state.saved.assigned_agent_id = other; }, /not available/],
    [state => { state.saved.status = 'deceased'; }, /marked deceased/],
    [state => { state.saved.status = ''; }, /current status/],
    [state => { state.saved.phone += ';123'; }, /complete U.S./]
  ]) {
    const { state, sdk } = fixture(); change(state); await assert.rejects(prepare(sdk), expected);
  }
  const { state, sdk } = fixture();
  state.profile.role = 'owner'; state.saved.assigned_agent_id = other;
  await assert.rejects(prepare(sdk), /not available/, 'owner access cannot cross a changing assignment');
  state.target={assigned_agent_id:other};
  assert.equal((await prepare(sdk)).phone, phone);
  state.profile.role = 'agent';
  await assert.rejects(prepare(sdk), /not available/);
});

test('a session changed during the saved-client read discards the result', async () => {
  const { state, sdk } = fixture();
  state.afterRead = () => { state.session = null; };
  await assert.rejects(prepare(sdk), /session or selected client changed/);
});

function browserFixture(t) {
  const { state, sdk } = fixture();
  const dom = new JSDOM('<body><dialog class="client-dialog" open><input name="phone" value="9999999999"></dialog></body>', { url: 'https://example.invalid/' });
  const window = dom.window;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
  const source = window.document.querySelector('dialog'); source.dataset.smsClientId = clientId;
  let userId = owner, time = 1000;
  const open = createClientCallLauncher({ client: sdk, getUserId: () => userId, fetcher: sdk.fetcher,
    document: window.document, now: () => time });
  t.after(() => window.close());
  return { state, source, window, open, setUser: value => { userId = value; }, advance: value => { time += value; } };
}

function captureLaunch(anchor, window) {
  const blocked = [];
  // Cancel the browser's navigation after observing the launcher's decision.
  // No provider operation or external app can run in these tests.
  anchor.addEventListener('click', event => { blocked.push(event.defaultPrevented); event.preventDefault(); });
  return () => { anchor.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); return blocked.at(-1); };
}

test('the RingCentral dialog uses saved data, requires operator action and prevents duplicate launches', async t => {
  const env = browserFixture(t), dialog = env.open(clientId, env.source);
  await tick();
  assert.equal(env.open(clientId, env.source), dialog, 'the same client has one launch window');
  assert.equal(dialog.querySelector('[data-call-target]').textContent, 'Saved <Client> · ' + phone);
  assert.equal(dialog.querySelector('[data-call-target]').children.length, 0, 'client names are text');
  const app = dialog.querySelector('[data-call-app="ringcentral"]');
  const device = dialog.querySelector('[data-call-app="device"]');
  assert.equal(app.href, 'https://app.ringcentral.com/r/call?number=13125550101');
  assert.equal(device, null);
  assert.equal(app.target,'_blank');
  assert.equal(app.referrerPolicy,'no-referrer');
  assert.equal(app.rel, 'noopener noreferrer');
  assert.match(dialog.querySelector('[data-call-line]').textContent, /extension 101 and the Arctos line/);
  const click = captureLaunch(app, env.window);
  assert.equal(click(), false); assert.equal(click(), true);
  env.advance(10001); assert.equal(click(), false);
  assert.match(dialog.querySelector('[data-call-launch-status]').textContent, /Confirm extension 101/);
  assert.deepEqual(env.state.reads, ['session', 'verified', 'target', 'profiles', 'clients', 'campaign_members', 'eligibility', 'session'], 'launching writes no fake call result');
});

test('expired numbers require a fresh saved-client read before another app launch', async t => {
  const env = browserFixture(t), dialog = env.open(clientId, env.source); await tick();
  const app = dialog.querySelector('[data-call-app="ringcentral"]'), click = captureLaunch(app, env.window);
  env.advance(60000); assert.equal(click(), true); assert.equal(app.hasAttribute('href'), false);
  env.state.saved.phone = '+13125550199';
  env.state.target={phone:env.state.saved.phone};
  dialog.querySelector('[data-call-recheck]').click(); await tick();
  assert.equal(app.href, 'https://app.ringcentral.com/r/call?number=13125550199');
  assert.equal(click(), false);
});

test('a changed client, closed source window or different signed-in user blocks prepared links', async t => {
  for (const change of [env => { env.source.dataset.smsClientId = other; }, env => { env.source.open = false; }, env => env.setUser(other)]) {
    const env = browserFixture(t), dialog = env.open(clientId, env.source); await tick();
    const app = dialog.querySelector('[data-call-app="ringcentral"]'), click = captureLaunch(app, env.window);
    change(env); assert.equal(click(), true); assert.equal(app.hasAttribute('href'), false);
    dialog.close();
  }
});

test('an in-flight saved-client check cannot enable links after account switch', async t => {
  const env = browserFixture(t);
  env.state.afterRead = () => env.setUser(other);
  const dialog = env.open(clientId, env.source); await tick();
  assert.equal(dialog.querySelector('[data-call-app="ringcentral"]').hasAttribute('href'), false);
  assert.match(dialog.querySelector('[data-call-launch-status]').textContent, /changed/);
});

test('footer integration is always loaded and refuses conflicting saved client identifiers', async () => {
  assert.equal(clientDialogId({ dataset: { clientId, smsClientId: clientId } }), clientId);
  assert.equal(clientDialogId({ dataset: { clientId, smsClientId: other } }), '');
  assert.equal(clientDialogId({ dataset: { clientId: 'unsaved' } }), '');
  const startup = await readFile(new URL('../workspace-start.js', import.meta.url), 'utf8');
  const ui = await readFile(new URL('../ringcentral-ui-adjustments.js', import.meta.url), 'utf8');
  assert.match(startup, /import '\.\/ringcentral-ui-adjustments/);
  assert.match(ui, /createClientCallLauncher/); assert.match(ui, /data-client-call-launch/);
  assert.doesNotMatch(ui, /Calling is not enabled/);
});

test('an explicit voice hold or failed restrictions check stops even a saved-client call', async () => {
  for (const holds of [{data:[{id:memberId}]},{error:{}},{data:null}]) {
    const { state, sdk } = fixture(); state.holds = holds;
    await assert.rejects(prepare(sdk), /Do Not Call|verify calling restrictions/);
  }
  const { state, sdk } = fixture();
  state.afterRead = () => { state.session.access_token = 'replacement'; };
  await assert.rejects(prepare(sdk), /session or selected client changed/);
});

function campaignFixture(t, patch = {}) {
  const env = browserFixture(t);
  const host = env.window.document.createElement('main');
  host.innerHTML = '<article class="cmp-member" data-cmp-member="' + memberId +
    '"><div class="cmp-person"><strong>Campaign Client</strong><span>212-555-0199</span></div></article>';
  env.window.document.body.append(host);
  const view = { campaign: {...env.state.group}, campaignId: groupId,
    members: [{ ...env.state.member, client_status:'active', phone, ...patch }] };
  bindCampaignCalls(host, view, env.open);
  return {...env, host, view, call: host.querySelector('.cmp-call-placeholder')};
}

test('campaign buttons use the saved native launcher, ignore DOM phone text and expire on selection changes', async t => {
  const env = campaignFixture(t);
  assert.equal(env.call.tagName, 'BUTTON');
  assert.equal(env.host.querySelector('[href]'), null);
  env.call.click(); await tick();
  const link = env.window.document.querySelector('[data-call-app="ringcentral"]');
  assert.equal(link.href, 'https://app.ringcentral.com/r/call?number=13125550101');
  assert.equal(env.window.document.querySelector('[data-call-app="device"]'), null);
  assert.deepEqual(env.state.reads, ['session','verified','target','profiles','clients','campaign_members','campaigns','campaign_members','eligibility','session']);
  for (const type of ['auxclick', 'contextmenu', 'dragstart'])
    assert.equal(link.dispatchEvent(new env.window.MouseEvent(type, {cancelable:true})), false);
  const click = captureLaunch(link, env.window);
  assert.equal(click(), false);
  env.view.campaignId = other; env.advance(12000);
  assert.equal(click(), true); assert.equal(link.hasAttribute('href'), false);
});

test('blocked campaigns never supply a dialable number even when membership changes after render', async t => {
  for (const patch of [{client_status:'deceased'}, {client_status:''}, {contact_status:'do_not_call'}, {phone:'not a number'}])
    assert.equal(campaignFixture(t, patch).call, null);
  for (const change of [
    env => { env.state.group.status='archived'; },
    env => { env.state.group.assigned_agent_id=other; },
    env => { env.state.saved.phone='+13125550199'; },
    env => { env.state.member=null; },
    env => { env.state.member.client_id=other; },
    env => { env.state.member.campaign_id=other; },
    env => { env.state.member.contact_status='do_not_call'; },
    env => { env.state.afterRead=()=>env.host.remove(); }
  ]) {
    const env = campaignFixture(t); change(env); env.call.click(); await tick();
    assert.equal(env.window.document.querySelector('[data-call-app][href]'), null);
    assert.match(env.window.document.querySelector('[data-call-launch-status]').textContent, /changed/);
  }
});

test('shared line cannot dial a held or ambiguous client, including through campaigns',async t=>{
  for(const grants of [{data:[]},{data:null},{data:[{client_id:other}]},{error:true,data:[{client_id:clientId}]},
      {data:[{client_id:clientId},{client_id:clientId}]},{data:[{client_id:clientId,unexpected:true}]}]) {
    const {state,sdk}=fixture();
    state.grants=grants;
    await assert.rejects(prepare(sdk),/shared line/);
  }
  for(const change of [s=>s.grants={data:[]},s=>s.offline=true,s=>s.revoke=true]){
    const env=campaignFixture(t); change(env.state); env.call.click(); await tick();
    assert.equal(env.window.document.querySelector('[data-call-app][href]'),null);
  }
});

test('rechecking a withdrawn assignment clears the RingCentral link and the saved party',async t=>{
  const env=browserFixture(t),dialog=env.open(clientId,env.source);await tick();
  assert.equal(dialog.querySelectorAll('[data-call-app][href]').length,1);
  env.state.grants={data:[]};
  dialog.querySelector('[data-call-recheck]').click();await tick();
  assert.equal(dialog.querySelector('[data-call-app][href]'),null);
  assert.ok(!dialog.textContent.includes(phone));
});

test('a substituted call link cannot launch even while the saved number is fresh',async t=>{
  const env=browserFixture(t),dialog=env.open(clientId,env.source);await tick();
  const app=dialog.querySelector('[data-call-app="ringcentral"]');
  app.href=callAppLink('+12025550133');
  assert.equal(captureLaunch(app,env.window)(),true);
  assert.equal(dialog.querySelector('[data-call-app][href]'),null);
});

test('failed, stale and wrong server targets never enable a handoff', async t=>{
  for (const change of [
    s=>s.response=Response.json({error:'private-provider-error'},{status:403}),
    s=>s.response={status:200,redirected:true},
    s=>s.target={id:other},
    s=>s.target={assigned_agent_id:other},
    s=>s.target={phone:'+12025550133'},
    s=>s.target={phone:phone+'?number=other'},
    s=>s.target={status:'inactive'},
    s=>s.session.user.is_anonymous=true
  ]) {
    const env=browserFixture(t);
    change(env.state);
    const dialog=env.open(clientId,env.source);await tick();
    assert.equal(dialog.querySelector('a[href]'),null);
    assert.ok(!dialog.textContent.includes('private-provider-error'));
    assert.ok(!dialog.textContent.includes(phone));
    dialog.close();
  }
});

test('revocation removes the target immediately, including token rotation for the same user',async t=>{
  for (const change of [
    e=>e.state.authEvent('SIGNED_OUT',null),
    e=>e.state.authEvent('TOKEN_REFRESHED',e.state.session),
    e=>e.state.authEvent('SIGNED_IN',{...e.state.session,access_token:'different-session'}),
    e=>e.window.dispatchEvent(new e.window.CustomEvent('mig:client-updated',{detail:{client_id:clientId}})),
    e=>e.source.close(),
    e=>e.window.dispatchEvent(new e.window.Event('pagehide'))
  ]) {
    const env=browserFixture(t),dialog=env.open(clientId,env.source);await tick();
    const link=dialog.querySelector('[data-call-app][href]');
    assert.ok(link);
    change(env);
    assert.equal(dialog.open,false);
    assert.equal(env.state.authEvent,null);
    assert.equal(link.hasAttribute('href'),false);
    assert.ok(!dialog.textContent.includes(phone));
    assert.equal(captureLaunch(link,env.window)(),true);
  }
});

test('an interrupted check cannot restore a link after sign-out',async t=>{
  const env=browserFixture(t);
  env.state.afterRead=()=>env.state.authEvent('SIGNED_OUT',null);
  const dialog=env.open(clientId,env.source);await tick();
  assert.equal(dialog.open,false);
  assert.equal(dialog.querySelector('a[href]'),null);
  assert.ok(!dialog.textContent.includes(phone));
});

test('the checked launch cannot be repurposed through a changed target or referrer policy',async t=>{
  for (const change of [a=>a.target='_self',a=>a.rel='opener',a=>a.referrerPolicy='origin']) {
    const env=browserFixture(t),dialog=env.open(clientId,env.source);await tick();
    const link=dialog.querySelector('[data-call-app][href]');
    change(link);
    assert.equal(captureLaunch(link,env.window)(),true);
    assert.equal(link.hasAttribute('href'),false);
  }
});

test('the bundled footer and Call Data reuse the same guarded launcher, with no sync from Call Client', async t=>{
  const {sdk,state}=fixture();
  const dom=new JSDOM('<body></body>',{url:'https://example.invalid/',runScripts:'outside-only'});
  const w=dom.window;
  t.after(()=>w.close());
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
  w.CSS={escape:id=>id};
  w.sdk=sdk;
  w.repository={user:{id:owner}};
  w.fetch=sdk.fetcher;
  w.AbortSignal=AbortSignal;
  const history=[];
  w.MHRingCentralReadOnly={
    async loadCalls({clientId:id}) { history.push(id); return []; },
    async syncCalls() { history.push('sync');return {skipped:true}; }
  };
  const result=await build({entryPoints:['ringcentral-ui-adjustments.js'],bundle:true,write:false,
    platform:'browser',format:'iife',plugins:[{name:'isolated-viewer',setup(b){
      b.onResolve({filter:/^\.\/(?:supabase-repository|client-texting)\.js$/},({path})=>({path,namespace:'fixture'}));
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:
        'export const supabase=window.sdk,mhRepository=window.repository,smsAuthHeaders=()=>{throw Error()};'}));
    }}]});
  w.eval(result.outputFiles[0].text);
  const source=w.document.createElement('dialog');
  source.className='client-dialog';
  source.open=true;
  source.innerHTML='<input name="phone" value="2025550100"><div class="modal-footer"><div class="footer-actions"></div></div>';
  w.document.body.append(source);await tick();
  const call=source.querySelector('[data-client-call-launch]');
  const data=source.querySelector('[data-client-call-data]');
  assert.equal(call.disabled,true);
  assert.equal(data.disabled,true);
  source.dataset.clientId=clientId;
  source.dataset.smsClientId=other;
  await tick();
  assert.equal(call.disabled,true);
  source.dataset.smsClientId=clientId;await tick();
  assert.equal(call.disabled,false);
  assert.equal(data.disabled,false);
  call.click();await tick();
  const app=()=>w.document.querySelector('dialog.crm-client-call-launcher[open] a[href]');
  assert.equal(app().href,callAppLink(phone));
  assert.deepEqual(history,[]);
  assert.equal(w.document.querySelectorAll('a[href]').length,1);
  app().closest('dialog').close();
  data.click();await tick();
  assert.equal(app(),null);
  assert.deepEqual(history,[clientId,'sync']);
  const pane=w.document.querySelector('dialog.mh-call-data-dialog');
  assert.equal(pane.querySelector('a[href]'),null);
  pane.querySelector('[data-client-call-launch]').click();await tick();
  assert.equal(app().href,callAppLink(phone));
  assert.deepEqual(history,[clientId,'sync']);
  assert.equal(state.reads.filter(r=>r==='target').length,2);
  source.dataset.smsClientId=other;await tick();
  assert.equal(app(),null);
  assert.equal(state.authEvent,null);
});
