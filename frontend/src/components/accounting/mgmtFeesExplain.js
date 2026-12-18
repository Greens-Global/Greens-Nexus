// How each Management Fees figure is worked out (Neil, 12/10/2026: "It's
// critical we can drill down everything and see how these numbers are
// calculated"). Explanations for ExplainPanel.jsx, from what the server
// answered for each agreement (GET /accounting/ama/summary) - nothing is
// worked out a second way:
//   Calculated Fee / Expected YTD  WORKED OUT from the agreement's rule and
//       the managed entity's gross revenue (the gross opens the Income
//       Statement, every line of it drilling to its ledger lines).
//   Paid YTD  POSTED - what the fee account holds in the property's own
//       books, on the account's own side (an expense account: debits less
//       credits; 12/16/2026); opens its ledger lines. Neil, 12/16/2026: the
//       screen says "Paid" (the field stays `billedYtd`).
//   Difference  Paid YTD less Expected YTD.
// Expected YTD stops at the last finished month (`expectedThrough`; Neil,
// 12/16/2026) - the month under way is not owed yet; Paid YTD runs through
// the period's end.
// A total is the agreements one by one. Every explanation adds up to (or
// multiplies out to) the figure it stands behind.

import { formatDate } from '../../lib/datetime';
import { requestStatement } from './drill';
import { MGMT_FEE_TIER_FLAT_IS_ANNUAL } from './assumptions';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fmt = (n) => { const v = r2(n); const a = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return v < 0 ? `(${a})` : a; };
const pct = (r) => `${Number(r.feeRate || 0).toFixed(2)}%`;
const months = (n) => `${n || 0} ${n === 1 ? 'month' : 'months'}`;
const dates = (n) => `${n || 0} billing ${n === 1 ? 'date' : 'dates'}`;
const PER_YEAR = { Monthly: 12, Quarterly: 4, Annually: 1 };

/** The window the agreement was in force inside [from, to] (the server's in_window), or null. */
export function inForce(r, from, to) {
  const lo = r.startDate && r.startDate > from ? r.startDate : from;
  const hi = r.endDate && r.endDate < to ? r.endDate : to;
  return lo && hi && lo <= hi ? { from: lo, to: hi } : null;
}

const grossRow = (r, label, amount, w, name) => ({
  key: 'gross', label, sub: w ? `${name}, ${formatDate(w.from)} - ${formatDate(w.to)} - opens the Income Statement` : name, amount: r2(amount),
  open: w ? { kind: 'run', label: 'the Income Statement', run: () => requestStatement({ entities: [r.entityCode], from: w.from, to: w.to }) } : undefined,
});

// Paid YTD is read from the cash book (Neil, 12/17/2026), so its lines are
// too - the same book as the server's `PAID_BOOK` (routers/accounting_ama.py).
export const PAID_BOOK = 'cash';

/** The ledger lines behind Paid YTD: the fee account in the property's own cash book, January 1 through the period's end. */
export function billedLines(r, name, year) {
  const from = `${r.year || year}-01-01`;
  const to = r.asOf;
  const entity = r.billingEntityCode || r.entityCode;
  return {
    kind: 'lines',
    title: `${name} - Paid YTD`,
    caption: `${r.feeGlAccount}${r.feeGlTitle ? ` ${r.feeGlTitle}` : ''} in the cash book of ${entity}, ${formatDate(from)} - ${formatDate(to)}. Paid is ${r.billedSide === 'debit' ? 'the debits less the credits' : 'the credits less the debits'}.`,
    queries: [{ account: r.feeGlAccount, location: entity, from, to, book: PAID_BOOK }],
    report: { account: r.feeGlAccount, accountName: r.feeGlTitle || 'Management fee', from, to, entity, book: PAID_BOOK },
  };
}

/**
 * One agreement's fee for a window, worked out: `which` 'calculated' (the
 * period picked) or 'expected' (January 1 through the last finished month).
 */
export function feeExplain(r, which, name, year) {
  const cal = which === 'calculated';
  const fee = cal ? r.calculatedFee : r.expectedYtd;
  const tier = cal ? r.feeTier : r.expectedTier;
  const gross = cal ? r.grossRevenue : r.revenueYtd;
  const billings = cal ? r.periodBillings : r.periodsElapsed;
  const notes = [];
  const jan1 = `${r.year || year}-01-01`;
  // null = the year's first month is still under way: nothing is expected yet. A server that does not say counted through asOf.
  const notYet = !cal && 'expectedThrough' in r && r.expectedThrough == null;
  const expTo = r.expectedThrough || r.asOf;
  const w = cal ? inForce(r, r.periodFrom, r.periodTo) : notYet ? null : inForce(r, jan1, expTo);
  const span = cal ? `${formatDate(r.periodFrom)} - ${formatDate(r.periodTo)}` : notYet ? `${r.year || year}` : `${formatDate(jan1)} - ${formatDate(expTo)}`;
  if (!cal && r.expectedThrough && r.expectedThrough !== r.asOf) notes.push('Expected YTD stops at the last finished month. The month under way is not counted until it ends.');
  const title = `${name} - ${cal ? 'Calculated Fee' : 'Expected YTD'}`;
  const result = { label: cal ? 'Calculated Fee' : 'Expected YTD', amount: r2(fee) };
  let lead;
  let rows;
  if (notYet) {
    return { title, caption: span, lead: 'Nothing is expected yet: Expected YTD counts finished months, and the first month of the year is still under way.', sections: [], result };
  }
  if (!tier && !r2(fee)) {
    return { title, caption: span, lead: 'The agreement was not in force in this window, so no fee is worked out.', sections: [], result };
  }
  if (r.feeBasis === 'flat') {
    lead = 'Worked out from the agreement: the flat amount for each billing date in the window.';
    rows = [
      { key: 'flat', label: `Flat amount, ${r.billingFrequency || 'Monthly'}`, text: fmt(r.flatAmount) },
      { key: 'n', label: 'Billing dates in the window', text: dates(billings) },
    ];
  } else if (r.feeBasis === 'percent_or_flat') {
    const test = cal ? r.testGross : r.thresholdBasisUsed === 'annual' ? (r.expectedTestGross ?? r.testGross) : r.revenueYtd;   // annual: the year through the day the figure runs to
    const flatEach = MGMT_FEE_TIER_FLAT_IS_ANNUAL ? r2((Number(r.flatAmount) || 0) / (PER_YEAR[r.billingFrequency] || 12)) : r2(r.flatAmount);
    lead = `Worked out from the agreement: ${pct(r)} of gross when the gross is above the threshold, else the flat amount ${MGMT_FEE_TIER_FLAT_IS_ANNUAL ? 'a year, spread over its billing dates' : 'per billing date'}.`;
    rows = [
      { key: 'test', label: `Gross the threshold is compared with (${r.thresholdBasisUsed === 'period' ? 'Period Gross' : 'Annual Gross'})`, text: test == null ? '-' : fmt(test) },
      { key: 'thr', label: 'Threshold', text: fmt(r.thresholdUsed) },
      { key: 'side', label: 'Side that applies', text: tier === 'percent' ? 'Percent' : 'Flat' },
      ...(tier === 'percent'
        ? [grossRow(r, 'Gross revenue', gross, w, r.entityCode), { key: 'rate', label: 'Times the rate', text: pct(r) }]
        : [{ key: 'flat', label: 'Flat amount for each billing date', text: fmt(flatEach) }, { key: 'n', label: 'Billing dates in the window', text: dates(billings) }]),
    ];
  } else if (r.feeBasis === 'greater_of') {
    const pm = cal ? r.percentMonths : r.ytdPercentMonths;
    const mm = cal ? r.minimumMonths : r.ytdMinimumMonths;
    const min = r.minimumUsed ?? r.flatAmount;
    const by = r.compareBy === 'window' ? 'once over the whole window' : 'month by month';
    lead = `Worked out from the agreement: ${pct(r)} of gross or the ${fmt(min)} monthly minimum, whichever is higher, compared ${by}.`;
    rows = [
      grossRow(r, 'Gross revenue', gross, w, r.entityCode),
      { key: 'rate', label: 'Rate', text: pct(r) },
      { key: 'min', label: 'Monthly minimum', text: fmt(min) },
      { key: 'pm', label: 'Months the percent was higher', text: months(pm) },
      { key: 'mm', label: 'Months the minimum was higher', text: months(mm) },
    ];
    if (tier === 'minimum') rows.push({ key: 'calc', label: `The minimum times ${months(mm)}`, text: fmt(r2(min * (mm || 0))) });
    if (tier === 'percent') rows.push({ key: 'calc', label: `${pct(r)} of the gross`, text: fmt(r2((Number(r.feeRate) || 0) / 100 * (Number(gross) || 0))) });
    if (tier === 'mixed') notes.push('Each month takes the higher of the two: the percent of that month\'s gross, or the minimum. The Income Statement by month shows each month\'s gross.');
    notes.push('A month only partly in the window counts its minimum by its days.');
  } else {
    lead = `Worked out from the agreement: ${pct(r)} of the managed entity's gross revenue.`;
    rows = [grossRow(r, 'Gross revenue', gross, w, r.entityCode), { key: 'rate', label: 'Times the rate', text: pct(r) }];
  }
  return { title, caption: span, lead, sections: [{ key: 'rule', title: 'How It Is Worked Out', rows }], result, notes };
}

/** Difference: Paid YTD (posted) less Expected YTD (worked out). */
export function differenceExplain(r, name, year) {
  return {
    title: `${name} - Difference`,
    caption: r.expectedThrough && r.expectedThrough !== r.asOf ? `Paid through ${formatDate(r.asOf)}, expected through ${formatDate(r.expectedThrough)}` : `Through ${formatDate(r.asOf)}`,
    lead: 'Paid YTD (posted on the fee account in the property\'s books) less Expected YTD (worked out from the agreement, through the last finished month). Below zero means less was paid than the agreement calls for.',
    sections: [{
      key: 'd',
      rows: [
        { key: 'billed', label: 'Paid YTD', sub: 'Posted', amount: r2(r.billedYtd), open: r.feeGlAccount ? billedLines(r, name, year) : undefined },
        { key: 'expected', label: 'Less Expected YTD', sub: 'Worked out', amount: -r2(r.expectedYtd), open: { kind: 'explain', build: () => feeExplain(r, 'expected', name, year) } },
      ],
      total: { label: 'Difference', amount: r2(r.difference) },
    }],
  };
}

const FIELD = { calculated: 'calculatedFee', billed: 'billedYtd', expected: 'expectedYtd', difference: 'difference' };
const WORD = { calculated: 'Calculated Fee', billed: 'Paid YTD', expected: 'Expected YTD', difference: 'Difference' };

/** A column's total (or the summary's figure): the agreements one by one, each opening its own figure. */
export function totalExplain(rows, which, nameOf, year, span = '') {
  const field = FIELD[which];
  const parts = rows.filter((r) => r[field] != null && Math.abs(Number(r[field]) || 0) > 0.005).map((r) => {
    const name = nameOf(r);
    const open = which === 'billed' ? (r.feeGlAccount ? billedLines(r, name, year) : undefined)
      : which === 'difference' ? { kind: 'explain', build: () => differenceExplain(r, name, year) }
        : { kind: 'explain', build: () => feeExplain(r, which, name, year) };
    return { key: r.id, label: name, sub: r.status || '', amount: r2(r[field]), open };
  });
  const lead = which === 'billed' ? 'Paid: what each agreement\'s fee account holds in the property\'s own cash book. Each opens its ledger lines.'
    : which === 'difference' ? 'Paid less expected, agreement by agreement.'
      : 'Worked out: each agreement\'s rule over the managed entity\'s gross revenue. Each opens how it is worked out.';
  return {
    title: `${WORD[which]} - Total`,
    caption: span,
    lead,
    sections: [{ key: 'rows', rows: parts, total: { label: WORD[which], amount: r2(rows.reduce((s, r) => s + (Number(r[field]) || 0), 0)) } }],
  };
}
