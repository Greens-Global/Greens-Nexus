import { formatDate } from '../../lib/datetime';

// Accounting > Loans: the prepayment penalty on a loan (Neil, 12/28/2026) -
// what paying it off early costs, typed under Change Loan and read on the
// loan's sheet. The server's one shape is backend/loan_prepayment.py.
//
// A step-down is typed the way the loan documents say it - the percent of each
// loan YEAR from the loan date ("3% year 1, 2% year 2, 1% year 3"). The dollars
// are worked out for a flat percent and a step-down only; yield maintenance,
// defeasance and a swap's breakage move with the market, so the lender quotes
// them. Not recorded is never the same as no penalty.

export const PREPAY_KINDS = [['none', 'No Penalty'], ['flat', 'Flat Percent'], ['step_down', 'Step-Down by Year'], ['yield_maintenance', 'Yield Maintenance'], ['defeasance', 'Defeasance'], ['swap', 'Swap Breakage'], ['other', 'Other']];
export const PREPAY_TERMS_MAX = 300;
export const PREPAY_MAX_YEARS = 15;
const LENDER_QUOTES = ['yield_maintenance', 'defeasance', 'swap'];
export const prepayLabel = (k) => (PREPAY_KINDS.find(([v]) => v === k) || [null, ''])[1];
/** Is there a penalty to describe? */
export const hasPenalty = (k) => !!k && k !== 'none';

/** The record as Change Loan's fields (a copy; a step-down starts with three empty years). */
export function prepayStart(loan) {
  const p = loan?.prepayment || {};
  return { kind: p.kind || '', percent: p.percent ?? '', ends: p.ends || '', starts: p.starts || '', steps: p.steps?.length ? [...p.steps] : ['', '', ''], terms: p.terms || '' };
}

const typed = (v) => v !== '' && v != null;

/** What is sent: only what the picked kind uses; empty years at the end are dropped. */
export function cleanPrepay(p) {
  const kind = p?.kind || '';
  const steps = kind === 'step_down' ? [...(p.steps || [])] : [];
  while (steps.length && !typed(steps[steps.length - 1])) steps.pop();
  return {
    kind,
    percent: kind === 'flat' && typed(p.percent) ? Number(p.percent) : null,
    ends: hasPenalty(kind) && kind !== 'step_down' ? p.ends || '' : '',
    starts: kind === 'step_down' ? p.starts || '' : '',
    steps: steps.map((s) => (typed(s) ? Number(s) : null)),
    terms: hasPenalty(kind) ? String(p.terms || '').split(/\s+/).filter(Boolean).join(' ') : '',
  };
}

const okPercent = (n) => n != null && Number.isFinite(n) && n >= 0 && n <= 100;

/** What stops the save, in the server's own words, and the field it is about - null when it is fine. */
export function prepayError(p) {
  const c = cleanPrepay(p);
  if (c.kind === 'flat' && !(okPercent(c.percent) && c.percent > 0)) return { text: 'A flat percent penalty needs its percent, like 1.', field: 'loan-prepay-pct' };
  if (c.kind === 'step_down') {
    const at = c.steps.findIndex((s) => !okPercent(s));
    if (at >= 0) return { text: `Year ${at + 1} needs its percent, from 0 to 100.`, field: `loan-prepay-y${at + 1}` };
    if (!c.steps.some((s) => s > 0)) return { text: 'A step-down needs the percent of each year.', field: 'loan-prepay-y1' };
  }
  if (c.kind === 'other' && !c.terms) return { text: 'Say what the penalty is under Terms.', field: 'loan-prepay-terms' };
  return null;
}

/** The same day `n` years on (02/29 falls on 02/28 in a short year). */
export function addYears(iso, n) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const last = new Date(y + n, m, 0).getDate();
  return `${String(y + n).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** The first day with no penalty, or '' when it is not known. */
export function prepayEnds(p) {
  if (p?.kind !== 'step_down') return p?.ends || '';
  let n = p.steps?.length || 0;
  while (n && !(p.steps[n - 1] > 0)) n -= 1;       // years typed at 0% at the end are already free
  return p.starts && n ? addYears(p.starts, n) : '';
}

const pct = (v) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 3 })}%`;

/** "Step-Down 3%, 2%, 1% until 09/13/2029", "1% of the balance", "No Penalty"; '' = not recorded. */
export function prepayWords(p, on = '') {
  const kind = p?.kind || '';
  if (!hasPenalty(kind)) return prepayLabel(kind);
  const what = kind === 'flat' ? `${pct(p.percent)} of the balance` : kind === 'step_down' ? `Step-Down ${(p.steps || []).map(pct).join(', ')}` : kind === 'other' ? 'Yes' : prepayLabel(kind);
  const ends = prepayEnds(p);
  if (!ends) return what;
  return on && ends <= on ? `${what}, ended ${formatDate(ends)}` : `${what} until ${formatDate(ends)}`;
}

/**
 * What paying the loan off on the day `on` costs, over the balance it shows:
 *   { percent, amount, next: { percent, from } | null }   a flat percent or a step-down
 *   { ended: true }                                        the penalty is over
 *   { quote: true }                                        the lender's to quote
 *   { needsDate: true }                                    a step-down with no loan date
 *   null                                                   nothing to say (no penalty, no balance read)
 */
export function prepayCost(loan, on) {
  const p = loan?.prepayment;
  const kind = p?.kind || '';
  if (!hasPenalty(kind) || !on || loan.closed) return null;
  const ends = prepayEnds(p);
  if (ends && ends <= on) return { ended: true };
  if (LENDER_QUOTES.includes(kind)) return { quote: true };
  if (kind === 'other') return null;
  let percent = p.percent;
  let next = null;
  if (kind === 'step_down') {
    if (!p.starts) return { needsDate: true };
    let year = 0;                                  // before the loan date reads as year 1
    while (year + 1 < p.steps.length && addYears(p.starts, year + 1) <= on) year += 1;
    percent = p.steps[year];
    next = { percent: p.steps[year + 1] || 0, from: addYears(p.starts, year + 1) };
  }
  const read = loan.wiring !== 'missing' && loan.wiring !== 'unread' && !loan.debitBalance && Number(loan.balance) > 0;
  return read ? { percent, amount: Math.round(Number(loan.balance) * percent) / 100, next } : null;
}

/** "3%", "2% from 09/13/2027" - the words around the amount on the sheet. */
export const prepayNext = (next) => (next ? (next.percent > 0 ? `${pct(next.percent)} from ${formatDate(next.from)}` : `none from ${formatDate(next.from)}`) : '');
export const prepayPercent = pct;
