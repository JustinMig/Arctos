import { billStore } from './bill-store.js';
import { dueDates, isPaid } from './bill-schedule.js';
export { dueDates } from './bill-schedule.js';
import { esc } from './core.js';

const labels = { once:'One time', weekly:'Weekly', biweekly:'Every 2 weeks', monthly:'Monthly' };
const fmtMoney = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' });
const money = cents => fmtMoney.format(cents / 100);
const centralDate = new Intl.DateTimeFormat('en-CA', { timeZone:'America/Chicago', year:'numeric', month:'2-digit', day:'2-digit' });
const today = () => centralDate.format(new Date());
const monthName = new Intl.DateTimeFormat('en-US', { month:'long', year:'numeric', timeZone:'UTC' });

export function dashboardBills(db, dialogs, shared = false) {
  const store = billStore(db);
  let card, list, bills, pending, lastRead = 0, lastMonth, timer, destroyed = false;
  let error = '';
  const saving = new Set();
  function draw() {
    if (destroyed) return;
    const month = lastMonth = today().slice(0,7);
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
    if (destroyed) return;
    if (pending) return pending;
    pending = (async()=>{
      const all = [];
      const size = 500;
      try {
        for (let offset=0;;offset+=size) {
          const result = await store.list(offset, size);
          if (result.error) throw result.error;
          all.push(...result.data);
          if(result.data.length<size) break;
        }
        if (destroyed) return;
        lastRead = Date.now();
        // Keep focus, open drafts and scroll intact on unchanged background reads.
        if (!error && lastMonth === today().slice(0,7) && bills && JSON.stringify(bills) === JSON.stringify(all)) return;
        bills=all;error='';
      } catch(e) {bills=undefined;error=e.message || 'Bills could not be loaded.';}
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
        const result = bill ? await store.edit(bill, values) : await store.add(id, values);
        if(result.error) throw new Error(result.error.message);
        if(!result.data) {await afterWrite();throw new Error('This bill changed. Reopen it to edit the latest version.');}
        await afterWrite();
        editor.finish();
      }});
    editor.attachForm(editor.node.querySelector('form'));
  }
  function open() {
    list=dialogs.open({title:'Bills',hint:shared ? 'Shared by Arctos and Platinum Financial' : '',body:'<div class="panel-heading"><strong data-bills-summary></strong><button class="btn primary" data-add-bill>Add bill</button></div><div data-bills-list></div>'});
    list.node.addEventListener('change', async event => {
      const input = event.target.closest('[data-paid-bill]');
      if (!input) return;
      const bill = bills.find(row => row.id === input.dataset.paidBill);
      if (!bill || saving.has(bill.id)) return;
      saving.add(bill.id);
      for (const box of list.node.querySelectorAll('[data-paid-bill]')) {
        if (box.dataset.paidBill === bill.id) box.disabled = true;
      }
      try {
        const result = await store.payment(bill, input.dataset.dateDue, input.checked);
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
      const scope = shared ? ' from both Arctos and Platinum Financial' : '';
      const recurrence = bill.frequency === 'once' ? '' : ' This removes the entire recurring bill.';
      if(!window.confirm('Delete the bill “'+bill.name+'”'+scope+'?'+recurrence))return;
      button.disabled=true;
      try {
        const result=await store.remove(bill);
        if(result.error)throw result.error;
        await afterWrite();
        if(!result.data)list.error('This bill changed. Review the refreshed list.');
      }catch(e){button.disabled=false;list.error(e.message || 'Could not delete bill.');}
    });
    draw();void read();
  }
  function tick(force = false) {
    if (destroyed || !(card?.isConnected || list?.node.isConnected)) return;
    if (!force && (document.visibilityState === 'hidden' || window.navigator.onLine === false)) return;
    if (lastMonth !== today().slice(0,7)) draw();
    const link = window.navigator.connection;
    const slow = link?.saveData || ['slow-2g','2g','3g'].includes(link?.effectiveType);
    if (force || Date.now() - lastRead >= (slow ? 55000 : 12000)) return read();
  }
  function resume() {
    if (document.visibilityState !== 'hidden' && Date.now() - lastRead > 1000) void tick(true);
  }
  return {
    bind(button) {
      if (destroyed || !button) return;
      const returned = !card?.isConnected;
      card=button;card.onclick=open;draw();
      if (timer == null) {
        timer = window.setInterval(() => { void tick(); }, 15000);
        window.addEventListener('focus', resume);
        window.addEventListener('online', resume);
        document.addEventListener('visibilitychange', resume);
      }
      if (!bills || (returned && Date.now() - lastRead > 1000)) void read();
      else void tick();
    },
    tick,
    destroy() {
      destroyed = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
      if (card) card.onclick=null;
      bills=card=list=undefined;
    }
  };
}
