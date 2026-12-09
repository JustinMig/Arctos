import { supabase } from './supabase-client.js';
import { setBrowserLink } from './external-file-opening.js';

const ROUTE = 'personal-account-logins';
const route = () => location.hash.replace(/^#\/?/, '').split('?')[0] || 'dashboard';
const installations = new WeakMap();
const sensitiveKeys = ['login_username', 'login_password', 'notes', 'p_login_username', 'p_login_password', 'p_notes'];
const wipe = value => {
  if (!value || typeof value !== 'object') return;
  for (const key of sensitiveKeys) if (key in value) value[key] = '';
};
const scope = () => ({ active: true, controllers: new Set(), payloads: new Set() });
function cancelScope(value) {
  if (!value) return;
  value.active = false;
  for (const controller of value.controllers) controller.abort();
  for (const payload of value.payloads) wipe(payload);
  value.controllers.clear();
  value.payloads.clear();
}

export function normalizePersonalAccountUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  // A bare website gets HTTPS; explicit non-web schemes and embedded logins
  // never become clickable links or part of the metadata-only account list.
  if (/^[a-z][a-z\d+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function clearForm(form) {
  if (!form) return;
  for (const field of form.querySelectorAll('input, textarea')) {
    field.value = '';
    field.defaultValue = '';
    field.removeAttribute('value');
    field.setCustomValidity('');
    if (field.name === 'login_password') field.type = 'password';
  }
  for (const button of form.querySelectorAll('[data-show-password]')) {
    button.textContent = 'Show';
    button.setAttribute('aria-pressed', 'false');
  }
}

const fieldsMarkup = (editing = false) => `
  <label><span>Account Name</span><input name="account_name" required maxlength="200" placeholder="Account name" autocomplete="off"></label>
  <label><span>Site Address <small>(optional)</small></span><input name="site_url" inputmode="url" maxlength="2048" placeholder="https://example.com" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
  <label><span>Username</span><div class="personal-login-field-actions"><input name="login_username" maxlength="1024" placeholder="Username or email" autocomplete="off" autocapitalize="none" spellcheck="false">${editing ? '<button type="button" class="btn secondary" data-copy="login_username" aria-label="Copy username">Copy</button>' : ''}</div></label>
  <label><span>Password</span><div class="personal-login-field-actions"><input name="login_password" type="password" maxlength="4096" placeholder="Password" autocomplete="new-password" autocapitalize="none" spellcheck="false"><button type="button" class="btn secondary" data-show-password aria-pressed="false" aria-label="Show or hide password">Show</button>${editing ? '<button type="button" class="btn secondary" data-copy="login_password" aria-label="Copy password">Copy</button>' : ''}</div></label>
  <label class="personal-login-wide"><span>Notes <small>(optional)</small></span><textarea name="notes" rows="3" maxlength="10000" placeholder="Anything else you want to remember" autocomplete="off" spellcheck="false"></textarea></label>`;

/** Personal credentials stay in the open form, outside all CRM draft/cache helpers. */
export function installPersonalAccountLogins(root, { client = supabase, userId = '' } = {}) {
  installations.get(root)?.();
  let currentUserId = String(userId || '');
  let page = null;
  let destroyed = false;
  let authGeneration = 0;

  const current = value => !destroyed && value?.active && page === value && value.userId === currentUserId && Boolean(currentUserId) && route() === ROUTE && value.mount.isConnected;
  const editorCurrent = (value, editor) => current(value) && editor?.active && value.editor === editor && editor.dialog.isConnected;
  const message = (element, text = '', error = false) => {
    element.textContent = text;
    element.classList.toggle('error', error);
  };

  async function request(owner, name, args, privatePayload = false) {
    if (!owner.active) throw new Error('Request canceled.');
    const controller = new AbortController();
    owner.controllers.add(controller);
    if (privatePayload) owner.payloads.add(args);
    try {
      let query = client.rpc(name, args);
      if (typeof query?.abortSignal === 'function') query = query.abortSignal(controller.signal);
      const result = await query;
      if (result.error) throw result.error;
      return result.data;
    } finally {
      owner.controllers.delete(controller);
      if (privatePayload) { wipe(args); owner.payloads.delete(args); }
    }
  }

  function closeEditor(value, resetSelection = true) {
    const editor = value?.editor;
    if (editor) {
      value.editor = null;
      cancelScope(editor);
      clearForm(editor.form);
      if (editor.dialog.open) editor.dialog.close();
      editor.dialog.replaceChildren();
      editor.dialog.remove();
    }
    if (resetSelection && value?.select) value.select.value = '';
  }

  function disposePage() {
    const previous = page;
    page = null;
    if (!previous) return;
    cancelScope(previous);
    cancelScope(previous.detail);
    closeEditor(previous);
    clearForm(previous.addForm);
    previous.rows = [];
    previous.mount.remove();
  }

  function busy(form, state) {
    for (const field of form.querySelectorAll('input, textarea, button:not([data-close])')) field.disabled = state;
    form.setAttribute('aria-busy', String(state));
  }

  function payload(form, id, status) {
    if (!form.reportValidity()) return null;
    const accountName = form.elements.account_name.value.trim();
    if (!accountName) { message(status, 'Enter an account name.', true); return null; }
    const site = normalizePersonalAccountUrl(form.elements.site_url.value);
    if (site === null) { message(status, 'Enter a valid http:// or https:// website address, or leave it blank.', true); return null; }
    return {
      p_id: id || null,
      p_account_name: accountName,
      p_site_url: site || null,
      p_login_username: form.elements.login_username.value.trim(),
      p_login_password: form.elements.login_password.value,
      p_notes: form.elements.notes.value
    };
  }

  function wireShowPassword(form) {
    form.querySelector('[data-show-password]').addEventListener('click', event => {
      const field = form.elements.login_password;
      const showing = field.type === 'password';
      field.type = showing ? 'text' : 'password';
      event.currentTarget.textContent = showing ? 'Hide' : 'Show';
      event.currentTarget.setAttribute('aria-pressed', String(showing));
    });
  }

  async function loadAccounts(value) {
    if (!current(value)) return false;
    const version = ++value.listVersion;
    value.select.disabled = true;
    value.refresh.disabled = true;
    message(value.listMessage, 'Loading saved accounts…');
    try {
      const data = await request(value, 'list_my_personal_account_logins');
      if (!current(value) || version !== value.listVersion) return false;
      // Do not retain complete server rows or credential-bearing fields in the list.
      value.rows = (Array.isArray(data) ? data : []).map(row => ({ id: String(row.id), account_name: String(row.account_name || '') }));
      value.rows.sort((a, b) => a.account_name.localeCompare(b.account_name, undefined, { sensitivity: 'base' }));
      value.select.replaceChildren(new Option(value.rows.length ? 'Select a saved account…' : 'No saved accounts yet', ''));
      for (const row of value.rows) value.select.add(new Option(row.account_name, row.id));
      value.count.textContent = `${value.rows.length} saved account${value.rows.length === 1 ? '' : 's'}`;
      message(value.listMessage, value.rows.length ? 'Choose an account to view or edit its login.' : 'Add your first personal account above.');
      return true;
    } catch {
      if (!current(value) || version !== value.listVersion) return false;
      value.rows = [];
      value.select.replaceChildren(new Option('Unable to load accounts', ''));
      value.count.textContent = '';
      message(value.listMessage, 'Unable to load your saved accounts. Select Refresh to try again.', true);
      return false;
    } finally {
      if (current(value) && version === value.listVersion) { value.select.disabled = false; value.refresh.disabled = false; }
    }
  }

  function showEditor(value, record) {
    const id = String(record.id);
    const dialog = document.createElement('dialog');
    dialog.className = 'personal-login-edit-dialog';
    dialog.setAttribute('aria-label', 'Edit personal account login');
    dialog.innerHTML = `<form class="personal-login-edit-form" autocomplete="off" data-personal-login-edit>
      <header><div><h2></h2><p>View or edit this personal account.</p></div><button type="button" class="personal-login-close" data-close aria-label="Close account">×</button></header>
      <div class="personal-login-edit-body">${fieldsMarkup(true)}<div class="personal-login-message personal-login-wide" data-edit-message role="status" aria-live="polite"></div></div>
      <footer><button type="button" class="btn danger" data-delete>Delete</button><div class="personal-login-dialog-actions">
        <a class="btn secondary" data-site>Go to Site</a><a class="btn secondary" data-browser hidden>Open in Browser</a>
        <button type="button" class="btn secondary" data-close>Close</button><button type="submit" class="btn primary">Save Changes</button>
      </div></footer></form>`;
    const form = dialog.querySelector('form');
    const editor = { ...scope(), dialog, form, id };
    value.editor = editor;
    dialog.querySelector('h2').textContent = record.account_name || 'Personal Account';
    // Hydrate properties only: passwords and notes never enter HTML/value attributes.
    for (const key of ['account_name', 'site_url', 'login_username', 'login_password', 'notes']) form.elements[key].value = String(record[key] ?? '');
    wipe(record);
    record = null;
    const status = dialog.querySelector('[data-edit-message]');
    const siteLink = dialog.querySelector('[data-site]');
    const browserLink = dialog.querySelector('[data-browser]');
    const updateSite = () => {
      const href = normalizePersonalAccountUrl(form.elements.site_url.value) || '';
      const destination = setBrowserLink(siteLink, href, { preferSafari: true });
      siteLink.textContent = destination?.safari ? 'Open in Safari' : 'Go to Site';
      setBrowserLink(browserLink, href);
      browserLink.hidden = !destination?.safari;
      siteLink.classList.toggle('disabled', !destination);
      siteLink.setAttribute('aria-disabled', String(!destination));
      siteLink.tabIndex = destination ? 0 : -1;
    };
    form.elements.site_url.addEventListener('input', updateSite);
    for (const link of [siteLink, browserLink]) link.addEventListener('click', event => {
      if (siteLink.getAttribute('aria-disabled') === 'true') event.preventDefault();
    });
    updateSite();
    wireShowPassword(form);
    dialog.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => closeEditor(value)));
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeEditor(value); });
    dialog.addEventListener('close', () => { if (value.editor === editor) closeEditor(value); }, { once: true });
    dialog.addEventListener('click', event => { if (event.target === dialog) closeEditor(value); });

    dialog.querySelectorAll('[data-copy]').forEach(button => button.addEventListener('click', async () => {
      if (!editorCurrent(value, editor)) return;
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable.');
        await navigator.clipboard.writeText(form.elements[button.dataset.copy].value);
        if (editorCurrent(value, editor)) message(status, button.dataset.copy === 'login_password' ? 'Password copied.' : 'Username copied.');
      } catch {
        if (editorCurrent(value, editor)) message(status, 'Copy is unavailable here. Select the field and copy it manually.', true);
      }
    }));

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!editorCurrent(value, editor)) return;
      const args = payload(form, id, status);
      if (!args) return;
      busy(form, true);
      message(status, 'Saving changes…');
      try {
        await request(editor, 'save_my_personal_account_login', args, true);
        if (!editorCurrent(value, editor)) return;
        closeEditor(value);
        if (await loadAccounts(value)) message(value.listMessage, 'Account updated successfully.');
      } catch {
        if (editorCurrent(value, editor)) { busy(form, false); message(status, 'Unable to save this account. Please try again.', true); }
      }
    });

    dialog.querySelector('[data-delete]').addEventListener('click', async () => {
      if (!editorCurrent(value, editor) || !window.confirm(`Delete ${form.elements.account_name.value || 'this account'}?`)) return;
      busy(form, true);
      message(status, 'Deleting account…');
      try {
        const deleted = await request(editor, 'delete_my_personal_account_login', { p_id: id });
        if (!editorCurrent(value, editor)) return;
        if (deleted !== true) throw new Error('Account was not deleted.');
        closeEditor(value);
        if (await loadAccounts(value)) message(value.listMessage, 'Account deleted.');
      } catch {
        if (editorCurrent(value, editor)) { busy(form, false); message(status, 'Unable to delete this account. Please try again.', true); }
      }
    });
    document.body.append(dialog);
    dialog.showModal();
  }

  async function openAccount(value) {
    if (!current(value)) return;
    closeEditor(value, false);
    cancelScope(value.detail);
    const id = value.select.value;
    if (!id || !value.rows.some(row => row.id === id)) return;
    const detail = scope();
    value.detail = detail;
    message(value.listMessage, 'Opening account…');
    let data;
    try {
      data = await request(detail, 'get_my_personal_account_login', { p_id: id });
      if (!current(value) || !detail.active || value.detail !== detail || value.select.value !== id) return;
      const record = Array.isArray(data) ? data[0] : data;
      if (!record || String(record.id) !== id) throw new Error('Account unavailable.');
      showEditor(value, record);
      message(value.listMessage, 'Choose an account to view or edit its login.');
    } catch {
      if (current(value) && detail.active && value.detail === detail) {
        closeEditor(value);
        value.select.value = '';
        message(value.listMessage, 'Unable to open this account. Refresh and try again.', true);
      }
    } finally {
      for (const record of Array.isArray(data) ? data : [data]) wipe(record);
      data = null;
      cancelScope(detail);
      if (value.detail === detail) value.detail = null;
    }
  }

  function mountPage() {
    if (destroyed || route() !== ROUTE || !currentUserId) { disposePage(); return; }
    if (current(page)) return;
    disposePage();
    const content = root.querySelector('.content');
    const heading = content?.querySelector(':scope > .page-heading');
    if (!content || !heading) return;
    const mount = document.createElement('section');
    mount.className = 'personal-logins-vault';
    mount.innerHTML = `<section class="personal-login-add-panel"><div class="personal-login-heading"><div><h2>Add Personal Account</h2><p>Save a personal website and login. These accounts are private to your Arctos login.</p></div></div>
      <form class="personal-login-add-form" data-personal-login-add autocomplete="off">${fieldsMarkup()}<div class="personal-login-add-actions personal-login-wide"><div class="personal-login-message" data-add-message role="status" aria-live="polite"></div><button type="submit" class="btn primary">Save Login</button></div></form></section>
      <section class="personal-login-saved-panel"><div class="personal-login-heading"><div><h2>Saved Personal Accounts</h2><p>Select an account to view or edit its information.</p></div><small data-personal-login-count></small></div>
      <div class="personal-login-select-row"><select data-personal-login-select aria-label="Saved Personal Accounts"><option value="">Loading saved accounts…</option></select><button type="button" class="btn secondary" data-personal-login-refresh>Refresh</button></div>
      <div class="personal-login-message" data-list-message role="status" aria-live="polite"></div></section>`;
    Array.from(content.children).forEach(child => { if (child !== heading) child.remove(); });
    content.append(mount);
    const value = { ...scope(), mount, userId: currentUserId, listVersion: 0, rows: [], detail: null, editor: null,
      addForm: mount.querySelector('[data-personal-login-add]'), select: mount.querySelector('[data-personal-login-select]'), refresh: mount.querySelector('[data-personal-login-refresh]'),
      count: mount.querySelector('[data-personal-login-count]'), listMessage: mount.querySelector('[data-list-message]') };
    page = value;
    wireShowPassword(value.addForm);
    value.addForm.addEventListener('submit', async event => {
      event.preventDefault();
      if (!current(value)) return;
      const status = mount.querySelector('[data-add-message]');
      const args = payload(value.addForm, null, status);
      if (!args) return;
      busy(value.addForm, true);
      message(status, 'Saving…');
      try {
        await request(value, 'save_my_personal_account_login', args, true);
        if (!current(value)) return;
        clearForm(value.addForm);
        message(status, 'Personal account saved.');
        await loadAccounts(value);
      } catch {
        if (current(value)) message(status, 'Unable to save this account. Please try again.', true);
      } finally {
        if (current(value)) busy(value.addForm, false);
      }
    });
    value.select.addEventListener('change', () => void openAccount(value));
    value.refresh.addEventListener('click', () => {
      cancelScope(value.detail);
      value.detail = null;
      void loadAccounts(value);
    });
    void loadAccounts(value);
  }

  const onRoute = () => { disposePage(); queueMicrotask(mountPage); };
  // Some workspace routes finish after an unsaved client dialog is dismissed.
  // Their render happens after hashchange without another location event.
  const onRendered = () => { if (page && !current(page)) disposePage(); queueMicrotask(mountPage); };
  const onShow = () => queueMicrotask(mountPage);
  const onVisibility = () => {
    if (document.visibilityState !== 'hidden') return;
    for (const form of [page?.addForm, page?.editor?.form]) {
      if (!form) continue;
      form.elements.login_password.type = 'password';
      const button = form.querySelector('[data-show-password]');
      button.textContent = 'Show'; button.setAttribute('aria-pressed', 'false');
    }
  };
  const subscription = client.auth.onAuthStateChange((event, session) => {
    authGeneration++;
    const next = String(session?.user?.id || '');
    if (event === 'SIGNED_OUT' || next !== currentUserId) {
      disposePage();
      currentUserId = next;
      queueMicrotask(mountPage);
    }
  }).data?.subscription;
  window.addEventListener('hashchange', onRoute);
  window.addEventListener('arctos:route-rendered', onRendered);
  window.addEventListener('pagehide', disposePage);
  window.addEventListener('pageshow', onShow);
  document.addEventListener('visibilitychange', onVisibility);
  if (!currentUserId) {
    const generation = authGeneration;
    void client.auth.getSession().then(({ data }) => {
      if (destroyed || authGeneration !== generation) return;
      currentUserId = String(data?.session?.user?.id || '');
      mountPage();
    }).catch(() => {});
  }
  mountPage();
  const destroy = () => {
    destroyed = true;
    disposePage();
    subscription?.unsubscribe();
    window.removeEventListener('hashchange', onRoute);
    window.removeEventListener('arctos:route-rendered', onRendered);
    window.removeEventListener('pagehide', disposePage);
    window.removeEventListener('pageshow', onShow);
    document.removeEventListener('visibilitychange', onVisibility);
    installations.delete(root);
  };
  installations.set(root, destroy);
  return destroy;
}
