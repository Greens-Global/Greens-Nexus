import { formatDate } from '../../lib/datetime';

// Accounting > Loans: the prepayment penalty on a loan (Neil, 12/28/2026) -
// what paying it off early costs, typed under Change Loan and read on the
// loan's sheet. Kept as the loan documents state it: nothing is worked out
// here (a yield maintenance or defeasance figure is the lender's to quote).

export const PREPAY_KINDS = [['none', 'No Penalty'], ['flat', 'Flat Percent'], ['step_down', 'Step-Down'], ['yield_maintenance', 'Yield Maintenance'], ['defeasance', 'Defeasance'], ['other', 'Other']];
export const PREPAY_TERMS_MAX = 300;
export const prepayLabel = (k) => (PREPAY_KINDS.find(([v]) => v === k) || [null, ''])[1];
/** Is there a penalty to describe (its end date and its terms)? */
export const hasPenalty = (k) => !!k && k !== 'none';

export const prepayStart = (loan) => {
  const p = loan?.prepayment || {};
  return { kind: p.kind || '', percent: p.percent ?? '', ends: p.ends || '', terms: p.terms || '' };
};

/** What is sent: only what the picked kind uses. */
export function cleanPrepay(p) {
  const kind = p?.kind || '';
  const on = hasPenalty(kind);
  return {
    kind,
    percent: kind === 'flat' && p.percent !== '' && p.percent != null ? Number(p.percent) : null,
    ends: on ? p.ends || '' : '',
    terms: on ? String(p.terms || '').split(/\s+/).filter(Boolean).join(' ') : '',
  };
}

/** What stops the save, in words - '' when it is fine. */
export function prepayError(p) {
  const c = cleanPrepay(p);
  if (c.kind === 'flat' && !(c.percent > 0 && c.percent <= 100)) return 'A flat percent penalty needs its percent, like 1.';
  if (c.kind === 'other' && !c.terms) return 'Say what the penalty is under Terms.';
  return '';
}

const pct = (v) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 3 })}%`;

/** "Step-Down until 09/13/2029", "1% of the balance", "No Penalty", '' when not recorded. */
export function prepayWords(p, asOf = '') {
  const kind = p?.kind || '';
  if (!hasPenalty(kind)) return prepayLabel(kind);
  const what = kind === 'flat' && p.percent != null ? `${pct(p.percent)} of the balance` : kind === 'other' ? 'Yes' : prepayLabel(kind);
  if (!p.ends) return what;
  return asOf && p.ends <= asOf ? `${what}, ended ${formatDate(p.ends)}` : `${what} until ${formatDate(p.ends)}`;
}
