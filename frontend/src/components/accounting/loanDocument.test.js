import { describe, it, expect } from 'vitest';
import { buildFrom, canKeep, lineDate, scheduleFromLines, termsFromRows } from './loanDocument';
import { buildSchedule, footingGaps } from './loanMath';
import { formatAmount } from './Amount';

// The lender's own schedule, read by rules (Neil, 12/31/2026). The four
// layouts are the ones our lenders' PDFs really use; the figures are made up.
const m = (n) => formatAmount(n);
const us = (d, sep = '/') => `${d.slice(5, 7)}${sep}${d.slice(8, 10)}${sep}${d.slice(0, 4)}`;
const loan = (over = {}) => buildSchedule({ principal: 2000000, ratePct: 4.25, termMonths: 120, amortMonths: 300, ioMonths: 24, firstPaymentDate: '2022-05-13', dayCount: 'actual/360', paymentType: 'level', paymentSizing: 'typed', paymentAmount: 10900.55, ...over }).rows;
const same = (got, want) => {
  expect(got).toHaveLength(want.length);
  got.forEach((r, i) => { ['date', 'interest', 'balance'].forEach((k) => expect(r[k]).toBe(want[i][k])); });
};

describe('a lender\'s schedule, read from its lines', () => {
  it('payment, interest, principal, balance - with yearly totals between, and interest-only years first', () => {
    const rows = loan();
    const lines = ['AMORTIZATION SCHEDULE', '$2,000,000.00 04-13-2022 04-13-2032 12300000 4A / 200', 'Interest Rate: 4.250 Calculation Method: 365/360 U.S. Rule', 'Number Date Amount Paid Paid Balance'];
    rows.forEach((r, i) => {
      lines.push(`${r.n} ${us(r.date, '-')} ${m(r.interest + r.principal + r.balloon)} ${m(r.interest)} ${m(r.principal + r.balloon)} ${m(r.balance)}`);
      if (i % 12 === 7) lines.push(`${r.date.slice(0, 4)} TOTALS: 96,055.56 90,055.56 6,000.00`);
    });
    const got = scheduleFromLines(lines);
    same(got, rows);
    expect(footingGaps(got)).toEqual([]);
    const terms = termsFromRows(got);
    expect(terms).toMatchObject({ principal: 2000000, ratePct: 4.25, dayCount: 'actual/360', ioMonths: 24, termMonths: 120, paymentType: 'level', paymentAmount: 10900.55, firstPaymentDate: '2022-05-13' });
    // ... and what it says builds the same schedule in Nexus, to the cent.
    same(buildSchedule(buildFrom(terms, { amortMonths: 360, paymentSizing: 'standard' })).rows, rows);
  });

  it('a swap desk\'s order: days, number, date, principal, balance, interest, payment', () => {
    // The first payment was moved off a weekend: the loan is still due on the 13th.
    const rows = loan({ ioMonths: 0, paymentType: 'principal', amortMonths: 400 }).map((r, i) => (i ? r : { ...r, date: '2022-05-16' }));
    const lines = ['Beginning Notional: $ 2,000,000.00', '0 04/13/2022 n/a $ 2,000,000.00',
      ...rows.map((r) => `30 ${r.n} ${us(r.date)} $ ${m(r.principal + r.balloon)} $ ${m(r.balance)} $ ${m(r.interest)} $ ${m(r.interest + r.principal + r.balloon)}`)];
    const got = scheduleFromLines(lines);
    same(got, rows);
    expect(termsFromRows(got)).toMatchObject({ paymentType: 'principal', dayCount: 'actual/360', ratePct: 4.25, firstPaymentDate: '2022-05-13' });
  });

  it('an Excel template: a beginning and an ending balance, a dash for no extra, and zeros after it is paid off', () => {
    const rows = loan({ termMonths: 24, amortMonths: 24, ioMonths: 0, dayCount: '30/360', paymentSizing: 'exact', firstPaymentDate: '2022-08-01' });
    let before = 2000000;
    let total = 0;
    const lines = rows.map((r) => {
      total += r.interest;
      const line = `${r.n} ${us(r.date)} $ ${m(before)} $ ${m(r.payment)} $ - $ ${m(r.payment)} $ ${m(r.principal)} $ ${m(r.interest)} $ ${m(r.balance)} $ ${m(total)}`;
      before = r.balance;
      return line;
    });
    for (let i = 1; i <= 12; i += 1) lines.push(`${24 + i} ${i}/1/2025 0.00 ${m(rows[0].payment)} - 0.00 0.00 0.00 0.00 ${m(total)}`);
    same(scheduleFromLines(lines), rows);
  });

  it('a statement that carries the lender\'s own words between the date and the figures', () => {
    const rows = loan({ termMonths: 36, amortMonths: 36, ioMonths: 0 });
    const lines = ['04/13/2022 Loan $0.00 $0.00 $0.00 $2,000,000.00',
      ...rows.map((r) => `${us(r.date)} Scheduled $${m(r.interest + r.principal + r.balloon)} $${m(r.interest)} $${m(r.principal + r.balloon)} $${m(r.balance)}`),
      '9/2/25, 10:58 PM Amortization Schedule - Roll Off Truck 09/03/2025'];
    same(scheduleFromLines(lines), rows);
  });

  it('is never read when its figures do not prove it: a statement, a letter, a garbled scan', () => {
    expect(scheduleFromLines(['Mar-ZD 24,063.10 16,582.22', 'Statement Date 12/01/2026 Payment 22,458.22 Balance 3,030,377.40'])).toBeNull();
    expect(scheduleFromLines(loan().slice(0, 40).map((r, i) => `${us(r.date)} ${m(r.payment)} ${m(r.interest)} ${m(r.principal + i * 7)} ${m(r.balance - i * 31)}`))).toBeNull();
    expect(scheduleFromLines([])).toBeNull();
    expect(termsFromRows([])).toEqual({});
  });

  it('a floating rate is left out rather than guessed', () => {
    const rows = loan().map((r, i) => ({ ...r, interest: Math.round(r.interest * (1 + (i % 9) / 40) * 100) / 100 }));
    expect(termsFromRows(rows).ratePct).toBeUndefined();
    expect(termsFromRows(rows).dayCount).toBeUndefined();
  });

  it('dates as lenders print them, and the files it takes', () => {
    expect(['01-Apr-20', '2-Nov-2020', '05/02/2017', '9/1/22', 'Jan 1, 2026'].map(lineDate)).toEqual(['2020-04-01', '2020-11-02', '2017-05-02', '2022-09-01', '2026-01-01']);
    expect(['a.PDF', 'b.docx', 'c.xlsx', 'd.png', 'e.exe', 'f'].map(canKeep)).toEqual([true, true, true, true, false, false]);
  });
});
