import { setBrowserLink } from './external-file-opening.js';

export function ehealthShortcutMarkup() {
  const buttonStyle = 'style="box-sizing:border-box;width:100%;min-width:0;min-height:44px;height:100%;padding:9px 3px;text-align:center;font-size:clamp(11px,3.2vw,13px);overflow-wrap:anywhere"';
  return '<div data-ehealth-shortcut style="margin-top:14px;width:100%"><div data-medicare-shortcut-row style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;align-items:stretch;width:100%"><a class="btn secondary" '+buttonStyle+' data-ehealth-link aria-disabled="true" tabindex="-1">eHealth ↗</a><a class="btn secondary" '+buttonStyle+' data-sunfire-link aria-disabled="true" tabindex="-1">SunFire ↗</a><a class="btn secondary" '+buttonStyle+' data-medicare-gov-link href="https://www.medicare.gov/" target="_blank" rel="external noopener noreferrer" referrerpolicy="no-referrer">Medicare.gov ↗</a></div><small class="muted" data-ehealth-status role="status">Loading eHealth…</small><small class="muted" data-sunfire-status role="status">Loading SunFire…</small></div>';
}

export async function bindEhealthShortcut(root, client, userId) {
  const host = root.querySelector('[data-ehealth-shortcut]');
  if (!host) return;
  async function bindCarrier(key, label) {
    const link = host.querySelector('[data-'+key+'-link]');
    const status = host.querySelector('[data-'+key+'-status]');
    const unavailable = message => { if (host.isConnected) status.textContent = message; };
    if (!userId) { unavailable('Sign in to open '+label+'.'); return; }
    try {
      // The existing owner-only RLS policy remains in effect. Never request login details.
      const {data,error} = await client.from('carrier_credentials').select('site_url')
        .eq('owner_id', userId).ilike('carrier_name',key).order('updated_at',{ascending:false}).limit(1).maybeSingle();
      if (!host.isConnected) return;
      if (error) { unavailable('Unable to load '+label+' from Carriers.'); return; }
      let url;
      try { url = new URL(data?.site_url); } catch {}
      if (!url || !['https:','http:'].includes(url.protocol) || url.username || url.password) {
        unavailable('Add or update '+label+' in Saved Carriers.'); return;
      }
      // A normal external link delegates browser handling to the operating system.
      if (!setBrowserLink(link,url.href,{preferSafari:false})) return;
      link.removeAttribute('aria-disabled');
      link.removeAttribute('tabindex');
      status.textContent = '';
      status.hidden = true;
    } catch {
      unavailable('Unable to load '+label+' from Carriers.');
    }
  }
  await Promise.all([bindCarrier('ehealth','eHealth'),bindCarrier('sunfire','SunFire')]);
}
