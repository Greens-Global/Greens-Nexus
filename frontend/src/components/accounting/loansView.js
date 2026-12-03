// Accounting > Financing > Loans, the redesign (Neil, 12/02/2026, plan
// https://claude.ai/artifact/7CTQ5HBXXc8YfPwGZFenUZ): one list, every filter
// on one bar, a summary sentence, eight columns by default and Group By.
// The rules the screen draws from live here, so they are tested by themselves.
import { formatAmount } from './Amount';
import { formatDate } from '../../lib/datetime';

const r2 = (n) => Math.round(n * 100) / 100;
const sumOf = (rows, k) => r2(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0));

/** Rate, Maturity or Monthly Payment not typed yet. A closed loan needs none. */
export const missingTerms = (r) => !r.closed && (r.ratePct == null || !r.maturity || r.monthlyPayment == null);

// Status: open loans by default (closed = nothing owed as of the date, or
// marked inactive). It replaced Customize > Show Closed Loans.
export const STATUSES = [['open', 'Open Loans'], ['closed', 'Closed Loans'], ['all', 'Open and Closed']];
export const statusOk = (r, status = 'open') => (status === 'all' ? true : status === 'closed' ? !!r.closed : !r.closed);

// Needs: what a loan is waiting on, one pick at a time. It replaced the
// Missing Terms button; the summary sentence's problem phrases pick it.
export const NEEDS = [
  { key: 'any', label: 'Any Need', test: () => true },
  { key: 'missing', label: 'Missing Terms', test: missingTerms },
  { key: 'below', label: 'Below Covenant', test: (r) => !!r.belowCovenant },
  { key: 'interest', label: 'Link Interest Account', test: (r) => r.wiring === 'ok' && !r.closed && r.interestSource === 'none' },
  { key: 'wiring', label: 'Check Wiring', test: (r) => r.wiring === 'missing' },
  { key: 'unread', label: 'Not Read', test: (r) => r.wiring === 'unread' },
  { key: 'debit', label: 'Debit Balance', test: (r) => !!r.debitBalance },
];
export const needsOk = (r, needs = 'any') => (NEEDS.find((n) => n.key === needs) || NEEDS[0]).test(r);

// Group By (the By Lender / By Entity boxes, folded into the list itself).
export const GROUPS = [['none', 'Group By: None'], ['lender', 'Group By: Lender'], ['entity', 'Group By: Entity'], ['type', 'Group By: Type'], ['year', 'Group By: Maturity Year']];
const groupKey = {
  lender: (r) => r.lender || '(No Lender)',
  entity: (r) => r.entityName || r.entityCode || '(No Entity)',
  type: (r) => (r.internal ? 'Internal' : 'External'),
  year: (r) => (r.maturity ? String(r.maturity).slice(0, 4) : 'No Maturity Typed'),
};
/** What is owed: a debit balance is never added into a balance total. */
export const owedTotal = (rows) => sumOf(rows.filter((r) => !r.debitBalance), 'balance');
/** What the loans paid (debt service) - a loan given out is money coming in, never counted. */
export const paidTotal = (rows) => sumOf(rows.filter((r) => r.kind !== 'given'), 'debtService');

/**
 * The rows in groups, each with its sums: [{ key, label, rows, owed, monthly,
 * paid }]. Biggest balance first; by maturity year, earliest first, the loans
 * with no maturity last. `by` 'none' = null.
 */
export function groupLoans(rows, by) {
  const of = groupKey[by];
  if (!of) return null;
  const map = new Map();
  rows.forEach((r) => {
    const k = of(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  });
  const out = [...map.entries()].map(([key, list]) => ({
    key, label: key, rows: list, owed: owedTotal(list), monthly: sumOf(list, 'monthlyPayment'), paid: paidTotal(list),
  }));
  if (by === 'year') return out.sort((a, b) => (a.key === 'No Maturity Typed') - (b.key === 'No Maturity Typed') || a.key.localeCompare(b.key));
  return out.sort((a, b) => b.owed - a.owed || a.label.localeCompare(b.label));
}

/** Whole months from `asOf` to the maturity (negative = already past). */
export function monthsTo(maturity, asOf) {
  if (!maturity || !asOf) return null;
  const [y1, m1, d1] = String(asOf).slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = String(maturity).slice(0, 10).split('-').map(Number);
  let n = (y2 - y1) * 12 + (m2 - m1);
  if (n > 0 && d2 < d1) n -= 1;
  if (n < 0 && d2 > d1) n += 1;
  return n;
}
/** "in 7 months", "in 4 years", "this month", "matured 3 months ago" and its tone
 *  (`soon` within twelve months, `past` already matured). */
export function maturityWords(maturity, asOf) {
  const n = monthsTo(maturity, asOf);
  if (n == null) return null;
  const past = String(maturity).slice(0, 10) < String(asOf).slice(0, 10);
  const span = (k) => (Math.abs(k) >= 24 ? `${Math.floor(Math.abs(k) / 12)} years` : `${Math.abs(k)} ${Math.abs(k) === 1 ? 'month' : 'months'}`);
  if (past) return { text: n === 0 ? 'matured this month' : `matured ${span(n)} ago`, tone: 'past' };
  if (n === 0) return { text: 'this month', tone: 'soon' };
  return { text: `in ${span(n)}`, tone: n <= 12 ? 'soon' : '' };
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "in November" for one whole calendar month, else "10/01/2026 - 10/06/2026". */
export function periodWords(from, to) {
  const f = String(from || '');
  const t = String(to || '');
  if (f && t && f.slice(0, 7) === t.slice(0, 7) && f.slice(8, 10) === '01') {
    const [y, m] = t.split('-').map(Number);
    if (Number(t.slice(8, 10)) === new Date(y, m, 0).getDate()) return `in ${MONTH_NAMES[m - 1]}`;
  }
  return f && t ? `${formatDate(f)} - ${formatDate(t)}` : 'in the period';
}

/**
 * The summary sentence over the loans shown: plain parts, then the problems,
 * each with the filter it picks (`pick`: { needs } or { matures }) and its
 * tone. Parts at zero are left out.
 */
export function summaryParts(rows, { status = 'open', from, to, asOf, maturesIn }) {
  const n = rows.length;
  const word = status === 'closed' ? 'closed ' : status === 'all' ? '' : 'open ';
  const count = (test) => rows.filter(test).length;
  const parts = [
    { key: 'loans', text: `${n} ${word}${n === 1 ? 'loan' : 'loans'}` },
    { key: 'owed', figure: formatAmount(owedTotal(rows)), text: 'owed' },
    { key: 'paid', text: `${formatAmount(paidTotal(rows))} paid ${periodWords(from, to)}` },
  ];
  const below = count((r) => r.belowCovenant);
  const soon = maturesIn ? count((r) => !r.closed && maturesIn(r, '12', asOf)) : 0;
  const missing = count(missingTerms);
  const debit = count((r) => r.debitBalance);
  const unread = count((r) => r.wiring === 'unread');
  if (unread) parts.push({ key: 'unread', text: `${unread} not read`, tone: 'bad', pick: { needs: 'unread' } });
  if (below) parts.push({ key: 'below', text: `${below} below covenant`, tone: 'bad', pick: { needs: 'below' } });
  if (soon) parts.push({ key: 'soon', text: `${soon} mature within 12 months`, tone: 'warn', pick: { matures: '12' } });
  if (missing) parts.push({ key: 'missing', text: `${missing} missing terms`, tone: 'warn', pick: { needs: 'missing' } });
  if (debit) parts.push({ key: 'debit', text: `${debit} debit ${debit === 1 ? 'balance' : 'balances'} not in the total`, tone: 'warn', pick: { needs: 'debit' } });
  return parts;
}
