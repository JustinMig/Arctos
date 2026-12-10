import { setBrowserLink } from './external-file-opening.js';

export function ehealthShortcutMarkup() {
  return '<div data-ehealth-shortcut style="margin-top:14px;display:flex;align-items:center;gap:8px;flex-wrap:wrap"><a class="btn secondary" data-ehealth-link aria-disabled="true" tabindex="-1">eHealth ↗</a><small class="muted" data-ehealth-status role="status">Loading saved website…</small></div>';
}

export async function bindEhealthShortcut(root, client, userId) {
  const host = root.querySelector('[data-ehealth-shortcut]');
  if (!host) return;
  const link = host.querySelector('[data-ehealth-link]');
  const status = host.querySelector('[data-ehealth-status]');
  const unavailable = message => { if (host.isConnected) status.textContent = message; };
  if (!userId) { unavailable('Sign in to open your saved carrier website.'); return; }
  try {
    // The existing owner-only RLS policy remains in effect. Never request login details.
    const {data,error} = await client.from('carrier_credentials').select('site_url')
      .eq('owner_id', userId).ilike('carrier_name','ehealth').order('updated_at',{ascending:false}).limit(1).maybeSingle();
    if (!host.isConnected) return;
    if (error) { unavailable('Unable to load eHealth from Carriers.'); return; }
    let url;
    try { url = new URL(data?.site_url); } catch {}
    if (!url || !['https:','http:'].includes(url.protocol) || url.username || url.password) {
      unavailable('Add or update eHealth in Saved Carriers.'); return;
    }
    // A normal external link delegates browser handling to the operating system.
    // Do not force Safari or use an iframe.
    if (!setBrowserLink(link,url.href,{preferSafari:false})) return;
    link.removeAttribute('aria-disabled');
    link.removeAttribute('tabindex');
    status.textContent = '';
  } catch {
    unavailable('Unable to load eHealth from Carriers.');
  }
}
