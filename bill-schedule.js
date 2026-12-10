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

export function isPaid(bill, date) {
  return bill.paid_dates.includes(date) || bill.paid_months.includes(date.slice(0,7));
}

export function paymentUpdate(bill, date, checked) {
  const month = date.slice(0,7);
  const dates = new Set(bill.paid_dates);
  if (bill.paid_months.includes(month)) {
    for (const due of dueDates(bill, month)) dates.add(due);
  }
  if (checked) dates.add(date);
  else dates.delete(date);
  return {paid_dates: [...dates].sort(), paid_months: bill.paid_months.filter(value => value !== month)};
}
