// RLS checks the Arctos account and denies all Platinum personal rows.
import { paymentUpdate } from './bill-schedule.js';

const columns = 'id,name,amount_cents,first_due,frequency,revision,paid_months,paid_dates,bill_scope';
export function billStore(db) {
  const table = () => db.from('dashboard_bills');
  const current = (query, bill) => query.eq('id', bill.id).eq('revision', bill.revision);
  const result = query => query.select('id').maybeSingle();
  const update = (bill, values) =>
    result(current(table().update({...values, revision:crypto.randomUUID()}), bill));
  function fields({category, ...values}) {
    if (!['business','personal'].includes(category)) throw new Error('Select a bill type.');
    return {...values, bill_scope:category === 'business' ? 'business' : 'arctos'};
  }
  return {
    async list(offset, size) {
      const {data, error} = await table().select(columns).order('name').order('id').range(offset, offset + size - 1);
      if (error) return {error};
      return {data:data.map(({bill_scope, ...row}) => {
        if (!['business','arctos'].includes(bill_scope)) throw new Error('Unable to verify bill type.');
        return {...row, category:bill_scope === 'business' ? 'business' : 'personal'};
      })};
    },
    add: (id, values) => result(table().insert({...fields(values), id})),
    edit: (bill, values) => update(bill, fields(values)),
    payment: (bill, date, paid) => update(bill, paymentUpdate(bill, date, paid)),
    remove: bill => result(current(table().delete(), bill))
  };
}
