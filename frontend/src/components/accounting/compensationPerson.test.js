import { describe, it, expect, beforeEach } from 'vitest';
import {
  annualOf, BONUS_MODES, bonusesByYear, bonusPeers, bonusRound, bonusWorkout, firstName, lifeTotals, monthBars, partAccounts, rateAt, readBonusDraft,
  taxRate, vendorsFor, writeBonusDraft, yearRows,
} from './compensationPerson';
import { rowKey } from './compensationModel';
import { acct, totals } from './compensationTestKit';

// Employee Compensation, one person and the bonus round (Neil, 12/17/2026:
// "see an individual employee in a very clear manner ... analyze and calculate
// how much of a bonus we want to give and what they've earned to date as well
// as what may have been spent on their behalf"): the pure side of the
// one-person page and the Bonuses worksheet. Made-up people throughout.

const entry = (effectiveDate, rate, o = {}) => ({ effectiveDate, payType: 'hourly', rate, currency: 'USD', ...o });
// Hired 03/14/2022 at $22.00; raised 01/01/2024, 07/01/2025 and 07/01/2026 (newest first, as People sends it).
const jordanPay = { email: 'jordan@x.com', code: 'E-0112', name: 'Jordan Avery', employmentType: 'full_time', startDate: '2022-03-14', payType: 'hourly', rate: 27.5, currency: 'USD', annualBase: 57200,
  history: [entry('2026-07-01', 27.5), entry('2025-07-01', 26), entry('2024-01-01', 25), entry('2022-03-14', 22)] };
const samPay = { email: 'sam@x.com', code: 'C-203', name: 'Sam Okafor', employmentType: 'contractor', startDate: '2024-10-01', payType: 'hourly', rate: 40, currency: 'USD', annualBase: 83200, history: [entry('2024-10-01', 40)] };
const priyaPay = { email: 'priya@x.com', code: 'C-211', name: 'Priya Nair', employmentType: 'contractor', startDate: '2025-02-03', payType: 'salary', rate: 95000, currency: 'INR', annualBase: 1140000,
  history: [entry('2026-04-01', 95000, { payType: 'salary', currency: 'INR' }), entry('2025-02-03', 85000, { payType: 'salary', currency: 'INR' })] };
// What GET /accounting/compensation/person answers for Jordan.
const year = (key, o) => ({ key, values: totals(o), accounts: { bonus: o.bonus ? [acct('61908', 'Bonus', o.bonus)] : [] }, workersComp: [] });
const jordan = {
  code: 'E-0112', name: 'Jordan Avery', today: '2026-12-17', from: '2026-01-01', to: '2026-12-31', through: '2026-12-17',
  years: [year('2022', { payroll: 34000, bonus: 2000, health: 4000, socsec: 2232, support: 4000 }), year('2023', { payroll: 46000, bonus: 3000, health: 6000, socsec: 3038, support: 5000 }),
    year('2026', { payroll: 55860, bonus: 4000, health: 6480, socsec: 3711.32, support: 6575 })],
  months: [{ key: '2026-01', values: totals({ payroll: 4000, health: 500, support: 500 }), accounts: {} }, { key: '2026-02', values: totals({ payroll: 8000, health: 1000, support: 1000 }), accounts: {} },
    { key: '2026-03', values: totals({ support: -40 }), accounts: {} }],
  vendors: [{ vendor: 'V-1', name: 'Shell', part: 'support', amount: 4870, accounts: [{ account: '63203', title: 'Fuel', amount: 4870 }] },
    { vendor: 'V-2', name: 'Chevron', part: 'support', amount: 100, accounts: [{ account: '63203', title: 'Fuel', amount: 100 }] },
    { vendor: 'V-3', name: 'Acme Staffing', part: 'fees', amount: 900, accounts: [{ account: '61107', title: 'Bookkeeping', amount: 900 }] },
    { vendor: 'V-4', name: 'JORDAN AVERY ', part: 'fees', amount: 300, accounts: [{ account: '61107', title: 'Bookkeeping', amount: 300 }] }],
};

describe('compensationPerson - the person and their years', () => {
  it('takes the first name for the page\'s sentences', () => {
    expect([firstName('Jordan Avery'), firstName('  Priya   Nair '), firstName(''), firstName(null)]).toEqual(['Jordan', 'Priya', 'This person', 'This person']);
  });

  it('finds the rate in force on a day, and what a year of it comes to', () => {
    expect(rateAt(jordanPay, '2026-12-17').rate).toBe(27.5);
    expect(rateAt(jordanPay, '2026-06-30').rate).toBe(26);
    expect(rateAt(jordanPay, '2023-12-31').rate).toBe(22);
    // Before the first rate on record: none, never a guess.
    expect(rateAt(jordanPay, '2022-03-13')).toBeNull();
    expect(rateAt(null, '2026-01-01')).toBeNull();
    // "Since always" ('' as its day) is in force on every day.
    expect(rateAt({ history: [entry('2025-01-01', 30), entry('', 28)] }, '2019-05-05').rate).toBe(28);
    // An hourly rate x the year's hours, a monthly salary x 12.
    expect(annualOf(entry('2026-07-01', 27.5))).toBe(57200);
    expect(annualOf(entry('2026-07-01', 27.5), 2000)).toBe(55000);
    expect(annualOf(entry('2026-04-01', 95000, { payType: 'salary' }))).toBe(1140000);
    expect(annualOf(null)).toBe(0);
  });

  it('lays the years out oldest first: the year they started says the day, the running year says so far', () => {
    const rows = yearRows(jordan, jordanPay);
    expect(rows.map((r) => r.label)).toEqual(['2022, From 03/14', '2023', '2026 So Far']);
    expect(rows.map((r) => [r.year, r.from, r.to, r.now])).toEqual([['2022', '2022-01-01', '2022-12-31', false], ['2023', '2023-01-01', '2023-12-31', false], ['2026', '2026-01-01', '2026-12-17', true]]);
    // The rate at each year's end, and a year of it.
    expect(rows.map((r) => [r.rate.rate, r.base])).toEqual([[22, 45760], [22, 45760], [27.5, 57200]]);
    // The figures are the server's as they came.
    expect(rows[2].values.allIn).toBe(jordan.years[2].values.allIn);
    expect(rows[2].accounts.bonus[0].amount).toBe(4000);
    // Hired on January 1, or with no start date in People: the first year is just the year.
    expect(yearRows(jordan, { ...jordanPay, startDate: '2022-01-01' })[0].label).toBe('2022');
    expect(yearRows(jordan, null)[0]).toMatchObject({ label: '2022', rate: null, base: 0 });
    expect(yearRows(null, jordanPay)).toEqual([]);
  });

  it('adds every year up', () => {
    const life = lifeTotals(yearRows(jordan, jordanPay));
    expect(life).toEqual({ paid: 144860, bonus: 9000, onTop: 25461.32, support: 15575, allIn: 185896.32 });
    expect(life.allIn).toBe(Math.round((life.paid + life.onTop + life.support) * 100) / 100);
    expect(lifeTotals([])).toEqual({ paid: 0, bonus: 0, onTop: 0, support: 0, allIn: 0 });
  });

  it('draws the months against the tallest one, never below zero', () => {
    const bars = monthBars(jordan);
    expect(bars.map((m) => m.key)).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(bars[1].parts).toEqual([8000, 1000, 1000]);
    expect(bars[1].share).toEqual([0.8, 0.1, 0.1]);
    expect(bars[0].share).toEqual([0.4, 0.05, 0.05]);
    // A month of credits only draws nothing.
    expect(bars[2].parts).toEqual([0, 0, 0]);
    expect(bars[2].share).toEqual([0, 0, 0]);
    expect(monthBars({ months: [{ key: '2026-04', values: {} }] })[0].share).toEqual([0, 0, 0]);
    expect(monthBars(null)).toEqual([]);
  });

  it('reads the accounts of one part of a line, this period beside the one before, the largest first', () => {
    const subject = { accounts: {
      cur: { otherBenefits: [acct('61802', 'Admin Application (DS)', 540, 'support'), acct('63203', 'Fuel', 4000, 'support'), acct('63203', 'Fuel', 870, 'support'), acct('61107', 'Bookkeeping', 1200, 'fees')] },
      prior: { otherBenefits: [acct('63203', 'Fuel', 4500, 'support'), acct('63116', 'Devices & Accessories', 745, 'support')] },
    } };
    expect(partAccounts(subject, 'otherBenefits', 'support')).toEqual([
      { account: '63203', title: 'Fuel', amount: 4870, prior: 4500 },
      { account: '61802', title: 'Admin Application (DS)', amount: 540, prior: 0 },
      { account: '63116', title: 'Devices & Accessories', amount: 0, prior: 745 },
    ]);
    expect(partAccounts(subject, 'otherBenefits', 'fees').map((a) => a.account)).toEqual(['61107']);
    expect(partAccounts(subject, 'otherBenefits', 'advances')).toEqual([]);
    expect(partAccounts(null, 'otherBenefits', 'fees')).toEqual([]);
  });

  it('names the vendors an account was paid through - another vendor only, never the person themselves', () => {
    expect(vendorsFor(jordan, '63203', 'support')).toBe('Shell and Chevron');
    // The same account under another part is another question.
    expect(vendorsFor(jordan, '63203', 'fees')).toBe('');
    // Fees booked to the person's own vendor record say nothing; the staffing vendor is named.
    expect(vendorsFor(jordan, '61107', 'fees', 'Jordan Avery')).toBe('Acme Staffing');
    expect(vendorsFor({ vendors: [jordan.vendors[3]] }, '61107', 'fees', 'jordan avery')).toBe('');
    const many = { vendors: ['A Co', 'B Co', 'C Co', 'D Co', 'A Co'].map((name, i) => ({ vendor: `V${i}`, name, part: 'support', accounts: [{ account: '63106' }] })) };
    expect(vendorsFor(many, '63106', 'support')).toBe('A Co, B Co and 2 more');
    expect(vendorsFor(null, '63106', 'support')).toBe('');
  });

  it('files Nexus\'s own bonus records under the year they pay in', () => {
    const by = bonusesByYear([{ date: '2026-06-26', amount: 1500 }, { date: '2025-12-19', amount: 2500 }, { date: '2026-11-20', amount: 2500 }]);
    expect([...by.keys()]).toEqual(['2026', '2025']);
    expect(by.get('2026').map((b) => b.amount)).toEqual([1500, 2500]);
    expect(bonusesByYear(null).size).toBe(0);
  });
});

describe('compensationPerson - a bonus being thought about', () => {
  // 50,000 of gross pay with 4,000 of employer payroll taxes: 8 cents on the dollar.
  const cur = totals({ payroll: 46000, bonus: 4000, socsec: 3100, medicare: 725, futa: 42, suta: 126, ett: 7, health: 6480, support: 6575 });

  it('works the payroll taxes out from the person\'s own period', () => {
    expect([cur.totalPayroll, cur.totalTaxes]).toEqual([50000, 4000]);
    expect(taxRate(cur)).toBe(0.08);
    expect([taxRate(totals({ fees: 38400 })), taxRate(null)]).toEqual([0, 0]);
  });

  it('reads the same bonus typed as an amount, a percent of base or weeks of pay', () => {
    expect(BONUS_MODES.map((m) => m.label)).toEqual(['Amount', '% of Base', 'Weeks of Pay']);
    const amount = bonusWorkout({ mode: 'amount', value: 2860, pay: jordanPay, cur, lastYearBonus: 3815.12 });
    expect(amount).toEqual({ amount: 2860, currency: 'USD', usd: true, base: 57200, pctOfBase: 5, weeks: 2.6, taxRate: 0.08, taxes: 228.8, cost: 3088.8,
      periodBonuses: 6860, vsLastYear: 3044.88, allIn: 70143.8 });
    // 5% of a 57,200 base, and 2.6 weeks of it, are the same 2,860.
    expect(bonusWorkout({ mode: 'pct', value: 5, pay: jordanPay, cur }).amount).toBe(2860);
    expect(bonusWorkout({ mode: 'weeks', value: 2.6, pay: jordanPay, cur }).amount).toBe(2860);
    expect(bonusWorkout({ mode: 'weeks', value: 2, pay: jordanPay, cur }).amount).toBe(2200);
    // The cost is the bonus and the payroll taxes the company adds; All In takes the cost, not the bonus alone.
    expect(amount.cost).toBe(amount.amount + amount.taxes);
    expect(amount.allIn).toBe(Math.round((cur.allIn + amount.cost) * 100) / 100);
    // Last year not read yet: nothing to set it against, and no guess.
    expect(bonusWorkout({ value: 2860, pay: jordanPay, cur }).vsLastYear).toBeNull();
    // Nothing typed, a negative, or no pay rate in People: zeros, never a NaN.
    expect(bonusWorkout({ value: -50, pay: jordanPay, cur })).toMatchObject({ amount: 0, taxes: 0, cost: 0, pctOfBase: 0, periodBonuses: 4000 });
    expect(bonusWorkout({ mode: 'pct', value: 5, pay: { currency: 'USD' }, cur })).toMatchObject({ amount: 0, base: 0, pctOfBase: null, weeks: null });
    expect(bonusWorkout()).toMatchObject({ amount: 0, currency: 'USD', usd: true, cost: 0, periodBonuses: null, allIn: null });
  });

  it('adds no payroll tax to a contractor\'s bonus', () => {
    // Even with payroll taxes somehow on the row: a fee carries none.
    const w = bonusWorkout({ value: 1000, pay: samPay, cur });
    expect(w).toMatchObject({ amount: 1000, taxRate: 0, taxes: 0, cost: 1000, usd: true, periodBonuses: 5000 });
  });

  it('keeps rupees in rupees: no payroll tax, and nothing set beside the ledger\'s dollars', () => {
    const w = bonusWorkout({ mode: 'pct', value: 10, pay: priyaPay, cur: totals({ fees: 13680, support: 1510 }), lastYearBonus: 0 });
    expect(w).toMatchObject({ amount: 114000, currency: 'INR', usd: false, base: 1140000, pctOfBase: 10, weeks: 5.2, taxRate: 0, taxes: 0, cost: 114000 });
    expect([w.periodBonuses, w.vsLastYear, w.allIn]).toEqual([null, null, null]);
    // An employee paid in another currency is the same: there is no US payroll behind the pay.
    expect(bonusWorkout({ value: 5000, pay: { ...priyaPay, employmentType: 'full_time' }, cur }).taxRate).toBe(0);
  });

  it('sets a person\'s bonuses among the people they work with', () => {
    const row = (name, bonus, o = {}) => ({ name, company: 'c1', department: 'Operations', cur: { bonus }, ...o });
    const rows = [row('A', 250), row('B', 5000), row('C', 0), row('D', 2500), row('E', 750), row('F', 9999, { department: 'Accounting' }), row('G', 9999, { company: 'c2' }),
      row('H', 9999, { offLedger: true }), row('I', 9999, { priorOnly: true })];
    expect(bonusPeers(rows, rows[0])).toEqual({ department: 'Operations', people: 5, given: 4, low: 250, high: 5000, middle: 1625 });
    // An odd count: the middle one.
    expect(bonusPeers(rows.filter((r) => r.name !== 'E'), rows[0])).toMatchObject({ people: 4, given: 3, middle: 2500 });
    // Nobody with a bonus: counted, nothing made up.
    expect(bonusPeers([row('A', 0), row('B', 0)], row('A', 0))).toEqual({ department: 'Operations', people: 2, given: 0, low: 0, high: 0, middle: 0 });
    // Alone in the department, or no department: nothing to compare with.
    expect(bonusPeers(rows, rows[5])).toBeNull();
    expect(bonusPeers(rows, row('Z', 1, { department: '' }))).toBeNull();
  });
});

describe('compensationPerson - the bonus round is a scratchpad', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('keeps what is typed in this browser, for the person signed in, and nowhere else', () => {
    expect(readBonusDraft('Reviewer@x.com')).toEqual({});
    writeBonusDraft('Reviewer@x.com', { 'E-0112': 2500, 'C-211': 50000, 'E-0140': 0, 'E-0131': -5 });
    // Zeros and negatives are not kept; the key is the person's, whatever the case.
    expect(readBonusDraft('reviewer@x.com')).toEqual({ 'E-0112': 2500, 'C-211': 50000 });
    expect(Object.keys(window.localStorage)).toEqual(['nx-comp-bonus-draft:reviewer@x.com']);
    // Somebody else signed in to the same browser sees none of it.
    expect(readBonusDraft('other@x.com')).toEqual({});
    // Cleared: nothing is left behind.
    writeBonusDraft('reviewer@x.com', {});
    expect(window.localStorage.length).toBe(0);
    // A value somebody tampered with reads as nothing, never a throw.
    window.localStorage.setItem('nx-comp-bonus-draft:reviewer@x.com', '{not json');
    expect(readBonusDraft('reviewer@x.com')).toEqual({});
    window.localStorage.setItem('nx-comp-bonus-draft:reviewer@x.com', '"a string"');
    expect(readBonusDraft('reviewer@x.com')).toEqual({});
    window.localStorage.setItem('nx-comp-bonus-draft:reviewer@x.com', JSON.stringify({ 'E-1': '1500', 'E-2': 'abc' }));
    expect(readBonusDraft('reviewer@x.com')).toEqual({ 'E-1': 1500 });
  });

  it('adds the round up for the people paid in dollars, and counts other currencies apart', () => {
    const rows = [
      { code: 'E-0112', name: 'Jordan Avery', pay: jordanPay, cur: totals({ payroll: 46000, bonus: 4000, socsec: 4000 }) },
      { code: 'c-203', name: 'Sam Okafor', pay: samPay, cur: totals({ fees: 38400 }) },
      { code: 'C-211', name: 'Priya Nair', pay: priyaPay, cur: totals({ fees: 13680 }) },
      { code: 'C-212', name: 'Rahul Mehta', pay: { ...priyaPay, code: 'C-212', name: 'Rahul Mehta' }, cur: totals() },
      { code: 'E-0098', name: 'Maya Castillo', pay: { ...jordanPay, code: 'E-0098' }, cur: totals({ payroll: 50000, bonus: 2500, socsec: 4200 }) },
    ];
    const draft = { 'E-0112': 2500, 'c-203': 1000, 'C-211': 50000, 'C-212': 25000 };
    const round = bonusRound(rows, draft, { 'E-0112': 3815.12, 'E-0098': 2446.25 }, rowKey);
    // Each row carries what is typed for it and what that comes to.
    expect(round.rows.map((r) => [r.name, r.add, r.round.cost, r.bonusLastYear])).toEqual([
      ['Jordan Avery', 2500, 2700, 3815.12], ['Sam Okafor', 1000, 1000, 0], ['Priya Nair', 50000, 50000, 0], ['Rahul Mehta', 25000, 25000, 0], ['Maya Castillo', 0, 0, 2446.25],
    ]);
    // Dollars: 2,500 + 1,000 typed for two people; 200 of payroll taxes on the employee's alone.
    expect(round.usd).toEqual({ given: 6500, givenPeople: 2, lastYear: 6261.37, add: 3500, cost: 3700, people: 2 });
    // Rupees are never added to dollars.
    expect(round.other).toEqual([{ currency: 'INR', add: 75000, people: 2 }]);
    // Last year not read yet: every row says so (null), and the total stays zero.
    const unread = bonusRound(rows, draft, null, rowKey);
    expect(unread.rows.every((r) => r.bonusLastYear === null)).toBe(true);
    expect(unread.usd.lastYear).toBe(0);
    expect(unread.rows[0].round.vsLastYear).toBeNull();
    // Nothing typed: nothing counted.
    expect(bonusRound(rows, {}, null, rowKey)).toMatchObject({ usd: { add: 0, cost: 0, people: 0 }, other: [] });
    expect(bonusRound(null, null, null, rowKey)).toEqual({ rows: [], usd: { given: 0, givenPeople: 0, lastYear: 0, add: 0, cost: 0, people: 0 }, other: [] });
  });
});
