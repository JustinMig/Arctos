import { esc } from './core.js';

const dayFormat = new Intl.DateTimeFormat('en-US', { timeZone:'UTC', year:'numeric', month:'short', day:'numeric' });
const dateLabel = value => dayFormat.format(new Date(value + 'T00:00:00Z'));

export function bindTurning65(root, db, openClient) {
  const search = root.querySelector('#client-active-search');
  const panel = root.querySelector('#client-turning-65');
  const results = panel.querySelector('[data-turning-results]');
  let generation = 0;

  async function refresh() {
    if (!panel.isConnected || panel.hidden) return;
    const token = ++generation;
    results.textContent = 'Loading clients…';
    try {
      const rows = [];
      const pageSize = 250;
      for (let offset = 0; ; offset += pageSize) {
        const {data, error} = await db.rpc('turning_65_clients').order('birthday').order('id').range(offset, offset + pageSize - 1);
        if (token !== generation || !panel.isConnected) return;
        if (error) throw error;
        rows.push(...data);
        if (data.length < pageSize) break;
      }
      results.innerHTML = rows.length ? rows.map(c => `<div class="client-birthday-row">
        <button type="button" class="client-birthday-client" data-turning-client="${esc(c.id)}">
          <span class="birthday-client-name"><strong>${esc([c.first_name,c.last_name].filter(Boolean).join(' ') || 'Client')}</strong>
          <small>65th birthday · ${dateLabel(c.birthday)}</small></span></button>
        ${c.can_remove ? `<button type="button" class="btn secondary" data-dismiss-turning="${esc(c.id)}" data-birthday="${esc(c.birthday)}">Remove from list</button>`
          : `<small>Removable ${dateLabel(c.removable_on)}</small>`}</div>`).join('') : '<p>No clients on the Turning 65 list.</p>';
    } catch (error) {
      if (token === generation) results.innerHTML = `<p role="alert">${esc(error.message || 'Could not load clients.')}</p><button type="button" class="btn secondary" data-turning-retry>Try again</button>`;
    }
  }

  search.addEventListener('click', event => {
    if (!event.target.closest('[data-open-turning]')) return;
    search.hidden = true;
    panel.hidden = false;
    panel.querySelector('[data-close-turning]').focus();
    void refresh();
  });
  panel.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-close-turning')) {
      generation++;
      panel.hidden = true;
      search.hidden = false;
      search.querySelector('[data-open-turning]')?.focus();
    } else if (button.dataset.turningClient) openClient(button.dataset.turningClient);
    else if (button.hasAttribute('data-turning-retry')) void refresh();
    else if (button.dataset.dismissTurning) {
      button.disabled = true;
      try {
        const {error} = await db.rpc('dismiss_turning_65_client', {p_id:button.dataset.dismissTurning, p_birthday:button.dataset.birthday});
        if (error) throw error;
        window.dispatchEvent(new Event('mig:turning-65-changed'));
        await refresh();
      } catch (error) {
        button.disabled = false;
        panel.querySelector('[role="status"]').textContent = error.message || 'Could not remove client from list.';
      }
    }
  });
  return refresh;
}
