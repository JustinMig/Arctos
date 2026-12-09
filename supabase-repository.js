import { supabase } from './supabase-client.js';
import { sameRecordFields } from './record-changes.js';
export { supabase } from './supabase-client.js';

const clean = v => v === '' || v === undefined ? null : v;
const money = v => v === '' || v === undefined || v === null ? null : Number(v);
/* The 302 original M&M company contacts are stored in Arctos.company_contacts.
   Cache per authenticated user for a few minutes so every keystroke does not
   repeat the full directory query, while preserving subsequent edits. */
let companyContactCache = { ownerId: null, refreshedAt: 0, rows: [] };
const contactLines = value => String(value ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const contactDigitSearch = value => String(value ?? '').replace(/\D/g, '');

const one = async query => { const { data, error } = await query.maybeSingle(); if (error) throw error; return data; };
async function saveOne(table, clientId, existingId, payload) {
  const body = { ...payload, client_id: clientId };
  if (existingId) { const { data, error } = await supabase.from(table).update(body).eq('id', existingId).select().single(); if (error) throw error; return data; }
  const { data, error } = await supabase.from(table).insert(body).select().single(); if (error) throw error; return data;
}
async function sensitiveGet(clientId) {
  const { data, error } = await supabase.functions.invoke('client-sensitive', { body: { action: 'get', client_id: clientId } });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data?.sensitive || null;
}
async function saveEncryptedLicense(clientId, licenseNumber) {
  const current = await sensitiveGet(clientId) || {};
  const next = {
    ssn: current.ssn || '',
    medicare_number: current.medicare_number || '',
    medicaid_number: current.medicaid_number || '',
    drivers_license_number: String(licenseNumber || '').trim()
  };
  const { data, error } = await supabase.functions.invoke('client-sensitive', { body: { action: 'save', client_id: clientId, sensitive: next } });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
}

export const mhRepository = {
  connected: true,
  agents: [],
  user: null,
  profile: null,
  lastSavedClientId: null,
  lastSaveWasInsert: false,
  async initialize() {
    const { data: { session } } = await supabase.auth.getSession();
    this.user = session?.user || null;
    if (!this.user) return false;
    // Run the independent profile and agent reads concurrently.
    const [profile, agents] = await Promise.all([
      one(supabase.from('profiles').select('id,full_name,role,active').eq('id', this.user.id)),
      supabase.from('profiles').select('id,full_name,role,active').eq('active', true).order('full_name')
    ]);
    this.profile = profile;
    if (!this.profile?.active) throw new Error('This CRM account is inactive. Contact your administrator.');
    if (agents.error) throw agents.error;
    this.agents.splice(0, this.agents.length, ...(agents.data || []));
    return true;
  },
  async signIn(email, password) { const { data, error } = await supabase.auth.signInWithPassword({ email, password }); if (error) throw error; return data; },
  async signOut() { await supabase.auth.signOut(); location.reload(); },
  async listUsers() {
    const { data, error } = await supabase.from('profiles').select('id,full_name,role,active,created_at').order('full_name');
    if (error) throw error;
    return data || [];
  },
  async inviteUser({ full_name, email }) {
    const { data, error } = await supabase.functions.invoke('admin-invite-user', { body: { full_name, email, role: 'admin' } });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    const users = await this.listUsers();
    this.agents.splice(0, this.agents.length, ...users.filter(user => user.active));
    return data;
  },
  async setUserActive(userId, active) {
    const { data, error } = await supabase.functions.invoke('admin-user-access', { body: { user_id: userId, active: !!active } });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    const users = await this.listUsers();
    this.agents.splice(0, this.agents.length, ...users.filter(user => user.active));
    return data;
  },

  async searchClients({ query = '', product = '', agent = '', birthYear = '', limit = 50 }) {
    let q = supabase.from('clients').select('id,first_name,last_name,phone,email,date_of_birth,products,assigned_agent_id,updated_at').order('last_name').order('first_name').limit(limit);
    if (query) {
      const term = query.replace(/[,%]/g, ' ').trim();
      q = q.or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,phone.ilike.%${term}%,email.ilike.%${term}%,address1.ilike.%${term}%,city.ilike.%${term}%`);
    }
    if (product) q = q.contains('products', [product.toLowerCase()]);
    if (agent) q = q.eq('assigned_agent_id', agent);
    if (birthYear) q = q.gte('date_of_birth', `${birthYear}-01-01`).lte('date_of_birth', `${birthYear}-12-31`);
    const { data, error } = await q; if (error) throw error;
    return { rows: data || [], nextCursor: null };
  },

  async getCalendarClientSummaries(ids) {
    const clients = [];
    for (let start = 0; start < ids.length; start += 75) {
      const { data, error } = await supabase.from('clients')
        .select('id,first_name,last_name,phone,email').in('id', ids.slice(start, start + 75));
      if (error) throw error;
      clients.push(...(data || []));
    }
    return clients;
  },

  async getClient(id) {
    const [client, medicare, health, life, retirement] = await Promise.all([
      one(supabase.from('clients').select('*').eq('id', id)),
      one(supabase.from('medicare_details').select('*').eq('client_id', id)),
      one(supabase.from('health_plans').select('*').eq('client_id', id).order('created_at', { ascending: false }).limit(1)),
      one(supabase.from('life_policies').select('*').eq('client_id', id).order('created_at', { ascending: false }).limit(1)),
      one(supabase.from('retirement_accounts').select('*').eq('client_id', id).order('created_at', { ascending: false }).limit(1))
    ]);
    if (!client) return null;
    const p = client.products || [];
    return {
      ...client, address: client.address1 || '', zip: client.zip_code || '', spouse: client.spouse || '', notes: client.notes || '',
      _saved_sections: { medicare, health, retirement },
      license_number: client.drivers_license_number || '', license_expiration: client.drivers_license_expiration || '', license_state: client.drivers_license_state || '',
      product_medicare: p.includes('medicare'), product_life: p.includes('life'), product_retirement: p.includes('retirement'),
      part_a_date: medicare?.part_a_date || '', part_b_date: medicare?.part_b_date || '', medicaid_level: medicare?.medicaid_level || '', medicaid_number: medicare?.medicaid_number || '', sunfire_code: medicare?.sunfire_code || '', medicare_notes: medicare?.notes || '', _medicare_id: medicare?.client_id || null,
      health_carrier: health?.carrier || '', health_plan_id: health?.plan_id || '', health_member_id: health?.member_id || '', health_effective_date: health?.effective_date || '', health_premium: health?.premium ?? '', health_plan_type: health?.plan_type || '', _health_id: health?.id || null,
      life_carrier: life?.carrier || '', life_product: life?.product || life?.policy_type || '', life_policy_number: life?.policy_number || '', life_face_amount: life?.face_amount ?? '', life_premium: life?.premium ?? '', life_frequency: life?.premium_mode || '', life_effective_date: life?.effective_date || '', life_notes: life?.notes || '', _life_id: life?.id || null,
      retirement_carrier: retirement?.carrier || '', retirement_product: retirement?.product || '', retirement_contract: retirement?.contract_number || '', retirement_effective_date: retirement?.effective_date || '', retirement_contribution: retirement?.contribution_amount ?? '', retirement_value: retirement?.account_value ?? '', retirement_notes: retirement?.notes || '', _retirement_id: retirement?.id || null
    };
  },

  async saveClient(record, options = {}) {
    const deceased = record.deceased === true;
    const products = deceased ? [] : ['medicare','life','retirement'].filter(k => record[`product_${k}`]);
    const originalStatus = String(record.status || 'active').toLowerCase();
    const status = deceased ? 'deceased' : originalStatus === 'deceased' ? 'active'
      : ['active','inactive','prospect'].includes(originalStatus) ? originalStatus : 'active';
    const clientPayload = {
      status,
      old_plan_carrier: clean(record.old_plan_carrier), old_plan_id: clean(record.old_plan_id), old_plan_member_id: clean(record.old_plan_member_id), old_plan_year: clean(record.old_plan_year),
      assigned_agent_id: clean(record.assigned_agent_id) || this.user?.id || null,
      first_name: record.first_name?.trim(), last_name: record.last_name?.trim(), date_of_birth: clean(record.date_of_birth), gender: clean(record.gender), state_born_in: clean(record.state_born_in),
      email: clean(record.email), phone: clean(record.phone), address1: clean(record.address), city: clean(record.city), county: clean(record.county), state: clean(record.state), zip_code: clean(record.zip),
      drivers_license_number: null, drivers_license_expiration: clean(record.license_expiration), drivers_license_state: clean(record.license_state), spouse: clean(record.spouse), products, notes: clean(record.notes)
    };
    if (products.includes('medicare')) clientPayload.needs_aep_medicare_review = false;
    else if (typeof record.needs_aep_medicare_review === 'boolean') clientPayload.needs_aep_medicare_review = record.needs_aep_medicare_review;
    // These belong to the same client row. Save them in the version-checked
    // write instead of two additional sequential updates by the enhancers.
    for (const key of ['height_feet','height_inches','weight_lbs','smoker','veteran','doctors_section_notes'])
      if (key in record) clientPayload[key] = clean(record[key]);

    this.lastSavedClientId = null;
    this.lastSaveWasInsert = false;
    let client;
    if (record.id) {
      let query = supabase.from('clients').update(clientPayload).eq('id', record.id);
      if (options?.expectedVersion) query = query.eq('updated_at', options.expectedVersion);
      const { data, error } = await query.select().maybeSingle();
      if (error) throw error;
      if (!data) throw new Error('This client was changed in another session. Close and reopen the client before saving so newer information is not overwritten.');
      client = data;
    } else {
      const insertPayload = clientPayload;
      const { data, error } = await supabase.from('clients').insert(insertPayload).select().single();
      if (error) throw error;
      client = data;
      this.lastSaveWasInsert = true;
    }
    this.lastSavedClientId = client.id;

    if ('license_number' in record && !options.skipUnchangedLicense &&
      (record.id || String(record.license_number || '').trim())) await saveEncryptedLicense(client.id, record.license_number);

    const previous = record._saved_sections || {};
    const medicarePayload = { client_id: client.id, part_a_date: clean(record.part_a_date), part_b_date: clean(record.part_b_date), medicaid_level: clean(record.medicaid_level), medicaid_number: clean(record.medicaid_number), sunfire_code: clean(record.sunfire_code), notes: clean(record.medicare_notes) };
    if (!sameRecordFields(medicarePayload, previous.medicare)) {
      const { error: medErr } = await supabase.from('medicare_details').upsert(medicarePayload, { onConflict: 'client_id' });
      if (medErr) throw medErr;
    }

    let health = null;
    let retirement = null;
    if (record.health_carrier || record.health_plan_id || record.health_member_id || record.health_effective_date || record.health_premium || record.health_plan_type) {
      const payload = { carrier: clean(record.health_carrier), plan_id: clean(record.health_plan_id), member_id: clean(record.health_member_id), plan_type: clean(record.health_plan_type), effective_date: clean(record.health_effective_date), premium: money(record.health_premium), status: 'active' };
      health = previous.health?.id === record._health_id && sameRecordFields(payload, previous.health)
        ? previous.health : await saveOne('health_plans', client.id, record._health_id, payload);
    }
    if (record.life_carrier || record.life_product || record.life_policy_number || record.life_face_amount || record.life_premium) {
      await saveOne('life_policies', client.id, record._life_id, { carrier: clean(record.life_carrier), product: clean(record.life_product), policy_number: clean(record.life_policy_number), policy_type: clean(record.life_product), face_amount: money(record.life_face_amount), premium: money(record.life_premium), premium_mode: clean(record.life_frequency), effective_date: clean(record.life_effective_date), notes: clean(record.life_notes), status: 'active' });
    }
    if (record.retirement_carrier || record.retirement_product || record.retirement_contract || record.retirement_contribution || record.retirement_value) {
      const payload = { carrier: clean(record.retirement_carrier), product: clean(record.retirement_product), contract_number: clean(record.retirement_contract), contribution_amount: money(record.retirement_contribution), account_value: money(record.retirement_value), effective_date: clean(record.retirement_effective_date), notes: clean(record.retirement_notes), status: 'active' };
      retirement = previous.retirement?.id === record._retirement_id && sameRecordFields(payload, previous.retirement)
        ? previous.retirement : await saveOne('retirement_accounts', client.id, record._retirement_id, payload);
    }

    return {
      ...record,
      ...client,
      id: client.id,
      _saved_sections: { medicare:medicarePayload, health:health || previous.health, retirement:retirement || previous.retirement },
      license_number: record.license_number ?? '',
      address: client.address1 || record.address || '',
      zip: client.zip_code || record.zip || '',
      product_medicare: products.includes('medicare'),
      product_life: products.includes('life'),
      product_retirement: products.includes('retirement'),
      _health_id: health?.id || record._health_id || null,
      _retirement_id: retirement?.id || record._retirement_id || null,
      retirement_value: retirement?.account_value ?? record.retirement_value ?? ''
    };
  },

  async listEvents({ start, end, includeToday = false, includeReschedule = false }) {
    let q = supabase.from('appointments').select('*').gte('event_date', start).lte('event_date', end).order('event_date').order('start_time');
    const { data, error } = await q;
    if (error) throw error;
    let rows = data || [];
    if (includeToday || includeReschedule) {
      const today = new Date();
      const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
      const filters = [];
      if (includeToday) filters.push(`event_date.eq.${todayKey}`);
      if (includeReschedule) filters.push('status.eq.needs_reschedule');
      if (filters.length) {
        const { data: extra, error: extraError } = await supabase.from('appointments').select('*').or(filters.join(',')).order('event_date').order('start_time');
        if (extraError) throw extraError;
        const seen = new Set(rows.map(row => row.id));
        for (const row of extra || []) if (!seen.has(row.id)) { seen.add(row.id); rows.push(row); }
      }
    }
    return rows;
  },
  async saveEvent(value) {
    const payload = { client_id: clean(value.client_id), assigned_agent_id: clean(value.assigned_agent_id) || this.user?.id || null, title: value.title?.trim() || `Appointment: ${value.person_name || 'Client'}`, event_type: value.event_type || 'appointment', event_date: value.event_date, start_time: clean(value.start_time), end_time: clean(value.end_time), notes: clean(value.notes), status: value.status || 'scheduled' };
    if (value.event_id) { const { data, error } = await supabase.from('appointments').update(payload).eq('id', value.event_id).select().single(); if (error) throw error; return data; }
    const { data, error } = await supabase.from('appointments').insert(payload).select().single(); if (error) throw error; return data;
  },

  async listNotes() { const { data, error } = await supabase.from('client_notes').select('*').order('created_at', { ascending: false }).limit(100); if (error) throw error; return data || []; },
  async saveNote(value) { const body = { client_id: clean(value.client_id), author_id: this.user?.id, title: value.title || 'Note', body: value.body || value.notes || '', pinned: !!value.pinned }; const { data, error } = value.id ? await supabase.from('client_notes').update(body).eq('id', value.id).select().single() : await supabase.from('client_notes').insert(body).select().single(); if (error) throw error; return data; },
  async searchContacts(request = {}) {
    const query = typeof request === 'string' ? request : request?.query ?? '';
    const limit = Math.max(1, Math.min(250, Number(typeof request === 'string' ? 50 : request?.limit ?? 50) || 50));
    const ownerId = this.user?.id || '';
    if (!ownerId || !this.profile?.active) throw new Error('Sign in with an active CRM account to view company contacts.');
    if (companyContactCache.ownerId !== ownerId || Date.now() - companyContactCache.refreshedAt > 5 * 60_000) {
      // Full 302-company directory is small; local filtering supports phone,
      // fax, email, and notes as well as company name. RLS checks all rows.
      const { data, error } = await supabase.from('company_contacts')
        .select('id,company,department,phone,fax,email,website,notes')
        .order('company',{ascending:true}).limit(1000);
      if (error) throw error;
      companyContactCache = {ownerId,refreshedAt:Date.now(),rows:(data || []).map(row=>({
        id:row.id, company:row.company || '',department:row.department || '',
        phones:contactLines(row.phone),faxes:contactLines(row.fax),
        emails:contactLines(row.email),notes:contactLines(row.notes),
        website:row.website || ''
      }))};
    }
    const needle = String(query).trim().toLocaleLowerCase('en-US').slice(0,160);
    const words = needle.split(/\s+/).filter(Boolean);
    const digits = contactDigitSearch(needle);
    return companyContactCache.rows.filter(row => {
      if (!words.length) return true;
      const searchable = [row.company,row.department,...row.phones,...row.faxes,...row.emails,...row.notes,row.website].join(' ').toLocaleLowerCase('en-US');
      if (words.every(word=>searchable.includes(word))) return true;
      return digits.length>=3 && [ ...row.phones,...row.faxes ].some(phone=>contactDigitSearch(phone).includes(digits));
    }).slice(0,limit);
  },
  async commissions({ agent } = {}) {
    let q = supabase.from('commissions').select('*').order('earned_date', { ascending: false }).limit(500);
    if (agent) q = q.eq('agent_id', agent);
    const { data, error } = await q;
    if (error) throw error;
    const rows = data || [];
    return { rows, total: rows.reduce((sum, row) => sum + Number(row.amount || 0), 0) };
  },
  async listBuildCharts() {
    const { listBuildCharts } = await import('./build-charts.js?v=american-amicable-2026-1');
    return listBuildCharts();
  },
  async getBuildChart(criteria = {}) {
    const { lookupBuildChart } = await import('./build-charts.js');
    return lookupBuildChart(criteria);
  }
};
