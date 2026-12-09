export function centralPremiumPeriod(now = new Date()) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('Invalid date');
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit'
    }).formatToParts(now).map(part => [part.type, part.value])
  );
  const year = Number(parts.year);
  const month = Number(parts.month);
  const monthName = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'long' }).format(now);
  return { year, month, monthName };
}

export function summarizePremiumProduction(rows = [], period = centralPremiumPeriod()) {
  let monthly = 0, yearly = 0, monthlyPolicies = 0, yearlyPolicies = 0;
  for (const row of rows || []) {
    const year = Number(row?.effective_year), month = Number(row?.effective_month);
    if (year !== Number(period.year)) continue;
    const premium = Number(row?.premium_total || 0);
    const policies = Number(row?.policy_count || 0);
    if (Number.isFinite(premium)) yearly += premium;
    if (Number.isFinite(policies)) yearlyPolicies += policies;
    if (month === Number(period.month)) {
      if (Number.isFinite(premium)) monthly += premium;
      if (Number.isFinite(policies)) monthlyPolicies += policies;
    }
  }
  return { monthly, yearly, monthlyPolicies, yearlyPolicies, monthName: period.monthName, year: period.year };
}

/** Shared configured commission rate estimates; no database reads. */
export const CMS_MA_RATES = Object.freeze({ 2026: Object.freeze({ initial: 694, renewal: 347 }), 2027: Object.freeze({ initial: 725, renewal: 363 }) });
export function currentContractYear(at = new Date()) {
  const { year, month } = centralPremiumPeriod(at);
  return month >= 6 ? year + 1 : year;
}
export function medicareRateCardsMarkup(year = currentContractYear()) {
  const rates = CMS_MA_RATES[Number(year)] || null;
  const currency = value => rates ? value.toLocaleString('en-US', { style:'currency', currency:'USD' }) : 'Rate unavailable';
  return '<div class="tracker-metrics three rates"><article><span>New / T65 Initial</span><strong>'+currency(rates?.initial)+'</strong></article><article><span>MA → MA Switch</span><strong>'+currency(rates?.renewal)+'</strong></article><article><span>Renewal Monthly Eq.</span><strong>'+currency(rates ? rates.renewal/12 : null)+'</strong></article></div>';
}
