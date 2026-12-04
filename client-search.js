import { esc } from './core.js';

// One search implementation for the client screen and appointment lookups.
// The view is SECURITY INVOKER: it uses the existing clients table permissions.
export const CLIENT_RESULT_FIELDS = 'id,first_name,last_name,phone,email,date_of_birth,county,state,products,status,created_at,updated_at,assigned_agent_id';
const sorts = new Set(['name', 'state', 'county', 'created_at']);
const ageDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', calendar: 'gregory', numberingSystem: 'latn',
  year: 'numeric', month: '2-digit', day: '2-digit'
});
/** Inclusive DOB bounds, recalculated per search, not stored as product tags.
 * T65 covers the whole current calendar year; 65+ means already 65 today.
 * Clients without a DOB do not match the database date comparisons.
 */
export function clientAgeBounds(filter, now = new Date()) {
  if (!['t65', '65plus'].includes(filter)) return null;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('The current date could not be determined. Check your device date and retry.');
  const parts = Object.fromEntries(ageDateFormatter.formatToParts(now).map(p => [p.type, p.value]));
  const year = Number(parts.year) - 65;
  if (filter === 't65') return { min: `${year}-01-01`, max: `${year}-12-31` };
  // Feb 29 today may map to a non-leap birth year. Clamp to Feb 28, not Mar 1.
  const lastDay = new Date(Date.UTC(year, Number(parts.month), 0)).getUTCDate();
  const day = String(Math.min(Number(parts.day), lastDay)).padStart(2, '0');
  return { min: null, max: `${year}-${parts.month}-${day}` };
}

export function normalizeClientSort(sortBy = 'name', sortDirection) {
  const key = sorts.has(sortBy) ? sortBy : 'name';
  const direction = ['asc', 'desc'].includes(sortDirection) ? sortDirection : key === 'created_at' ? 'desc' : 'asc';
  return { sortBy: key, sortDirection: direction };
}
export function clientSearchOrders(sortBy, sortDirection) {
  const sort = normalizeClientSort(sortBy, sortDirection);
  const ascending = sort.sortDirection === 'asc';
  const order = [];
  if (sort.sortBy === 'state') order.push(['state_sort', ascending], ['county_sort', true]);
  if (sort.sortBy === 'county') order.push(['county_sort', ascending], ['state_sort', true]);
  if (sort.sortBy === 'created_at') order.push(['created_at', ascending]);
  order.push(['last_name_sort', sort.sortBy === 'name' ? ascending : true]);
  order.push(['first_name_sort', sort.sortBy === 'name' ? ascending : true], ['id', true]);
  return order;
}
export function makeClientSearch(db, { now = () => new Date() } = {}) {
  return async function searchClients({ query = '', product = '', agent = '', birthYear = '', sortBy = 'name', sortDirection, limit = 50, cursor = null, showAll = false } = {}) {
    const pageSize = showAll ? 500 : Math.min(Math.max(Math.trunc(Number(limit)) || 50, 1), 50);
    const offsetValue = Number(cursor);
    const offset = Number.isSafeInteger(offsetValue) && offsetValue >= 0 ? offsetValue : 0;
    let q = db.from('client_search_results').select(CLIENT_RESULT_FIELDS);
    const term = String(query).replace(/[%_*]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (term) {
      const columns = ['full_name', 'first_name', 'last_name', 'phone', 'email', 'address1', 'city', 'county', 'state'];
      const digits = term.replace(/\D/g, '');
      const isPhoneLike = digits.length >= 3 && /^[\d\s()+.\-]+$/.test(term);

      if (isPhoneLike) {
        q = q.or(`phone.ilike.${JSON.stringify(`%${term}%`)},phone_digits.ilike.${JSON.stringify(`%${digits}%`)}`);
      } else {
        for (const token of term.split(' ').filter(Boolean)) {
          const pattern = JSON.stringify(`%${token}%`);
          q = q.or(columns.map(column => `${column}.ilike.${pattern}`).join(','));
        }
      }
    }
    const selectedProduct = String(product).trim().toLowerCase();
    if (selectedProduct !== 'deceased') q = q.neq('status','deceased');
    if (selectedProduct === 't65' || selectedProduct === '65plus') {
      const bounds = clientAgeBounds(selectedProduct, now());
      if (bounds.min) q = q.gte('date_of_birth', bounds.min);
      q = q.lte('date_of_birth', bounds.max);
    } else if (selectedProduct === 'deceased') q = q.eq('status', 'deceased');
    else if (selectedProduct) q = q.contains('products', [selectedProduct]);
    if (agent) q = q.eq('assigned_agent_id', agent);
    if (birthYear) {
      if (!/^\d{4}$/.test(String(birthYear))) throw new Error('Enter a four-digit birth year.');
      q = q.gte('date_of_birth', `${birthYear}-01-01`).lte('date_of_birth', `${birthYear}-12-31`);
    }
    for (const [column, ascending] of clientSearchOrders(sortBy, sortDirection)) {
      q = q.order(column, { ascending, nullsFirst: false });
    }
    const { data, error } = await q.range(offset, offset + pageSize);
    if (error) throw error;
    const rows = data || [];
    return { rows: rows.slice(0, pageSize), nextCursor: rows.length > pageSize ? String(offset + pageSize) : null };
  };
}
const optionMarkup = (items, current) => items.map(([value, label]) => `<option value="${esc(value)}"${String(value) === String(current) ? ' selected' : ''}>${esc(label)}</option>`).join('');
export function clientSearchMarkup(s,agents=[]) {
  return `  <div id="client-active-search">
  <section class="panel-card dark-card client-search-panel" aria-label="Client search">
    <form id="client-search" class="search-form">
      <label class="field query-field"><span>Search Clients</span><input name="query" autocomplete="off" value="${esc(s.query)}" placeholder="Search clients…" enterkeyhint="search"></label>
      <label class="field"><span>Product / Status</span><select name="product">${optionMarkup([['', 'All Products / Statuses'], ['medicare', 'Medicare'], ['life', 'Life'], ['retirement', 'Retirement'], ['t65', 'T65'], ['65plus', '65+']], String(s.product || '').toLowerCase())}</select></label>
      <label class="field"><span>Agent</span><select name="agent">${optionMarkup([['','All permitted agents'],...agents.map(a=>[a.id,a.full_name])],s.agent||'')}</select></label>
      <div class="search-actions"><button type="submit" class="btn primary">Search</button><button type="button" class="btn secondary" data-reset-search>Clear</button><button type="button" class="btn secondary" data-show-all>Show All Clients</button><button type="button" class="btn secondary" data-start-mass-text>Mass Text Clients</button></div>
    </form>
  </section>
  <section class="client-result-toolbar" aria-label="Sort client search results" data-client-result-toolbar${s.applied ? '' : ' hidden'}>
    <div class="client-sort-intro"><strong>Search results</strong></div>
    <label class="field"><span>Sort by</span><select name="sortBy" form="client-search" data-client-sort>${optionMarkup([['name','Client Name'],['state','State'],['county','County'],['created_at','Date Added']], s.sortBy || 'name')}</select></label>
    <label class="field"><span>Order</span><select name="sortDirection" form="client-search" data-client-sort-direction>${clientSortDirectionOptions(s.sortBy, s.sortDirection)}</select></label>
  </section>
  <div id="client-results" aria-live="polite"></div>
  </div>
  <section id="deceased-client-archive" class="client-deceased-archive" aria-label="Deceased clients" hidden>
    <header class="client-deceased-head"><div><h2>Deceased Clients</h2>
      <p>Archived client records remain intact, including coverage history, documents and files.</p></div>
      <button type="button" class="btn secondary" data-close-deceased>← Back to Client Search</button>
    </header>
    <div id="deceased-client-results" aria-live="polite"></div>
  </section>
  <section id="client-birthday-list" class="client-birthday-archive" aria-label="Birthdays this month" hidden>
    <header class="client-deceased-head"><div><h2 data-birthday-heading>Birthdays</h2>
      <p>Clients celebrating birthdays this month. Refreshes automatically when the month changes; deceased clients are excluded.</p></div>
      <button type="button" class="btn secondary" data-close-birthdays>← Back to Client Search</button>
    </header>
    <div class="client-birthday-tools"><button type="button" class="btn secondary" data-birthday-select>Choose Birthday Clients for Text</button><button type="button" class="btn primary" data-birthday-send hidden>Mass Text Selected (<span data-birthday-selected>0</span>)</button></div>
    <div id="client-birthday-results" aria-live="polite"></div>
  </section>
  <section id="client-turning-65" class="client-birthday-archive" aria-label="Turning 65" hidden>
    <header class="client-deceased-head"><div><h2>Turning 65</h2>
      <p>Clients appear three months before turning 65. You can remove them from this list one month after their birthday.</p></div>
      <button type="button" class="btn secondary" data-close-turning>← Back to Client Search</button></header>
    <div role="status"></div><div class="client-birthday-list" data-turning-results aria-live="polite"></div>
  </section>
  <section id="client-medicare-review-list" class="client-birthday-archive client-medicare-review-archive" aria-label="Completed Medicare reviews" hidden>
    <header class="client-deceased-head"><div><h2 data-medicare-review-heading>Medicare Reviews</h2>
      <p>Clients with the Medicare review checkbox checked on their Overview. The list and checkboxes start fresh each September 1.</p></div>
      <button type="button" class="btn secondary" data-close-medicare-reviews>← Back to Client Search</button>
    </header>
    <div id="client-medicare-review-results" aria-live="polite"></div>
  </section>`;
}
export function clientSortDirectionOptions(sortBy, sortDirection) {
  const sort = normalizeClientSort(sortBy, sortDirection);
  return optionMarkup(sort.sortBy === 'created_at' ? [['desc','Newest first'], ['asc','Oldest first']] : [['asc','A–Z'], ['desc','Z–A']], sort.sortDirection);
}
export function clientSortDescription(sortBy, sortDirection) {
  const sort = normalizeClientSort(sortBy, sortDirection);
  const label = { name: 'Client Name', state: 'State', county: 'County', created_at: 'Date Added' }[sort.sortBy];
  return `${label} • ${sort.sortBy === 'created_at' ? (sort.sortDirection === 'asc' ? 'oldest first' : 'newest first') : (sort.sortDirection === 'asc' ? 'A–Z' : 'Z–A')}`;
}
export function clientPhone(value) {
  const raw = String(value || '').trim();
  const digits = raw.replace(/\D/g, '');
  // Do not drop extensions or alter international phone numbers.
  if (/^[+\d\s().-]+$/.test(raw) && digits.length === 10) return `${digits.slice(0,3)}-${digits.slice(3,6)}-${digits.slice(6)}`;
  if (/^[+\d\s().-]+$/.test(raw) && digits.length === 11 && digits[0] === '1') return `1-${digits.slice(1,4)}-${digits.slice(4,7)}-${digits.slice(7)}`;
  return raw || 'Not entered';
}
const dateFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: '2-digit', day: '2-digit', year: 'numeric' });
const timeFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
export function clientAddedDate(value) {
  if (!value) return { date: 'Not recorded', time: '', iso: '' };
  // Date-only imports are calendar dates, not UTC instants.
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
    const d = new Date(`${value}T12:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0,10) !== value) return { date: 'Not recorded', time: '', iso: '' };
    return { date: `${String(value).slice(5,7)}/${String(value).slice(8,10)}/${String(value).slice(0,4)}`, time: '', iso: String(value) };
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? { date: 'Not recorded', time: '', iso: '' } : { date: dateFormatter.format(d), time: timeFormatter.format(d), iso: d.toISOString() };
}
export function clientProductsMarkup(client) {
  if (String(client.status || '').toLowerCase() === 'deceased' || client.product_deceased === true) return '<span class="client-product-tag is-deceased">Deceased</span>';
  const names = { medicare: 'Medicare', life: 'Life', retirement: 'Retirement', hospital_indemnity: 'Hospital Indemnity' };
  const products = Array.isArray(client.products) ? [...new Set(client.products.map(p => String(p).trim().toLowerCase()).filter(Boolean))] : [];
  return products.length ? products.map(p => `<span class="client-product-tag">${esc(names[p] || p.replaceAll('_', ' '))}</span>`).join('') : '<span class="client-result-missing">Not selected</span>';
}
export function clientResultContent(client) {
  const added = clientAddedDate(client.created_at);
  return `<span class="client-result-name"><span class="client-detail-label">Client</span><strong data-client-name>${esc([client.first_name,client.last_name].filter(Boolean).join(' ') || 'Client record')}</strong></span>
    <span class="client-result-cell"><span class="client-detail-label">County</span><span data-client-county>${esc(String(client.county || '').trim() || 'Not entered')}</span></span>
    <span class="client-result-cell"><span class="client-detail-label">State</span><span data-client-state>${esc(String(client.state || '').trim().toUpperCase() || 'Not entered')}</span></span>
    <span class="client-result-cell"><span class="client-detail-label">Phone</span><span data-client-phone>${esc(clientPhone(client.phone))}</span></span>
    <span class="client-result-cell"><span class="client-detail-label">Products / Status</span><span class="client-product-tags" data-client-products>${clientProductsMarkup(client)}</span></span>
    <span class="client-result-cell"><span class="client-detail-label">Date Added</span>${added.iso ? `<time data-client-added datetime="${esc(added.iso)}">${esc(added.date)}</time>` : '<span data-client-added>Not recorded</span>'}${added.time ? `<small class="client-added-time">${esc(added.time)}</small>` : ''}</span>
    <span class="client-result-arrow" aria-hidden="true">›</span>`;
}
export function clientResultMarkup(client) {
  return `<button type="button" class="client-result client-result-detailed" data-client-id="${esc(client.id)}" aria-haspopup="dialog">${clientResultContent(client)}</button>`;
}
export function clientResultsMarkup(s) {
  const status = `${s.error ? `<div class="notice error" role="alert">${esc(s.error)}</div>` : ''}${s.message ? `<p class="result-status">${esc(s.message)}</p>` : ''}`;
  if (!s.rows?.length) return status;
  return `${status}<div class="client-results-list client-results-detailed">${s.rows.map(clientResultMarkup).join('')}</div>${s.nextCursor ? `<button class="btn secondary" type="button" data-more${s.loading ? ' disabled' : ''}>${s.loading ? 'Loading…' : 'Load more'}</button>` : ''}`;
}
