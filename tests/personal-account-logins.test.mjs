import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { navigationMarkup, shell } from '../views.js';

const URL = 'https://crm.example/#/personal-account-logins';
const USER = 'synthetic-user-one';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const bundle = build({
  stdin: {
    contents: "import {installPersonalAccountLogins,normalizePersonalAccountUrl} from './personal-account-logins-ui.js'; window.testInstall=installPersonalAccountLogins; window.testNormalize=normalizePersonalAccountUrl;",
    resolveDir: new globalThis.URL('../', import.meta.url).pathname
  },
  bundle: true, format: 'iife', write: false,
  plugins: [{ name: 'no-live-auth', setup(b) {
    b.onResolve({ filter: /supabase-client\.js$/ }, () => ({ path: 'synthetic-client', namespace: 'fixture' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const supabase=null;' }));
  } }]
}).then(result => result.outputFiles[0].text);

function fakeClient(initial = []) {
  let currentUser = USER;
  let serial = 0;
  const records = new Map(initial.map(row => [row.id, { owner: USER, ...row }]));
  const calls = [], subscribers = new Set(), deferred = new Map(), failures = new Map();
  const clone = value => JSON.parse(JSON.stringify(value));
  const client = {
    records, calls,
    failNext(name, error) { failures.set(name, error); },
    deferNext(name) {
      let resolve;
      const promise = new Promise(r => { resolve = r; });
      const value = { promise, resolve };
      deferred.set(name, value);
      return value;
    },
    emit(event, userId = null) {
      currentUser = userId;
      for (const fn of subscribers) fn(event, userId ? { user: { id: userId } } : null);
    },
    rpc(name, args) {
      const call = { name, args: args ? clone(args) : undefined, signal: null };
      calls.push(call);
      let result;
      if (deferred.has(name)) {
        result = deferred.get(name).promise;
        deferred.delete(name);
      } else if (failures.has(name)) {
        result = Promise.resolve({ data: null, error: failures.get(name) });
        failures.delete(name);
      } else {
        let data;
        if (name === 'list_my_personal_account_logins') {
          data = [...records.values()].filter(row => row.owner === currentUser).map(({ id, account_name, site_url }) => ({ id, account_name, site_url }));
        } else if (name === 'get_my_personal_account_login') {
          const row = records.get(args.p_id);
          data = row?.owner === currentUser ? [clone(row)] : [];
        } else if (name === 'save_my_personal_account_login') {
          const id = args.p_id || `saved-${++serial}`;
          records.set(id, {
            id, owner: currentUser, account_name: args.p_account_name, site_url: args.p_site_url,
            login_username: args.p_login_username, login_password: args.p_login_password, notes: args.p_notes
          });
          data = id;
        } else if (name === 'delete_my_personal_account_login') {
          data = records.delete(args.p_id);
        } else throw new Error(`Unexpected RPC ${name}`);
        result = Promise.resolve({ data, error: null });
      }
      result.abortSignal = signal => { call.signal = signal; return result; };
      return result;
    },
    auth: {
      getSession: async () => ({ data: { session: currentUser ? { user: { id: currentUser } } : null } }),
      onAuthStateChange(fn) {
        subscribers.add(fn);
        return { data: { subscription: { unsubscribe() { subscribers.delete(fn); } } } };
      }
    }
  };
  return client;
}

async function until(predicate, message = 'Expected UI state was not reached') {
  for (let i = 0; i < 30; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.ok(predicate(), message);
}

async function fixture(records = [], nav = {}) {
  const dom = new JSDOM(`<body><div id="app">${shell('personal-account-logins', true, '')}</div></body>`, {
    url: URL, runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window, db = fakeClient(records), copied = [];
  for (const [name, value] of Object.entries(nav)) Object.defineProperty(w.navigator, name, { configurable: true, value });
  Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async value => { copied.push(value); } } });
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };
  w.confirm = () => true;
  w.eval(await bundle);
  const destroy = w.testInstall(w.document.querySelector('#app'), { client: db, userId: USER });
  await until(() => w.document.querySelector('[data-personal-login-select]')?.disabled === false);
  const f = {
    dom, w, db, copied,
    get add() { return w.document.querySelector('[data-personal-login-add]'); },
    get editor() { return w.document.querySelector('[data-personal-login-edit]'); },
    get select() { return w.document.querySelector('[data-personal-login-select]'); },
    fill(form, values) {
      for (const [name, value] of Object.entries(values)) {
        form.elements[name].value = value;
        form.elements[name].dispatchEvent(new w.Event('input', { bubbles: true }));
      }
    },
    submit(form) { form.dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true })); },
    async open(id) {
      f.select.value = id;
      f.select.dispatchEvent(new w.Event('change'));
      await until(() => f.editor);
      return f.editor;
    },
    navigate(hash) {
      w.history.replaceState(null, '', hash);
      w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    },
    close() { destroy(); w.close(); }
  };
  return f;
}

const row = (id = 'example', extra = {}) => ({
  id, account_name: 'Example account', site_url: 'https://example.com/login',
  login_username: 'test@example.com', login_password: '  synthetic password <&>  ', notes: 'Synthetic account notes', ...extra
});

test('personal login navigation is reachable from More and has its own heading', () => {
  const dom = new JSDOM(navigationMarkup('personal-account-logins'));
  try {
    const link = dom.window.document.querySelector('a[href="#/personal-account-logins"]');
    assert.equal(link?.textContent, 'Personal Account Logins');
    assert.equal(link.getAttribute('aria-current'), 'page');
    assert.equal(link.closest('.nav-children').hidden, false);
    assert.ok(dom.window.document.querySelector('.nav-more-trigger.active'));
    assert.match(shell('personal-account-logins', true, ''), /<h1>Personal Account Logins<\/h1>/);
  } finally { dom.window.close(); }
});

test('loads only account names until selection; masked credentials can be copied, edited, cleared and reloaded', async () => {
  const f = await fixture([row('z', { account_name: 'Zulu' }), row('a', { account_name: 'Alpha' })]);
  try {
    assert.deepEqual([...f.select.options].slice(1).map(option => option.textContent), ['Alpha', 'Zulu']);
    assert.deepEqual(f.db.calls.map(call => call.name), ['list_my_personal_account_logins']);
    let form = await f.open('a');
    const password = form.elements.login_password;
    assert.equal(password.type, 'password');
    assert.equal(password.value, row().login_password);
    assert.equal(password.getAttribute('value'), null);
    assert.equal(password.defaultValue, '');
    assert.ok(!form.outerHTML.includes(row().login_password));
    const show = form.querySelector('[data-show-password]');
    show.click();
    assert.equal(password.type, 'text');
    assert.equal(show.getAttribute('aria-pressed'), 'true');
    show.click();
    assert.equal(password.type, 'password');
    form.querySelector('[data-copy="login_username"]').click();
    form.querySelector('[data-copy="login_password"]').click();
    await tick();
    assert.deepEqual(f.copied, [row().login_username, row().login_password]);
    f.fill(form, { account_name: 'Changed', login_username: ' new user ', login_password: '', notes: 'New notes' });
    f.submit(form);
    await until(() => !f.editor && !f.select.disabled);
    assert.equal(password.value, '', 'Detached password fields must be scrubbed');
    form = await f.open('a');
    assert.equal(form.elements.login_username.value, 'new user');
    assert.equal(form.elements.login_password.value, '', 'An intentionally cleared password must not return');
    assert.equal(form.elements.notes.value, 'New notes');
    assert.equal(f.db.calls.filter(call => call.name === 'save_my_personal_account_login').length, 1);
  } finally { f.close(); }
});

test('add form normalizes optional websites and preserves password bytes; failures remain recoverable without exposing backend details', async () => {
  const f = await fixture();
  try {
    const form = f.add;
    f.fill(form, { account_name: '   ', login_password: 'do not save' });
    f.submit(form); await tick();
    assert.equal(f.db.calls.filter(call => call.name === 'save_my_personal_account_login').length, 0);
    for (const value of ['javascript:alert(1)', 'data:text/html,hi', 'https://user:pass@example.com']) {
      f.fill(form, { account_name: 'Test', site_url: value });
      f.submit(form); await tick();
    }
    assert.equal(f.db.calls.filter(call => call.name === 'save_my_personal_account_login').length, 0);
    const password = '  leading and trailing <&>  ';
    f.fill(form, { account_name: '  Personal site  ', site_url: 'example.com/login', login_username: ' user ', login_password: password, notes: '  Keep note spacing  ' });
    f.db.failNext('save_my_personal_account_login', { message: `server detail ${password}` });
    f.submit(form);
    await until(() => !form.querySelector('button[type="submit"]').disabled);
    assert.equal(form.elements.login_password.value, password);
    assert.match(form.querySelector('[data-add-message]').textContent, /Unable to save/);
    assert.ok(!form.querySelector('[data-add-message]').textContent.includes(password));
    f.submit(form);
    await until(() => f.db.records.size === 1 && form.elements.account_name.value === '' && !f.select.disabled);
    const saved = [...f.db.records.values()][0];
    assert.equal(saved.account_name, 'Personal site');
    assert.equal(saved.site_url, 'https://example.com/login');
    assert.equal(saved.login_username, 'user');
    assert.equal(saved.login_password, password);
    assert.equal(saved.notes, '  Keep note spacing  ');
    assert.equal(form.elements.login_password.value, '');
    f.fill(form, { account_name: 'Account without a website', site_url: '', login_username: 'another' });
    f.submit(form);
    await until(() => f.db.records.size === 2 && !f.select.disabled);
    assert.equal([...f.db.records.values()][1].site_url, null);
  } finally { f.close(); }
});

test('account names and notes render as text; iPad links use Safari and disable invalid destinations', async () => {
  const attack = '<img src=x onerror="alert(1)">';
  const f = await fixture([row('a', { account_name: attack, notes: '</textarea><script>alert(1)</script>' })], {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/26.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5
  });
  try {
    assert.equal(f.select.options[1].textContent, attack);
    const form = await f.open('a');
    assert.equal(form.querySelector('h2').textContent, attack);
    assert.equal(form.querySelector('img, script'), null);
    assert.equal(form.elements.notes.value, '</textarea><script>alert(1)</script>');
    const site = form.querySelector('[data-site]'), browser = form.querySelector('[data-browser]');
    assert.equal(site.href, 'x-safari-https://example.com/login');
    assert.equal(site.target, '_self');
    assert.equal(browser.hidden, false);
    assert.equal(browser.href, 'https://example.com/login');
    f.fill(form, { site_url: 'javascript:alert(1)' });
    assert.equal(site.getAttribute('aria-disabled'), 'true');
    assert.equal(browser.hidden, true);
    f.fill(form, { site_url: 'new.example/account' });
    assert.equal(site.href, 'x-safari-https://new.example/account');
    assert.equal(browser.href, 'https://new.example/account');
  } finally { f.close(); }
});

test('delete requires confirmation and clears the editor before refreshing the list', async () => {
  const f = await fixture([row()]);
  try {
    const form = await f.open('example'), password = form.elements.login_password;
    f.w.confirm = () => false;
    form.querySelector('[data-delete]').click();
    await tick();
    assert.equal(f.db.records.size, 1);
    assert.equal(f.db.calls.some(call => call.name === 'delete_my_personal_account_login'), false);
    f.w.confirm = () => true;
    form.querySelector('[data-delete]').click();
    await until(() => !f.editor && !f.select.disabled);
    assert.equal(f.db.records.size, 0);
    assert.equal(password.value, '');
    assert.equal(f.select.options.length, 1);
    assert.match(f.w.document.querySelector('[data-list-message]').textContent, /deleted/);
  } finally { f.close(); }
});

test('closing, leaving, backgrounding and bfcache restore do not retain a revealed password', async () => {
  const f = await fixture([row()]);
  try {
    let form = await f.open('example'), password = form.elements.login_password;
    form.querySelector('[data-show-password]').click();
    Object.defineProperty(f.w.document, 'visibilityState', { configurable: true, value: 'hidden' });
    f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
    assert.equal(password.type, 'password');
    form.querySelector('[data-close]').click();
    assert.equal(password.value, '');
    assert.equal(form.isConnected, false);
    form = await f.open('example'); password = form.elements.login_password;
    const unsaved = f.add.elements.login_password;
    f.fill(f.add, { login_username: 'unsaved username', login_password: 'unsaved password', notes: 'unsaved notes' });
    f.navigate('#/dashboard');
    await tick();
    assert.equal(password.value, '');
    assert.equal(unsaved.value, '');
    assert.equal(f.editor, null);
    assert.equal(f.add, null);
    f.navigate('#/personal-account-logins');
    await until(() => f.add && !f.select.disabled);
    form = await f.open('example'); password = form.elements.login_password;
    f.w.dispatchEvent(new f.w.PageTransitionEvent('pagehide', { persisted: true }));
    assert.equal(password.value, '');
    assert.equal(f.editor, null);
    assert.equal(f.add, null);
    f.w.dispatchEvent(new f.w.PageTransitionEvent('pageshow', { persisted: true }));
    await until(() => f.add && !f.select.disabled);
    assert.equal(f.add.elements.login_password.value, '');
    assert.equal(f.editor, null);
    assert.equal(f.w.localStorage.length, 0);
    assert.equal(f.w.sessionStorage.length, 0);
  } finally { f.close(); }
});

test('late credential responses after navigation, logout or account switching are discarded and scrubbed', async () => {
  for (const transition of ['navigation', 'logout', 'switch']) {
    const f = await fixture([row()]);
    try {
      const pending = f.db.deferNext('get_my_personal_account_login');
      f.select.value = 'example'; f.select.dispatchEvent(new f.w.Event('change'));
      const call = f.db.calls.at(-1);
      assert.equal(call.name, 'get_my_personal_account_login');
      if (transition === 'navigation') f.navigate('#/dashboard');
      if (transition === 'logout') f.db.emit('SIGNED_OUT');
      if (transition === 'switch') f.db.emit('SIGNED_IN', 'synthetic-user-two');
      assert.equal(call.signal.aborted, true);
      const late = row();
      pending.resolve({ data: [late], error: null });
      await tick(); await tick();
      assert.equal(f.editor, null, transition);
      assert.equal(late.login_password, '', transition);
      assert.equal(late.login_username, '', transition);
      assert.equal(late.notes, '', transition);
      if (transition === 'switch') {
        assert.ok(f.add);
        assert.equal(f.select.options.length, 1, 'New user must not see previous account names');
      } else assert.equal(f.add, null);
    } finally { f.close(); }
  }
});

test('an old selected-account response cannot replace a newer editor', async () => {
  const f = await fixture([row('old'), row('new', { account_name: 'New', login_password: 'new password' })]);
  try {
    const pending = f.db.deferNext('get_my_personal_account_login');
    f.select.value = 'old'; f.select.dispatchEvent(new f.w.Event('change'));
    const oldCall = f.db.calls.at(-1);
    await f.open('new');
    assert.equal(oldCall.signal.aborted, true);
    const late = row('old');
    pending.resolve({ data: [late], error: null });
    await tick();
    assert.equal(f.editor.elements.account_name.value, 'New');
    assert.equal(f.editor.elements.login_password.value, 'new password');
    assert.equal(late.login_password, '');
    assert.equal(f.w.document.querySelectorAll('.personal-login-edit-dialog').length, 1);
  } finally { f.close(); }
});
