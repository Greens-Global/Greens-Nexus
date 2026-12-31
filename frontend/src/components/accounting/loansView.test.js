import { describe, it, expect } from 'vitest';
import { coverageNotes, expectedPaid, groupLoans, maturityWords, monthsTo, needsOk, owedTotal, paidTotal, periodMonths, periodWords, ratePctText, statusOk, summaryParts } from './loansView';

// The rules behind the Loans redesign (Neil, 12/02/2026, plan
// https://claude.ai/artifact/7CTQ5HBXXc8YfPwGZFenUZ).
const L = (over = {}) => ({ id: 'x', lender: 'F&M Bank', entityName: 'Greens Escondido, LLC.', internal: false, kind: 'external', closed: false,
  balance: 100, debtService: 10, monthlyPayment: 5, ratePct: 6, maturity: '2030-01-01', wiring: 'ok', interestSource: 'matched', ...over });

describe('loansView', () => {
  it('Status: open by default, closed, or both', () => {
    expect(statusOk(L(), undefined)).toBe(true);
    expect(statusOk(L({ closed: true }))).toBe(false);
    expect(statusOk(L({ closed: true }), 'closed')).toBe(true);
    expect(statusOk(L(), 'closed')).toBe(false);
    expect(statusOk(L({ closed: true }), 'all')).toBe(true);
  });

  it('Needs: one pick at a time, Any Need lets every loan through', () => {
    expect(needsOk(L({ ratePct: null }), 'missing')).toBe(true);
    expect(needsOk(L({ ratePct: null, closed: true }), 'missing')).toBe(false);
    // A line of credit has no set monthly payment (12/28/2026).
    expect([needsOk(L({ monthlyPayment: null }), 'missing'), needsOk(L({ monthlyPayment: null, lineOfCredit: true }), 'missing')]).toEqual([true, false]);
    expect(needsOk(L({ belowCovenant: true }), 'below')).toBe(true);
    expect(needsOk(L({ interestSource: 'none' }), 'interest')).toBe(true);
    expect(needsOk(L({ wiring: 'missing' }), 'wiring')).toBe(true);
    expect(needsOk(L({ wiring: 'unread' }), 'unread')).toBe(true);
    expect(needsOk(L({ debitBalance: true }), 'debit')).toBe(true);
    expect(needsOk(L(), 'below')).toBe(false);
    expect(needsOk(L(), 'any')).toBe(true);
    expect(needsOk(L(), 'nonsense')).toBe(true);
  });

  it('a loan given out is owed to us: its own phrase, never in the total owed', () => {
    const rows = [L(), L({ kind: 'given', balance: 40, owed: 40 }), L({ kind: 'given', balance: 5, owed: -5 })];
    expect(owedTotal(rows)).toBe(100);
    const parts = summaryParts(rows, { asOf: '2026-12-18', from: '2026-12-01', to: '2026-12-18' });
    expect(parts.find((p) => p.key === 'given')).toMatchObject({ figure: '35.00', text: 'owed to us on 2 loans given, not in that total' });
    expect(summaryParts([L()], {}).some((p) => p.key === 'given')).toBe(false);
  });

  it('owed leaves a debit balance out; paid leaves a loan given out', () => {
    expect(owedTotal([L(), L({ balance: 50, debitBalance: true })])).toBe(100);
    expect(paidTotal([L(), L({ kind: 'given', debtService: 99 })])).toBe(10);
  });

  it('groups with sums, biggest balance first; maturity years earliest first, none last', () => {
    const rows = [L({ lender: 'Chase', balance: 10 }), L({ balance: 200 }), L({ lender: 'Chase', balance: 30, debitBalance: true, debtService: 4 })];
    expect(groupLoans(rows, 'none')).toBeNull();
    const by = groupLoans(rows, 'lender');
    expect(by.map((g) => [g.label, g.rows.length, g.owed, g.monthly, g.paid])).toEqual([['F&M Bank', 1, 200, 5, 10], ['Chase', 2, 10, 10, 14]]);
    expect(groupLoans([L({ internal: true }), L()], 'type').map((g) => g.label).sort()).toEqual(['External', 'Internal']);
    const years = groupLoans([L({ maturity: '' }), L({ maturity: '2031-05-01' }), L({ maturity: '2027-02-01' })], 'year');
    expect(years.map((g) => g.label)).toEqual(['2027', '2031', 'No Maturity Typed']);
  });

  it('says how far off a maturity is, amber within twelve months, red once past', () => {
    expect(monthsTo('2027-06-30', '2026-10-06')).toBe(8);
    expect(maturityWords('2027-06-30', '2026-10-06')).toEqual({ text: 'in 8 months', tone: 'soon' });
    expect(maturityWords('2026-11-06', '2026-10-06')).toEqual({ text: 'in 1 month', tone: 'soon' });
    expect(maturityWords('2026-10-20', '2026-10-06')).toEqual({ text: 'this month', tone: 'soon' });
    expect(maturityWords('2030-01-01', '2026-10-06')).toEqual({ text: 'in 3 years', tone: '' });
    expect(maturityWords('2027-12-01', '2026-10-06')).toEqual({ text: 'in 13 months', tone: '' });
    expect(maturityWords('2026-07-01', '2026-10-06')).toEqual({ text: 'matured 3 months ago', tone: 'past' });
    // Counted from a month's last day - the list's default (review, 12/31/2026).
    expect([['2027-02-28', '2026-11-30'], ['2027-06-30', '2026-08-31'], ['2027-01-15', '2026-12-31'], ['2026-01-31', '2026-02-28'], ['2026-02-20', '2026-03-10']].map(([m, a]) => maturityWords(m, a).text))
      .toEqual(['in 3 months', 'in 10 months', 'next month', 'matured 1 month ago', 'matured last month']);
    expect(maturityWords('', '2026-10-06')).toBeNull();
  });

  it('names a whole month, else the dates', () => {
    expect(periodWords('2026-11-01', '2026-11-30')).toBe('in November');
    expect(periodWords('2026-02-01', '2026-02-28')).toBe('in February');
    expect(periodWords('2026-10-01', '2026-10-06')).toBe('10/01/2026 - 10/06/2026');
  });

  it('the summary: counts, what is owed and paid, then each problem with the filter it picks', () => {
    const rows = [L(), L({ belowCovenant: true, maturity: '2027-01-01' }), L({ monthlyPayment: null }), L({ debitBalance: true, balance: 9 }), L({ wiring: 'unread' })];
    const parts = summaryParts(rows, { status: 'open', from: '2026-11-01', to: '2026-11-30', asOf: '2026-11-30', maturesIn: (r) => r.maturity === '2027-01-01' });
    expect(parts.map((p) => p.text)).toEqual([
      '5 open loans', 'owed as of 11/30/2026', '50.00 paid in November', '1 not read', '1 below covenant', '1 mature within 12 months', '1 missing terms', '1 debit balance not in the total',
    ]);
    expect(parts.find((p) => p.key === 'owed').figure).toBe('400.00');
    expect(parts.find((p) => p.key === 'below').pick).toEqual({ needs: 'below' });
    expect(parts.find((p) => p.key === 'soon').pick).toEqual({ matures: '12' });
    expect(summaryParts([L()], { status: 'all' }).map((p) => p.key)).toEqual(['loans', 'owed', 'paid']);
    expect(summaryParts([L()], { status: 'all' })[0].text).toBe('1 loan');
  });

  // Neil, 12/11/2026: the sentence is also the Needs, Matures and Status filters and the old notices.
  it('the summary also says what matured, what is unwired, the closed loans not shown, the offers and an empty period', () => {
    const rows = [L({ maturity: '2026-06-30' }), L({ wiring: 'ok', interestSource: 'none' }), L({ wiring: 'missing' })];
    const parts = summaryParts(rows, { status: 'open', from: '2026-11-01', to: '2026-11-30', asOf: '2026-11-30', closedHidden: 2, offers: 3 });
    const by = Object.fromEntries(parts.map((p) => [p.key, p]));
    expect(by.past).toMatchObject({ text: '1 already matured', tone: 'bad', pick: { matures: 'past' } });
    expect(by.interest).toMatchObject({ text: '1 with no interest account', pick: { needs: 'interest' } });
    expect(by.wiring).toMatchObject({ text: '1 to check the wiring', pick: { needs: 'wiring' } });
    expect(by.offers).toMatchObject({ text: 'terms for 3 in Asset Management', pick: { offers: true } });
    expect(by.closed).toMatchObject({ text: '2 closed not shown', pick: { status: 'all' } });
    const none = summaryParts([L({ principalPaid: 0, interestPaid: 0, debtService: 0 })], { from: '2026-11-01', to: '2026-11-30', asOf: '2026-11-30' });
    expect(none.find((p) => p.key === 'paid').text).toBe('nothing posted in November');
  });

  it('expects the monthly payment only over whole months, and only when it differs', () => {
    expect(periodMonths('2026-11-01', '2026-11-30')).toBe(1);
    expect(periodMonths('2026-10-01', '2026-12-31')).toBe(3);
    expect(periodMonths('2026-10-01', '2026-10-06')).toBeNull();
    expect(periodMonths('2026-10-02', '2026-10-31')).toBeNull();
    const r = { monthlyPayment: 5995.51, debtService: 5995.51 };
    expect(expectedPaid(r, 1)).toBeNull();
    expect(expectedPaid({ ...r, debtService: 4000 }, 1)).toBe(5995.51);
    expect(expectedPaid({ ...r, debtService: 4000 }, 3)).toBe(17986.53);
    expect(expectedPaid({ ...r, debtService: 4000 }, null)).toBeNull();
    expect(expectedPaid({ ...r, debtService: 4000, closed: true }, 1)).toBeNull();
    expect(expectedPaid({ monthlyPayment: null, debtService: 4000 }, 1)).toBeNull();
  });
  it('says what a DSCR left out or put in', () => {
    expect(coverageNotes({ dscrNotes: [{ lender: 'City National Bank', why: 'line', amount: 492002.47 }, { lender: 'PNC', why: 'unknown', amount: 0 }] }))
      .toEqual(['City National Bank: 492,002.47 repaid on the credit line is left out: it is drawn again.', 'PNC: not counted: no payment is on the ledger and none is typed.']);
    expect(coverageNotes({})).toEqual([]);
  });

  it('a rate keeps the digits it was typed with', () => {
    expect([6.125, 6.1, 4, 0, null].map(ratePctText)).toEqual(['6.125%', '6.10%', '4.00%', '0.00%', '']);
  });
});
