import { esc } from './core.js';

const labels = { once:'One time', weekly:'Weekly', biweekly:'Every 2 weeks', monthly:'Monthly' };
const fmtMoney = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' });
const money = cents => fmtMoney.format(cents / 100);
const centralDate = new Intl.DateTimeFormat('en-CA', { timeZone:'America/Chicago', year:'numeric', month:'2-digit', day:'2-digit' });
const today = () => centralDate.format(new Date());
const monthName = new Intl.DateTimeFormat('en-US', { month:'long', year:'numeric', timeZone:'UTC' });
const columns = 'id,name,amount_cents,first_due,frequency,revision,paid_months,paid_dates';
const DAY = 86400000;

export function dueDates(bill, month) {
  if (bill.frequency === 'once') return bill.first_due.slice(0,7) === month ? [bill.first_due] : [];
  const start = Date.parse(bill.first_due + 'T00:00:00Z');
  const first = Date.parse(month + '-01T00:00:00Z');
  const next = new Date(first);
  next.setUTCMonth(next.getUTCMonth() + 1);
  if (start >= next) return [];
  const asDay = timestamp => new Date(timestamp).toISOString().slice(0,10);
  if (bill.frequency === 'monthly') {
    const lastDay = new Date(next - DAY).getUTCDate();
    const day = Math.min(lastDay, new Date(start).getUTCDate());
    return [asDay(first + (day - 1) * DAY)];
  }
  const interval = (bill.frequency === 'weekly' ? 7 : 14) * DAY;
  const dates = [];
  for (let t = start + Math.max(0, Math.ceil((first-start)/interval))*interval; t < next; t += interval) dates.push(asDay(t));
  return dates;
}

function isPaid(bill, date) {
  return bill.paid_dates.includes(date) || bill.paid_months.includes(date.slice(0,7));
}

function paymentUpdate(bill, date, checked) {
  const month = date.slice(0,7);
  const dates = new Set(bill.paid_dates);
  if (bill.paid_months.includes(month)) {
    for (const due of dueDates(bill, month)) dates.add(due);
  }
  if (checked) dates.add(date);
  else dates.delete(date);
  return {paid_dates: [...dates].sort(), paid_months: bill.paid_months.filter(value => value !== month)};
}

export function dashboardBills(db, dialogs) {
  let card, list, bills, pending, lastRead = 0;
  let error = '';
  const saving = new Set();
  function draw() {
    const month = today().slice(0,7);
    const monthText = monthName.format(new Date(month+'-01T00:00:00Z'));
    const rows = (bills || []).map(bill => ({bill, dates:dueDates(bill, month)}));
    const total = rows.reduce((sum,{bill,dates})=>sum+bill.amount_cents*dates.length,0);
    const paid = rows.reduce((sum, {bill, dates}) =>
      sum + bill.amount_cents * dates.filter(date => isPaid(bill, date)).length, 0);
    if (card?.isConnected) {
      card.querySelector('strong').textContent = bills && !error ? money(total-paid) : '—';
      card.querySelector('small').textContent = error ? 'Open to retry' : monthText+' remaining';
    }
    if (!list?.node.isConnected) return;
    list.error(error);
    const summary = list.node.querySelector('[data-bills-summary]');
    summary.textContent = bills && !error ? monthText+' · '+money(paid)+' paid · '+money(total-paid)+' remaining' : '';
    const host = list.node.querySelector('[data-bills-list]');
    if (error) { host.innerHTML='<button class="btn secondary" data-bills-retry>Retry</button>'; return; }
    if (!bills) {host.textContent='Loading bills…';return;}
    const visibleRows = rows.filter(({bill,dates}) => bill.frequency !== 'once' || dates.length || bill.first_due.slice(0,7) > month);
    host.innerHTML = visibleRows.flatMap(({bill,dates}) => (dates.length ? dates : [null]).map(date => `<article class="bill-row"><div><strong>${esc(bill.name)}</strong>
      <small>${money(bill.amount_cents)} · ${labels[bill.frequency]} · ${date ? 'Due '+esc(date) : 'Starts '+esc(bill.first_due)}</small>
      ${date ? '' : '<small>No payment due this month</small>'}</div>
      ${date ? `<label><input type="checkbox" data-paid-bill="${esc(bill.id)}" data-date-due="${date}" ${isPaid(bill,date) ? 'checked' : ''} ${saving.has(bill.id) ? 'disabled' : ''}> Paid</label>` : ''}
      <button class="btn secondary" data-edit-bill="${esc(bill.id)}">Edit bill</button><button class="btn secondary" data-delete-bill="${esc(bill.id)}">Delete bill</button></article>`)).join('') || '<p>No bills to show.</p>';
  }

  async function read() {
    if (pending) return pending;
    pending = (async()=>{
      const all = [];
      const size = 500;
      try {
        for (let offset=0;;offset+=size) {
          const result = await db.from('dashboard_bills').select(columns).order('name').order('id').range(offset,offset+size-1);
          if (result.error) throw result.error;
          all.push(...result.data);
          if(result.data.length<size) break;
        }
        bills=all;error='';lastRead=Date.now();
      } catch(e) {error=e.message || 'Bills could not be loaded.';}
      draw();
    })();
    try { await pending; } finally { pending=null; }
  }

  async function afterWrite() {
    if (pending) await pending;
    await read();
  }
  function edit(bill) {
    const id = bill?.id || crypto.randomUUID();
    const editor = dialogs.open({title:bill?'Edit bill':'Add bill',body:`<form class="form-grid">
      <label class="field"><span>Bill name</span><input name="name" required maxlength="160" value="${esc(bill?.name || '')}"></label>
      <label class="field"><span>Amount per payment ($)</span><input type="number" name="amount" min="0.01" max="21474836.47" step="0.01" required value="${bill?(bill.amount_cents/100).toFixed(2):''}"></label>
      <label class="field"><span>Due date</span><input type="date" name="first_due" required value="${esc(bill?.first_due || today())}"></label>
      <label class="field"><span>Repeat</span><select name="frequency">${Object.entries(labels).map(([key,label])=>`<option value="${key}" ${key===(bill?.frequency || 'monthly')?'selected':''}>${label}</option>`).join('')}</select></label></form>`,
      footer:'<button class="btn primary" data-save="close">Save bill</button>',
      onSave:async form=>{
        const data=new FormData(form);
        const values={name:data.get('name').trim(),amount_cents:Math.round(Number(data.get('amount'))*100),frequency:data.get('frequency'),first_due:data.get('first_due')};
        if(!values.name) throw new Error('Enter a bill name.');
        const table=db.from('dashboard_bills');
        const query=bill ? table.update({...values,revision:crypto.randomUUID()}).eq('id',id).eq('revision',bill.revision) : table.insert({...values,id});
        const result=await query.select('id').maybeSingle();
        if(result.error) throw new Error(result.error.message);
        if(!result.data) {await afterWrite();throw new Error('This bill changed. Reopen it to edit the latest version.');}
        await afterWrite();
        editor.finish();
      }});
    editor.attachForm(editor.node.querySelector('form'));
  }
  function open() {
    list=dialogs.open({title:'Bills',body:'<div class="panel-heading"><strong data-bills-summary></strong><button class="btn primary" data-add-bill>Add bill</button></div><div data-bills-list></div>'});
    list.node.addEventListener('change', async event => {
      const input = event.target.closest('[data-paid-bill]');
      if (!input) return;
      const bill = bills.find(row => row.id === input.dataset.paidBill);
      if (!bill || saving.has(bill.id)) return;
      const changes = paymentUpdate(bill, input.dataset.dateDue, input.checked);
      saving.add(bill.id);
      for (const box of list.node.querySelectorAll('[data-paid-bill]')) {
        if (box.dataset.paidBill === bill.id) box.disabled = true;
      }
      try {
        const result = await db.from('dashboard_bills')
          .update({...changes, revision: crypto.randomUUID()})
          .eq('id', bill.id).eq('revision', bill.revision).select('id').maybeSingle();
        if (result.error) throw result.error;
        await afterWrite();
        saving.delete(bill.id);
        draw();
        if (!result.data) list.error('This bill changed. Review its refreshed payment status.');
      } catch (e) {
        saving.delete(bill.id);
        draw();
        list.error(e.message || 'Could not save payment status.');
      }
    });
    list.node.addEventListener('click',async event=>{
      const button=event.target.closest('button');
      if(!button)return;
      if(button.hasAttribute('data-add-bill')) {edit();return;}
      if(button.hasAttribute('data-bills-retry')) {void read();return;}
      const bill=bills?.find(row=>row.id===(button.dataset.editBill || button.dataset.deleteBill));
      if(!bill)return;
      if(button.dataset.editBill) {edit(bill);return;}
      if(!window.confirm('Delete the bill “'+bill.name+'”?'))return;
      button.disabled=true;
      try {
        const result=await db.from('dashboard_bills').delete().eq('id',bill.id).eq('revision',bill.revision).select('id').maybeSingle();
        if(result.error)throw result.error;
        await afterWrite();
        if(!result.data)list.error('This bill changed. Review the refreshed list.');
      }catch(e){button.disabled=false;list.error(e.message || 'Could not delete bill.');}
    });
    draw();void read();
  }
  return {
    bind(button) {card=button;card.onclick=open;draw();if(Date.now()-lastRead>60000)void read();},
    tick() {if(card?.isConnected)draw();}
  };
}
