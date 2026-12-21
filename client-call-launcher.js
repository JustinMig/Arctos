import { withTimeout } from './auth-flow.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const changed = () => new Error('Your CRM session or selected client changed. Close this window and try again.');

export function normalizeCallPhone(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\+?[\d.\s()-]+$/.test(text)) return '';
  const digits = text.replace(/\D/g, '');
  if (!text.startsWith('+') && digits.length === 10) return '+1' + digits;
  return digits.length === 11 && digits.startsWith('1') ? '+' + digits : '';
}

// Use the RingCentral app only, with no automatic dial or device fallback.
export function callAppLink(phone) {
  const number = normalizeCallPhone(phone);
  if (!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(number)) throw new Error('Save a complete U.S. phone number for this client first.');
  return 'https://app.ringcentral.com/r/call?number=' + number.slice(1);
}

export function clientDialogId(dialog) {
  const saved = String(dialog?.dataset?.clientId || '');
  const texting = String(dialog?.dataset?.smsClientId || '');
  if (saved && texting && saved !== texting) return '';
  const id = saved || texting;
  return UUID.test(id) ? id : '';
}

export async function prepareClientCall(client, { clientId, ownerId, campaign = null, fetcher = globalThis.fetch, onSession }) {
  if (!UUID.test(clientId) || !UUID.test(ownerId)) throw changed();
  const result = await withTimeout(client.auth.getSession());
  const session = result.data?.session;
  if (result.error || session?.user?.id !== ownerId || session.user.is_anonymous || !session.access_token) throw changed();
  const checkedToken = session.access_token;
  onSession?.(checkedToken);
  const verified = await withTimeout(client.auth.getUser(checkedToken));
  if (verified.error || verified.data?.user?.id !== ownerId || verified.data.user.is_anonymous) throw changed();

  if (campaign && ![campaign.id, campaign.agentId, campaign.memberId].every(id => UUID.test(id))) throw changed();
  // Request a saved ID only. The server also sees duplicates, inactive
  // assignees and do-not-call holds hidden by viewer RLS.
  let target;
  try {
    const response = await withTimeout(fetcher('/api/ringcentral-sync', {
      method:'POST', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(11000),
      headers:{Authorization:'Bearer ' + checkedToken,'Content-Type':'application/json'},
      body:JSON.stringify({action:'phone_target', client_id:clientId})
    }));
    if (response.status !== 200 || response.redirected) throw changed();
    target = (await withTimeout(response.json())).client;
    if (target?.id !== clientId || !UUID.test(target.assigned_agent_id) ||
        typeof target.phone !== 'string' || !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(target.phone)) throw changed();
  } catch { throw new Error('Calling unavailable. Check the saved number, client assignment and calling restrictions.'); }
  // Read the saved number and explicit voice restrictions under this agency's
  // RLS session. SMS sender opt-outs do not establish voice permission.
  const [profileResult, clientResult, holds, group, member] = await withTimeout(Promise.all([
    client.from('profiles').select('id,active,role').eq('id', ownerId).maybeSingle(),
    client.from('clients').select('id,first_name,last_name,phone,assigned_agent_id,status').eq('id', clientId).maybeSingle(),
    client.from('campaign_members').select('id').eq('client_id', clientId).eq('contact_status', 'do_not_call').limit(1),
    campaign && client.from('campaigns').select('id,status,assigned_agent_id').eq('id', campaign.id).maybeSingle(),
    campaign && client.from('campaign_members').select('id,campaign_id,client_id,contact_status').eq('id', campaign.memberId).maybeSingle()
  ]));
  const profile = profileResult.data;
  const saved = clientResult.data;
  if (profileResult.error || profile?.id !== ownerId || profile.active !== true || !['owner','admin','agent'].includes(profile.role))
    throw new Error('This CRM account cannot place client calls. Sign in with an active account.');
  if (clientResult.error || saved?.id !== clientId ||
      saved.assigned_agent_id !== target.assigned_agent_id ||
      (!['owner', 'admin'].includes(profile.role) && saved.assigned_agent_id !== ownerId))
    throw new Error('This client is not available to your CRM account.');
  if (saved.status === 'deceased') throw new Error('Calling is unavailable for a client marked deceased.');
  if (!['active', 'inactive', 'prospect'].includes(saved.status))
    throw new Error('Unable to verify this client’s current status. Reopen the client record.');
  const phone = normalizeCallPhone(saved.phone);
  if (!phone) throw new Error('Save a complete U.S. phone number for this client first.');
  if (saved.status !== target.status || phone !== target.phone) throw changed();
  if (holds.error || !Array.isArray(holds.data)) throw new Error('Unable to verify calling restrictions. Try again.');
  if (holds.data.length) throw new Error('Do Not Call is recorded for this client.');
  if (campaign && (group.error || group.data?.id !== campaign.id || group.data.status !== 'active' ||
      group.data.assigned_agent_id !== campaign.agentId || saved.assigned_agent_id !== campaign.agentId ||
      member.error || member.data?.id !== campaign.memberId || member.data.campaign_id !== campaign.id ||
      member.data.client_id !== clientId || !member.data.contact_status || member.data.contact_status === 'do_not_call' ||
      phone !== campaign.phone)) throw new Error('The campaign or saved client changed. Refresh the campaign before calling.');
  // The shared line only permits an explicitly reconciled, exclusive owner.
  // Query the agency under the viewer's session. Returning no rows, multiple
  // rows or another client is a refusal, never permission to dial by suffix.
  let eligibility;
  try {
    eligibility = await withTimeout(client.rpc('shared_line_eligible_clients', {p_ids:[clientId]}));
  } catch {
    throw new Error('Unable to verify this client’s calling assignment. Try again.');
  }
  const grants = eligibility?.data;
  if (eligibility?.error || !Array.isArray(grants) || grants.length !== 1 ||
      grants[0]?.client_id !== clientId || Object.keys(grants[0]).length !== 1)
    throw new Error('This number is unavailable for calling on the shared line.');
  const latest = await withTimeout(client.auth.getSession());
  if (latest.error || latest.data?.session?.user?.id !== ownerId || latest.data.session.user.is_anonymous ||
      latest.data.session.access_token !== checkedToken) throw changed();
  return { clientId, ownerId, phone, name: [saved.first_name, saved.last_name].filter(Boolean).join(' ').trim() || 'Client' };
}

function installCallStyles(document) {
  if (document.getElementById('crm-client-call-styles')) return;
  const style = document.createElement('style');
  style.id = 'crm-client-call-styles';
  style.textContent = `
    .crm-client-call-launcher{border:1px solid #cad6dd;border-radius:16px;padding:20px;width:min(440px,calc(100vw - 32px));box-sizing:border-box;color:#253946;background:#fff}
    .crm-client-call-launcher::backdrop{background:rgba(12,25,36,.58)}
    .crm-client-call-launcher h2{margin:0 0 10px}.crm-client-call-launcher p{line-height:1.45}
    .crm-client-call-launcher [data-call-target]{font-weight:700;overflow-wrap:anywhere}
    .crm-client-call-options{display:grid;gap:10px;margin:16px 0}.crm-client-call-options[hidden]{display:none}
    .crm-client-call-options a{text-align:center;text-decoration:none}
    .crm-client-call-options a[aria-disabled="true"]{opacity:.55;cursor:default}
    .crm-client-call-footer{display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap}
    .crm-client-call-launcher [data-call-launch-status]{font-size:.86rem;min-height:2.5em}
  `;
  document.head.append(style);
}

export function createClientCallLauncher({ client, getUserId, document = globalThis.document, fetcher, now = Date.now }) {
  const recentLaunches = new Map();
  const currentWindows = new Map();
  const freshnessMs = 60000, duplicateMs = 10000;

  return function openClientCall(clientId, sourceDialog, campaign = null) {
    const ownerId = getUserId();
    if (!UUID.test(clientId) || !UUID.test(ownerId) || (!sourceDialog && !campaign)) return null;
    const key = ownerId + ':' + clientId + ':' + (campaign?.memberId || 'record');
    const existing = currentWindows.get(key);
    if (existing?.isConnected) { existing.focus(); return existing; }
    installCallStyles(document);
    const dialog = document.createElement('dialog');
    dialog.className = 'crm-client-call-launcher';
    dialog.dataset.clientId = clientId;
    dialog.setAttribute('aria-label', 'Call saved client');
    dialog.innerHTML = `<h2>Call Client</h2><p data-call-target>Checking the saved phone number…</p>
      <p data-call-line></p><div class="crm-client-call-options" hidden>
        <a class="btn primary" data-call-app="ringcentral">Call in RingCentral</a>
      </div><p role="status" aria-live="polite" data-call-launch-status></p>
      <div class="crm-client-call-footer"><button type="button" class="btn secondary" data-call-recheck>Refresh number</button>
        <button type="button" class="btn secondary" data-call-launch-close>Close</button></div>`;
    dialog.querySelector('[data-call-line]').textContent =
      'RingCentral uses the line selected in its app. Confirm extension 101 and the Arctos line before continuing.';
    const target = dialog.querySelector('[data-call-target]');
    const options = dialog.querySelector('.crm-client-call-options');
    const status = dialog.querySelector('[data-call-launch-status]');
    const refresh = dialog.querySelector('[data-call-recheck]');
    const anchor = options.querySelector('[data-call-app="ringcentral"]');
    let prepared = null, preparedAt = 0, sequence = 0, closed = false, expireTimer, token;
    const isCurrent = () => !closed && dialog.isConnected && dialog.open && dialog.dataset.clientId === clientId &&
      getUserId() === ownerId &&
      (!campaign || campaign.isCurrent()) &&
      (!sourceDialog || (sourceDialog.isConnected && sourceDialog.open && clientDialogId(sourceDialog) === clientId));
    const disableLinks = () => {
      anchor.removeAttribute('href'); anchor.setAttribute('aria-disabled', 'true');
    };
    const showError = message => {
      prepared = null; disableLinks(); options.hidden = true;
      target.textContent = 'Saved number unavailable.'; status.textContent = message;
    };
    const recheck = async () => {
      const request = ++sequence;
      prepared = null; disableLinks(); options.hidden = true; refresh.disabled = true;
      document.defaultView.clearTimeout(expireTimer);
      target.textContent = 'Checking the saved phone number…';
      status.textContent = '';
      try {
        if (!isCurrent()) throw changed();
        const result = await prepareClientCall(client, { clientId, ownerId, campaign, fetcher,
          onSession: value => { if (request === sequence) token = value; } });
        if (request !== sequence || !isCurrent()) throw changed();
        prepared = result; preparedAt = now();
        target.textContent = result.name + ' · ' + result.phone;
        anchor.href = callAppLink(result.phone);
        anchor.removeAttribute('aria-disabled');
        anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; anchor.referrerPolicy = 'no-referrer';
        options.hidden = false;
        status.textContent = 'Open RingCentral to place the call. Call Data shows records received from RingCentral.';
        expireTimer = document.defaultView.setTimeout(() => {
          if (isCurrent()) showError('Refresh the saved number before calling.');
          else disableLinks();
        }, freshnessMs);
      } catch {
        if (request === sequence && !closed && dialog.isConnected)
          showError('The saved number, calling restrictions or session changed or could not be verified.');
      } finally { if (request === sequence && !closed) refresh.disabled = false; }
    };
    // Keep handoffs on the checked primary click path, including keyboard activation.
    for (const type of ['auxclick', 'contextmenu', 'dragstart'])
      anchor.addEventListener(type, event => event.preventDefault());
    anchor.addEventListener('click', event => {
      if (!prepared || !isCurrent() || now() - preparedAt >= freshnessMs) {
        event.preventDefault(); showError('The saved number needs to be checked again. Refresh it before calling.'); return;
      }
      const expected = callAppLink(prepared.phone);
      if (!options.contains(anchor) || options.hidden || anchor.getAttribute('href') !== expected ||
          anchor.target !== '_blank' || anchor.rel !== 'noopener noreferrer' ||
          anchor.referrerPolicy !== 'no-referrer' || now() < preparedAt) {
        event.preventDefault(); showError('Refresh the saved number before calling.'); return;
      }
      const launchKey = ownerId + ':' + prepared.phone;
      const last = recentLaunches.get(launchKey);
      if (last !== undefined && now() - last < duplicateMs) {
        event.preventDefault(); status.textContent = 'The call app was just opened. Continue there, or wait a few seconds before trying again.'; return;
      }
      for (const [oldKey, time] of recentLaunches) if (now() - time >= duplicateMs) recentLaunches.delete(oldKey);
      recentLaunches.set(launchKey, now());
      status.textContent = 'Confirm extension 101 in RingCentral. Refresh Call Data afterward to retrieve the call result.';
      // Keep the current anchor for its normal browser action. Following a link
      // is not proof a call was connected, so it creates no synthetic history.
    });
    const invalidate = () => {
      sequence++;
      showError('Reopen this client before calling.');
      if (dialog.open) dialog.close();
    };
    const clientUpdate = event => {
      if (!event.detail?.client_id || event.detail.client_id === clientId) invalidate();
    };
    const sourceChanges = new document.defaultView.MutationObserver(() => {
      if (!isCurrent()) invalidate();
    });
    if (sourceDialog) {
      sourceChanges.observe(sourceDialog, {attributes:true, attributeFilter:['open','data-client-id','data-sms-client-id']});
      sourceDialog.addEventListener('close', invalidate);
    }
    document.defaultView.addEventListener('mig:client-updated', clientUpdate);
    document.defaultView.addEventListener('pagehide', invalidate);
    refresh.addEventListener('click', () => void recheck());
    dialog.querySelector('[data-call-launch-close]').onclick = () => dialog.close();
    dialog.addEventListener('cancel', event => { event.preventDefault(); dialog.close(); });
    let subscription;
    dialog.addEventListener('close', () => {
      closed = true; sequence++; prepared = null; disableLinks();
      subscription?.unsubscribe();
      sourceChanges.disconnect();
      sourceDialog?.removeEventListener('close', invalidate);
      document.defaultView.removeEventListener('mig:client-updated', clientUpdate);
      document.defaultView.removeEventListener('pagehide', invalidate);
      document.defaultView.clearTimeout(expireTimer);
      currentWindows.delete(key); dialog.remove();
    }, { once: true });
    document.body.append(dialog); currentWindows.set(key, dialog); dialog.showModal();
    // No SDK calls from an auth callback. Revoke the link synchronously.
    subscription = client.auth.onAuthStateChange((event,session) => {
      if (['SIGNED_OUT','TOKEN_REFRESHED','USER_UPDATED','PASSWORD_RECOVERY'].includes(event) ||
          session?.user?.id !== ownerId || session.user.is_anonymous ||
          (token && token !== session.access_token)) invalidate();
    }).data.subscription;
    void recheck();
    return dialog;
  };
}
