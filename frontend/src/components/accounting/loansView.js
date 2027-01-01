// Accounting > Financing > Loans, the redesign (Neil, 12/02/2026, plan
// https://claude.ai/artifact/7CTQ5HBXXc8YfPwGZFenUZ): one list, every filter
// on one bar, a summary sentence, eight columns by default and Group By.
// The rules the screen draws from live here, so they are tested by themselves.
import { formatAmount } from './Amount';
import { formatDate } from '../../lib/datetime';

const r2 = (n) => Math.round(n * 100) / 100;
const sumOf = (rows, k) => r2(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0));

/** Rate, Maturity or Monthly Payment not typed yet. A closed loan needs none, and a line
 *  of credit has no set payment (12/28/2026). */
export const missingTerms = (r) => !r.closed && (r.ratePct == null || !r.maturity || (r.monthlyPayment == null && !r.lineOfCredit));

/** The borrower's name without the books' own tag: "(G) Greens Heritage, LLC." reads "Greens Heritage, LLC." */
export const plainEntity = (name) => String(name || '').replace(/^(\s*\([^)]*\)\s*)+/, '').trim() || String(name || '');
/** `codes` and every entity under them - the browser's copy of the server's `_with_children`
 *  (accounting.py): the parent chain, and Intacct's "15001-1" child codes. null = all. */
export function withSubEntities(entities, codes) {
  if (!codes.length) return null;
  const out = new Set(codes);
  for (let before = 0; before !== out.size;) {
    before = out.size;
    (entities || []).forEach((e) => { if (e.code && (out.has(e.parent_code) || [...out].some((c) => e.code.startsWith(`${c}-`)))) out.add(e.code); });
  }
  return out;
}
/** The assets a loan names: what secures it once somebody said, else what it is offered. */
export const loanAssets = (r) => (r.collateralRecorded ? r.collateral : r.collateralSuggested) || [];
export const assetNames = (r) => loanAssets(r).map((p) => p.name).join(', ');

/**
 * Where a loan's debt coverage LANDS against what it has to be (Neil,
 * 12/31/2026: "it should be made more clear what the index is vs where it
 * lands"): `now`, the `min` it is judged against (`typed` = from the loan
 * documents; false = the default Nexus assumes), how far apart they are, and
 * `room` - what NOI may lose in a year before it is under, negative = what it
 * is short. null when nothing was paid in the twelve months.
 */
export function coverage(r) {
  if (r?.dscr == null) return null;
  const now = Number(r.dscr); const min = Number(r.covenantMin) || 0;
  const service = Number(r.entityDebtServiceT12 ?? r.debtServiceT12) || 0;
  return { now, min, typed: r.covenantTyped !== false, ok: !(now < min) && !r.belowCovenant, gap: r2(Math.abs(now - min)), noi: r.noiT12 == null ? null : Number(r.noiT12), service, room: r.noiT12 == null ? null : r2(Number(r.noiT12) - min * service) };
}

const WHY = {
  line: (a) => `${a} repaid on the credit line is left out: it is drawn again.`,
  payoff: (a) => `${a} beyond the regular payments (a payoff or extra principal) is left out.`,
  typed: (a) => `no payment is on the ledger, so its typed monthly payment is counted, ${a} a year.`,
  unknown: () => 'not counted: no payment is on the ledger and none is typed.',
};
/** What is unusual in the payments behind a DSCR, one sentence a loan (Neil,
 *  12/31/2026: interest plus the regular principal; the server's
 *  coverage_service is the rule). [] = nothing to say. */
export const coverageNotes = (r) => (r?.dscrNotes || []).filter((n) => WHY[n.why]).map((n) => `${n.lender || 'A loan'}: ${WHY[n.why](formatAmount(n.amount))}`);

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
  { key: 'under-index', label: 'Under Today\'s SOFR', test: (r) => !!r.underIndex },
];
export const needsOk = (r, needs = 'any') => (NEEDS.find((n) => n.key === needs) || NEEDS[0]).test(r);

// Group By (the By Lender / By Entity boxes, folded into the list itself).
export const GROUPS = [['none', 'Group By: None'], ['lender', 'Group By: Lender'], ['entity', 'Group By: Entity'], ['type', 'Group By: Type'], ['year', 'Group By: Maturity Year']];
const groupKey = {
  lender: (r) => r.lender || '(No Lender)',
  entity: (r) => r.entityName || r.entityCode || '(No Entity)',
  type: (r) => (r.kind === 'given' ? 'Loan Given' : r.internal ? 'Internal' : 'External'),
  year: (r) => (r.maturity ? String(r.maturity).slice(0, 4) : 'No Maturity Typed'),
};
/** The loans this entity owes: one it GAVE out (an AR account) is money owed to it. */
export const owing = (rows) => rows.filter((r) => r.kind !== 'given');
/** What is owed: a debit balance is never added into a balance total, nor a loan given out. */
export const owedTotal = (rows) => sumOf(owing(rows).filter((r) => !r.debitBalance), 'balance');
/** What is owed to us on the loans given out (`owed` is signed; a balance the wrong way takes away). */
export const givenTotal = (rows) => sumOf(rows.filter((r) => r.kind === 'given').map((r) => ({ v: r.owed ?? r.balance })), 'v');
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
    key, label: key, rows: list, owed: owedTotal(list), monthly: sumOf(owing(list), 'monthlyPayment'), paid: paidTotal(list),
  }));
  if (by === 'year') return out.sort((a, b) => (a.key === 'No Maturity Typed') - (b.key === 'No Maturity Typed') || a.key.localeCompare(b.key));
  return out.sort((a, b) => b.owed - a.owed || a.label.localeCompare(b.label));
}

/** A rate as typed, never rounded to hide a digit: 6.125%, 6.10%. '' = not typed. */
export const ratePctText = (v) => (v == null || v === '' ? '' : `${Number(v).toFixed(3).replace(/0$/, '')}%`);

/** Whole months from `asOf` to the maturity (negative = already past). */
export function monthsTo(maturity, asOf) {
  if (!maturity || !asOf) return null;
  const [y1, m1, d1] = String(asOf).slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = String(maturity).slice(0, 10).split('-').map(Number);
  let n = (y2 - y1) * 12 + (m2 - m1);
  // A month's last day counts as the whole month: 11/30 to 02/28 is three months.
  const last = (y, m, d) => d === new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (n > 0 && d2 < d1 && !last(y2, m2, d2)) n -= 1;
  if (n < 0 && d2 > d1 && !last(y1, m1, d1)) n += 1;
  return n;
}
/** "in 7 months", "in 4 years", "this month", "matured 3 months ago" and its tone
 *  (`soon` within twelve months, `past` already matured). */
export function maturityWords(maturity, asOf) {
  const n = monthsTo(maturity, asOf);
  if (n == null) return null;
  const past = String(maturity).slice(0, 10) < String(asOf).slice(0, 10);
  const span = (k) => (Math.abs(k) >= 24 ? `${Math.floor(Math.abs(k) / 12)} years` : `${Math.abs(k)} ${Math.abs(k) === 1 ? 'month' : 'months'}`);
  const sameMonth = String(maturity).slice(0, 7) === String(asOf).slice(0, 7);
  if (past) return { text: n !== 0 ? `matured ${span(n)} ago` : sameMonth ? 'matured this month' : 'matured last month', tone: 'past' };
  if (n === 0) return { text: sameMonth ? 'this month' : 'next month', tone: 'soon' };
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

/** Whole calendar months the period covers (11/01 - 11/30 = 1, a quarter = 3);
 *  null for a period that starts or ends mid-month, where a monthly payment
 *  says nothing about what should have been paid. */
export function periodMonths(from, to) {
  const f = String(from || '').slice(0, 10);
  const t = String(to || '').slice(0, 10);
  if (!f || !t || f.slice(8, 10) !== '01' || t < f) return null;
  const [y, m, d] = t.split('-').map(Number);
  if (d !== new Date(y, m, 0).getDate()) return null;
  return (y - Number(f.slice(0, 4))) * 12 + m - Number(f.slice(5, 7)) + 1;
}

/**
 * What the typed Monthly Payment says should have been paid in the period, when
 * that differs from what was (Neil, 12/11/2026: one payment column, "expected"
 * under it only when the two part). null when they agree within a dollar, the
 * period is not whole months, the loan is closed or given out, or nothing is typed.
 */
export function expectedPaid(r, months) {
  if (!months || r.closed || r.kind === 'given' || r.monthlyPayment == null || r.debtService == null) return null;
  const due = r2(Number(r.monthlyPayment) * months);
  return Math.abs(due - Number(r.debtService)) >= 1 ? due : null;
}

/**
 * The summary sentence over the loans shown: plain parts, then the problems,
 * each with what it picks (`pick`: { needs }, { matures }, { status } or
 * { offers }) and its tone. Parts at zero are left out.
 *
 * Neil, 12/11/2026: the sentence IS the Needs, Matures and Status filters (their
 * dropdowns left the bar), and the notices that stood over the table are its
 * phrases too - nothing posted in the period, the terms Asset Management can
 * fill (`offers`), the closed loans not shown (`closedHidden`).
 */
export function summaryParts(rows, { status = 'open', from, to, asOf, maturesIn, closedHidden = 0, offers = 0 }) {
  const n = rows.length;
  const word = status === 'closed' ? 'closed ' : status === 'all' ? '' : 'open ';
  const count = (test) => rows.filter(test).length;
  const paid = paidTotal(rows);
  const nothing = n > 0 && rows.every((r) => ['principalPaid', 'interestPaid', 'debtService'].every((k) => !(Math.abs(Number(r[k]) || 0) > 0.005)));
  const parts = [
    { key: 'loans', text: `${n} ${word}${n === 1 ? 'loan' : 'loans'}` },
    { key: 'owed', figure: formatAmount(owedTotal(rows)), text: asOf ? `owed as of ${formatDate(asOf)}` : 'owed' },
    nothing ? { key: 'paid', text: `nothing posted ${periodWords(from, to)}`, tone: 'muted' } : { key: 'paid', text: `${formatAmount(paid)} paid ${periodWords(from, to)}` },
  ];
  const given = count((r) => r.kind === 'given');
  if (given) parts.splice(2, 0, { key: 'given', figure: formatAmount(givenTotal(rows)), text: `owed to us on ${given} ${given === 1 ? 'loan' : 'loans'} given, not in that total` });
  const at = String(asOf || '').slice(0, 10);
  const below = count((r) => r.belowCovenant);
  const past = at ? count((r) => !r.closed && r.maturity && String(r.maturity).slice(0, 10) < at) : 0;
  const soon = maturesIn ? count((r) => !r.closed && maturesIn(r, '12', asOf)) : 0;
  const missing = count(missingTerms);
  const interest = count((r) => r.wiring === 'ok' && !r.closed && r.interestSource === 'none');
  const wiring = count((r) => r.wiring === 'missing');
  const debit = count((r) => r.debitBalance);
  const unread = count((r) => r.wiring === 'unread');
  if (unread) parts.push({ key: 'unread', text: `${unread} not read`, tone: 'bad', pick: { needs: 'unread' } });
  if (below) parts.push({ key: 'below', text: `${below} below covenant`, tone: 'bad', pick: { needs: 'below' } });
  if (past) parts.push({ key: 'past', text: `${past} already matured`, tone: 'bad', pick: { matures: 'past' } });
  if (soon) parts.push({ key: 'soon', text: `${soon} mature within 12 months`, tone: 'warn', pick: { matures: '12' } });
  if (missing) parts.push({ key: 'missing', text: `${missing} missing terms`, tone: 'warn', pick: { needs: 'missing' } });
  if (interest) parts.push({ key: 'interest', text: `${interest} with no interest account`, tone: 'warn', pick: { needs: 'interest' } });
  if (wiring) parts.push({ key: 'wiring', text: `${wiring} to check the wiring`, tone: 'warn', pick: { needs: 'wiring' } });
  const under = count((r) => r.underIndex);
  if (under) parts.push({ key: 'under-index', text: `${under} variable ${under === 1 ? 'rate' : 'rates'} under today's SOFR`, tone: 'bad', pick: { needs: 'under-index' } });
  if (debit) parts.push({ key: 'debit', text: `${debit} debit ${debit === 1 ? 'balance' : 'balances'} not in the total`, tone: 'warn', pick: { needs: 'debit' } });
  if (offers) parts.push({ key: 'offers', text: `terms for ${offers} in Asset Management`, pick: { offers: true } });
  if (closedHidden) parts.push({ key: 'closed', text: `${closedHidden} closed not shown`, tone: 'muted', pick: { status: 'all' } });
  return parts;
}

// Today's market against the loans (12/21/2026, GET /markets through
// lib/marketRates). A variable loan typed under SOFR alone cannot be priced
// right - its rate is out of date. Rules, words only; nothing is changed.
export const underIndex = (r, rates) => !!rates?.sofr && !r.closed && r.rateType === 'variable'
  && r.ratePct != null && Number(r.ratePct) < rates.sofr.pct;

/** One quiet line: today's indexes, and what the loans due within `months`
 *  would cost a year more refinanced at the 10-Year + `spreadPct`. */
export function marketLine(rows, rates, { asOf, spreadPct = rates?.refiSpreadPct ?? 2, months = 24 } = {}) {
  if (!rates?.t10) return '';
  const head = [rates.sofr && `SOFR ${rates.sofr.pct.toFixed(2)}%`, rates.prime && `Prime ${rates.prime.pct.toFixed(2)}%`, `10-Year ${rates.t10.pct.toFixed(2)}%`].filter(Boolean).join(', ');
  const at = String(asOf || '').slice(0, 10);
  const until = at ? `${Number(at.slice(0, 4)) + Math.floor((Number(at.slice(5, 7)) - 1 + months) / 12)}-${String(((Number(at.slice(5, 7)) - 1 + months) % 12) + 1).padStart(2, '0')}${at.slice(7)}` : '';
  const due = rows.filter((r) => !r.closed && r.kind !== 'given' && r.maturity && at && String(r.maturity).slice(0, 10) >= at
    && String(r.maturity).slice(0, 10) <= until && Number(r.owed) > 0 && Number(r.ratePct) > 0);   // a 0% rate is a missing rate, not a cheap one
  const refi = rates.t10.pct + spreadPct;
  const more = due.reduce((t, r) => t + Number(r.owed) * (refi - Number(r.ratePct)) / 100, 0);
  const tail = due.length
    ? ` - refinanced at the 10-Year + ${spreadPct.toFixed(2)}% (${refi.toFixed(2)}%), the ${due.length} ${due.length === 1 ? 'loan' : 'loans'} due in the next ${months} months would cost about ${formatAmount(Math.round(more))} a year ${more >= 0 ? 'more' : 'less'} in interest`
    : '';
  return `Today: ${head}${tail}.`;
}
