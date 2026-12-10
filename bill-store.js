// Arctos keeps its existing, owner-scoped RLS permissions and payment history.
import { paymentUpdate } from './bill-schedule.js';

const columns = 'id,name,amount_cents,first_due,frequency,revision,paid_months,paid_dates';
export function billStore(db) {
  const table = () => db.from('dashboard_bills');
  const current = (query, bill) => query.eq('id', bill.id).eq('revision', bill.revision);
  const result = query => query.select('id').maybeSingle();
  const edit = (bill, values) =>
    result(current(table().update({...values, revision:crypto.randomUUID()}), bill));
  return {
    list: (offset, size) => table().select(columns).order('name').order('id').range(offset, offset + size - 1),
    add: (id, values) => result(table().insert({...values, id})),
    edit,
    payment: (bill, date, paid) => edit(bill, paymentUpdate(bill, date, paid)),
    remove: bill => result(current(table().delete(), bill))
  };
}
