import { describe, it, expect } from 'vitest';
import {
  buildingHint, COLUMN_LINES, combine, coveredLabel, drillAccounts, drillSpec, emptyReason, groupRows, hasWorkedOutPart, HOUR_COLUMNS, hoursOf, hoursRange,
  HOW_TO_READ, isContractor, leafLines, leafSpecs, LINES, loadErrorMessage, MAX_DRILL_ACCOUNTS, missingWords, monthsBetween, moreOrLess, periodLabel,
  periodPhrase, periodShort, PERIODS, presetOf, presetRange, priorHeading, priorShort, priorWords, rowKey, statementRows, statementTable, VIEWS,
  visibleRows, vsPrior, wholeDollars, withHours, worksAs,
} from './compensationModel';
import { acct, totals } from './compensationTestKit';

// Employee Compensation, rebuilt from the ledger after the 10/27 call with
// Charmi (items 11-19): Intacct's report lines, Time Clock hours beside them,
// the groupings, the accounts behind a figure, one person's statement.

// Valinda Cranfill's 2026 as the backend sends it (Intacct's figures, with the
// 12/17/2026 sums the server adds: paid / onTop / support / allIn).
const valinda = {
  code: 'E-0084', name: 'Valinda Cranfill', email: 'valinda@x.com', company: 'c1', companyName: 'Oversite Management, Inc', department: 'Operations', title: 'Area Manager III',
  cur: totals({ bonus: 850, payroll: 52123.06, k401: 2520.31, health: 3249.75, support: 1087.16, futa: 42, medicare: 665.4, socsec: 2845.15, suta: 217, ett: 7,
    dedHealth: -5854.22, fedWh: -2693, medicareWh: -665.4, socsecWh: -2845.15, sdi: -596.57, stateWh: -563.02, pjGross: 52973.06 }, { workersComp: 1854.06 }),
  prior: totals({ bonus: 3500, payroll: 57176.84, support: 27004.72, pjGross: 60676.84 }),
  accounts: {
    cur: {
      bonus: [acct('61908', 'Bonus', 850)],
      payroll: [acct('61910', 'Salary', 52123.06)],
      health: [acct('61903', 'Health Insurance', 3249.75, '', 'd')],
      dedHealth: [acct('61903', 'Health Insurance', -5854.22, '', 'c')],
      otherBenefits: [acct('63203', 'Fuel', 1087.16, 'support')],
    },
    prior: { otherBenefits: [acct('63203', 'Fuel', 27004.72, 'support')] },
  },
  workersComp: { cur: [{ year: 2026, ratePct: 3.5, rateYear: 2026, gross: 52973.06, amount: 1854.06 }], prior: [] },
  hasRate: true, inPeople: true,
};
const pat = { code: 'GG-001', name: 'Pat Hourly', companyName: 'Greens Global', company: 'c2', department: 'Maintenance', cur: totals({ payroll: 1000, pjGross: 1000 }), prior: totals(),
  accounts: { cur: { payroll: [acct('61905', 'Hourly', 1000)] }, prior: {} }, workersComp: { cur: [], prior: [] } };
// A contractor who also bills through a staffing vendor, with a card and an advance (made up).
const casey = { code: 'C-900', name: 'Casey Contract', companyName: 'Greens Global', company: 'c2', department: 'Accounting',
  cur: totals({ fees: 38400, support: 360, advances: 600, advancesGiven: 1000, advancesRepaid: 400 }), prior: totals({ fees: 30000 }),
  accounts: { cur: { otherBenefits: [acct('61107', 'Professional Services - Bookkeeping', 30000, 'fees'), acct('61108', 'Professional Services - General', 8400, 'fees'),
    acct('61802', 'Admin Application (DS)', 360, 'support'), acct('63306', 'Cash Advance', 600, 'advances')] },
  prior: { otherBenefits: [acct('61107', 'Professional Services - Bookkeeping', 30000, 'fees')] } }, workersComp: { cur: [], prior: [] } };

describe('compensationModel', () => {
  it('counts months, turns minutes into hours, and reads Time Clock only for months that have started', () => {
    expect(monthsBetween('2025-11', '2026-02')).toBe(4);
    expect(monthsBetween('2026-03', '2026-02')).toBe(0);
    expect(hoursOf(90)).toBe(1.5);
    const oct = new Date(2026, 9, 28);
    expect(hoursRange(['2026-01', '2026-12'], oct)).toEqual(['2026-01', '2026-10']);
    expect(hoursRange(['2025-01', '2025-12'], oct)).toEqual(['2025-01', '2025-12']);
    expect(hoursRange(['2026-11', '2026-12'], oct)).toBeNull();
  });

  it('has no Personal Hours and labels the hours as Time Clock\'s (items 11 and 15)', () => {
    expect(HOUR_COLUMNS.map((c) => c.label)).toEqual(['Regular Hours (Time Clock)', 'Overtime Hours (Time Clock)', 'Sick Hours (Time Clock)', 'Vacation Hours (Time Clock)']);
    expect(JSON.stringify(LINES)).not.toMatch(/personal/i);
  });

  it('lays out Intacct\'s report lines, the totals made of their parts', () => {
    expect(LINES.map((l) => l.label)).toEqual(expect.arrayContaining(['Bonus', 'Salaried / Hourly Payroll', 'Total Payroll Expenses', '401(k) Contribution (Company)', 'Health Insurance (Company)',
      'Other Benefits', 'Total Benefits', 'FUTA', 'Medicare', 'Social Security', 'SUTA', 'CA Employment Training Tax', "Workers' Comp", 'Total Employer Expenses',
      'Health Insurance (Employee Deduction)', '401(k) (Employee Deduction)', 'Overtime Payroll', 'Federal Withholding', 'Medicare (Employee)', 'Social Security (Employee)', 'SDI', 'State Withholding', 'Employee Net Pay']));
    expect(leafLines('totalPayroll')).toEqual(['bonus', 'payroll', 'overtime']);
    // Intacct: Other Benefits is outside Total Benefits, inside Total Employer Expenses.
    expect(leafLines('totalBenefits')).toEqual(['k401', 'health']);
    expect(leafLines('totalEmployer')).toEqual(expect.arrayContaining(['otherBenefits', 'workersComp', 'k401', 'futa']));
    // 12/17/2026: Net Pay is the payroll journal's, worked out on the server - it is no longer the sum of the ledger's lines.
    expect(LINES.find((l) => l.key === 'netPay')).toMatchObject({ worked: true });
    expect(leafLines('netPay')).toEqual(['netPay']);
  });

  it('reads the same lines a second way: paid to them, paid on top, spent in support, all in (12/17/2026)', () => {
    // The five that lead the list, in order; everything else is a column still, off until picked.
    expect(LINES.filter((l) => l.shown).map((l) => l.key)).toEqual(['paid', 'bonus', 'onTop', 'support', 'allIn']);
    expect(LINES.find((l) => l.key === 'bonus').list).toBe('Of Which Bonuses');
    // Paid = the payroll lines and the FEES part of Other Benefits; support = the rest of it that is not an advance.
    expect(leafSpecs('paid')).toEqual([{ line: 'bonus' }, { line: 'payroll' }, { line: 'overtime' }, { line: 'otherBenefits', part: 'fees' }]);
    expect(leafSpecs('support')).toEqual([{ line: 'otherBenefits', part: 'support' }]);
    expect(leafSpecs('advances')).toEqual([{ line: 'otherBenefits', part: 'advances' }]);
    expect(leafLines('onTop')).toEqual(['k401', 'health', 'futa', 'medicare', 'socsec', 'suta', 'ett', 'otherTaxes', 'workersComp']);
    // Regular Pay is Payroll less its Sick and Vacation parts: the accounts with no part.
    expect(leafSpecs('regular')).toEqual([{ line: 'payroll', part: '' }]);
    expect(leafSpecs('sick')).toEqual([{ line: 'payroll', part: 'sick' }]);
    // What payroll credited to Payroll Liability stands behind Employee Net Pay, never as a column.
    expect(COLUMN_LINES.map((l) => l.key)).not.toContain('netPayBooked');
    expect(COLUMN_LINES).toHaveLength(LINES.length - 1);
    // The employee's side of pay is read from the payroll journal alone.
    expect(LINES.filter((l) => l.payroll).map((l) => l.key)).toEqual(['dedHealth', 'ded401k', 'dedOther', 'fedWh', 'medicareWh', 'socsecWh', 'sdi', 'stateWh', 'paycheckOther', 'netPayBooked']);
    expect(VIEWS.map((v) => v.label)).toEqual(['By Person', 'By Company', 'By Department', 'Pay Changes', 'Bonuses']);
  });

  it('puts Time Clock hours beside each person by employee ID, and names Time Clock people missing from the ledger', () => {
    const hours = { people: [
      { employeeId: 'e-0084', name: 'Valinda Cranfill', regMin: 6000, otMin: 60, dtMin: 30, sickMin: 480, vacationMin: 0, payType: 'salary', rate: 5133.33 },
      { employeeId: 'GG-777', name: 'Only Punches', regMin: 600 },
      { employeeId: 'GG-778', name: 'No Hours', regMin: 0 },
    ] };
    const { rows, timeClockOnly } = withHours([valinda, pat], hours);
    expect(rows[0]).toMatchObject({ regMin: 6000, overtimeMin: 90, sickMin: 480, payType: 'salary', rate: 5133.33, codes: ['E-0084'], hoursIn: true });
    expect(rows[1]).toMatchObject({ regMin: 0, codes: ['GG-001'], hoursIn: true });
    expect(timeClockOnly).toEqual(['Only Punches']);
    expect(withHours([valinda], null).rows[0].hoursIn).toBe(false);
  });

  it('never puts hours or a rate on a ledger row whose People code names somebody else (12/17/2026)', () => {
    const hours = { people: [{ employeeId: 'E-0084', name: 'Somebody Else', regMin: 6000, otMin: 0, dtMin: 0, sickMin: 0, vacationMin: 0, payType: 'salary', rate: 9999 }] };
    const { rows, timeClockOnly } = withHours([{ ...valinda, nameMismatch: 'Somebody Else' }], hours);
    expect(rows[0]).toMatchObject({ regMin: 0, overtimeMin: 0, hoursIn: true, codes: ['E-0084'] });
    expect(rows[0].rate).toBeUndefined();
    // The hours are still somebody's: they are named as Time Clock's alone.
    expect(timeClockOnly).toEqual(['Somebody Else']);
    // The two rows that share the code keep keys of their own.
    expect(rowKey({ ...valinda, nameMismatch: 'Somebody Else' })).toBe('E-0084~ledger');
    expect(rowKey(valinda)).toBe('E-0084');
  });

  it('adds rows up into one, accounts merged, and groups by company or department', () => {
    const both = combine([valinda, pat]);
    expect(both.codes).toEqual(['E-0084', 'GG-001']);
    expect(both.cur.totalPayroll).toBe(53973.06);
    expect(both.people).toBe(2);
    // The server's sums add up across people like any line.
    expect([both.cur.paid, both.cur.onTop, both.cur.support, both.cur.allIn]).toEqual([53973.06, 11400.67, 1087.16, 66460.89]);
    // Somebody whose payroll journal could not be read is counted, and their take-home left out of the sum.
    const unread = { ...pat, code: 'GG-002', cur: totals({ payroll: 500 }) };
    expect(unread.cur.netPay).toBeNull();
    expect(combine([valinda, unread]).cur).toMatchObject({ netPay: valinda.cur.netPay, netPayUnknown: 1 });
    expect(combine([combine([valinda, unread]), unread]).cur.netPayUnknown).toBe(2);
    const groups = groupRows([valinda, pat], 'company');
    expect(groups.map((g) => [g.label, g.people, g.cur.totalPayroll])).toEqual([['Greens Global', 1, 1000], ['Oversite Management, Inc', 1, 52973.06]]);
    expect(groupRows([{ ...pat, department: '' }], 'department')[0].label).toBe('No Department');
  });

  it('finds the accounts behind a figure: totals through their parts, the health split by side, one Other Benefits account', () => {
    expect(drillSpec(valinda, 'bonus', 'cur')).toEqual({ employees: ['E-0084'], accounts: ['61908'], payroll: false });
    expect(drillSpec(valinda, 'totalPayroll', 'cur').accounts).toEqual(['61908', '61910']);
    expect(drillSpec(valinda, 'health', 'cur').accounts).toEqual(['61903:d']);
    // The employee's own side comes from the payroll journal alone, so its lines are asked from that journal.
    expect(drillSpec(valinda, 'dedHealth', 'cur')).toEqual({ employees: ['E-0084'], accounts: ['61903:c'], payroll: true });
    expect(drillSpec(valinda, 'totalDeductions', 'cur').payroll).toBe(true);
    expect(drillSpec(valinda, 'otherBenefits', 'cur', '63203').accounts).toEqual(['63203']);
    // Workers' comp is worked out on the gross wages: its lines are theirs.
    expect(drillSpec(valinda, 'workersComp', 'cur').accounts).toEqual(['61908', '61910']);
    expect(drillSpec(combine([valinda, pat]), 'payroll', 'cur')).toEqual({ employees: ['E-0084', 'GG-001'], accounts: ['61910', '61905'], payroll: false });
    expect(MAX_DRILL_ACCOUNTS).toBe(60);
  });

  it('opens a PART of a line by the accounts the server marked with that part (12/17/2026)', () => {
    // Fees are the part of Other Benefits marked 'fees' - never its support or its advances.
    expect(drillAccounts(casey, 'fees', 'cur').map((a) => [a.account, a.amount])).toEqual([['61107', 30000], ['61108', 8400]]);
    expect(drillSpec(casey, 'fees', 'cur')).toEqual({ employees: ['C-900'], accounts: ['61107', '61108'], payroll: false });
    // One account of the part, when one was clicked.
    expect(drillAccounts(casey, 'fees', 'cur', '61108').map((a) => a.amount)).toEqual([8400]);
    expect(drillSpec(casey, 'fees', 'cur', '61108').accounts).toEqual(['61108']);
    // An account that is not part of it opens nothing, whatever line it is on.
    expect(drillSpec(casey, 'fees', 'cur', '61802').accounts).toEqual([]);
    expect(drillSpec(casey, 'support', 'cur').accounts).toEqual(['61802']);
    expect(drillSpec(casey, 'advances', 'cur').accounts).toEqual(['63306']);
    // Paid to Them reaches the fees through the same part; All In leaves the advance out.
    expect(drillSpec(casey, 'paid', 'cur').accounts).toEqual(['61107', '61108']);
    expect(drillSpec(casey, 'allIn', 'cur').accounts).toEqual(['61107', '61108', '61802']);
    expect(drillSpec(casey, 'fees', 'prior').accounts).toEqual(['61107']);
    // Other Benefits itself is still every account of the line, as Intacct lays it out.
    expect(drillSpec(casey, 'otherBenefits', 'cur').accounts).toEqual(['61107', '61108', '61802', '63306']);
    // Regular Pay is the payroll accounts with no part.
    const mixed = { code: 'E-1', accounts: { cur: { payroll: [acct('61905', 'Hourly Payroll', 900), acct('61906', 'Sick Leave', 60, 'sick'), acct('61907', 'Vacation Leave', 40, 'vacation')] } } };
    expect(drillSpec(mixed, 'regular', 'cur').accounts).toEqual(['61905']);
    expect(drillSpec(mixed, 'sick', 'cur').accounts).toEqual(['61906']);
    expect(drillSpec(mixed, 'payroll', 'cur').accounts).toEqual(['61905', '61906', '61907']);
  });

  it('knows which figures carry Workers\' Comp, which is worked out and has no lines of its own', () => {
    expect(['onTop', 'allIn', 'totalEmployer'].map(hasWorkedOutPart)).toEqual([true, true, true]);
    expect(['workersComp', 'paid', 'support', 'totalPayroll', 'bonus'].map(hasWorkedOutPart)).toEqual([false, false, false, false, false]);
  });

  it('heads the columns like Intacct', () => {
    expect(periodLabel('2026-01-01', '2026-12-31')).toBe('Year Ending 12/31/2026');
    expect(periodLabel('2026-01-01', '2026-09-30')).toBe('01/01/2026 - 09/30/2026');
  });

  it('builds one person\'s statement in Intacct\'s layout: metrics, employer expenses, net pay, each group with its total', () => {
    const v = withHours([valinda], { people: [{ employeeId: 'E-0084', regMin: 6000, sickMin: 2400, payType: 'salary', rate: 4343.59 }] }).rows[0];
    const rows = statementRows(v);
    const labels = rows.map((r) => r.label);
    expect(rows.filter((r) => r.kind === 'section').map((r) => r.label)).toEqual(['Employee Metrics', 'Employer Expenses', 'Employee Net Pay']);
    expect(labels.slice(0, 12)).toEqual(['Employee Metrics', 'Rates', 'Hourly', 'Fixed (per month)', 'Hours Worked', 'Regular', 'Overtime', 'Total Hours Worked',
      'Accruals', 'Sick', 'Vacation', 'Total Accruals']);
    expect(rows.find((r) => r.label === 'Fixed (per month)')).toMatchObject({ kind: 'rate', cur: 4343.59, prior: null });
    expect(rows.find((r) => r.label === 'Hourly').cur).toBeNull();
    expect(rows.find((r) => r.label === 'Regular').cur).toBe(100);
    expect(rows.find((r) => r.label === 'Total Accruals')).toMatchObject({ kind: 'total', cur: 40, hours: true });
    const at = (l) => labels.indexOf(l);
    expect(at('Total Benefits')).toBeLessThan(at('Employer Payroll Taxes'));
    expect(at('Total Employer Payroll Taxes')).toBeLessThan(at('Other Benefits'));
    expect(at('63203 Fuel')).toBeLessThan(at('Total Other Benefits'));
    expect(at('Total Other Benefits')).toBeLessThan(at("Workers' Comp"));
    expect(at("Workers' Comp")).toBeLessThan(at('Total Employer Expenses'));
    expect(at('Deductions from Gross Pay')).toBeLessThan(at('Employee Taxes Withheld'));
    expect(labels).not.toContain('Other Payroll Taxes');
    expect(rows.find((r) => r.label === 'Total Benefits')).toMatchObject({ kind: 'total', cur: 5770.06 });
    expect(rows.find((r) => r.label === '63203 Fuel')).toMatchObject({ kind: 'account', key: 'otherBenefits', account: '63203', prior: 27004.72, cur: 1087.16 });
    // A heading carries its total, shown while it is folded (Intacct: "Other Benefits 1,087.16").
    expect(rows.find((r) => r.kind === 'heading' && r.label === 'Other Benefits')).toMatchObject({ key: 'otherBenefits', prior: 27004.72, cur: 1087.16 });
    expect(rows.find((r) => r.kind === 'section' && r.label === 'Employer Expenses')).toMatchObject({ key: 'totalEmployer', cur: 65460.89 });
    // Net Pay starts from the gross again, as Intacct's does.
    expect(rows.filter((r) => r.label === 'Total Payroll Expenses').map((r) => r.section)).toEqual(['employer', 'net']);
    expect(rows.find((r) => r.kind === 'total' && r.label === 'Employee Net Pay')).toMatchObject({ strong: true, cur: 39755.7 });
  });

  it('folds a section or a group down to its heading', () => {
    const rows = statementRows(valinda);
    const shown = (ids) => visibleRows(rows, new Set(ids)).map((r) => r.label);
    expect(visibleRows(rows, new Set())).toHaveLength(rows.length);
    const other = shown(['other']);
    expect(other).toContain('Other Benefits');
    expect(other).not.toContain('63203 Fuel');
    expect(other).not.toContain('Total Other Benefits');
    expect(other).toContain("Workers' Comp");
    const net = shown(['net']);
    expect(net.filter((l) => l === 'Employee Net Pay')).toHaveLength(1);
    expect(net).not.toContain('Deductions from Gross Pay');
    expect(shown([]).filter((l) => l === 'Employee Net Pay')).toHaveLength(2);
  });

  it('exports and prints the statement with every group open', () => {
    const t = statementTable(valinda, { name: 'Valinda Cranfill (E-0084)', curLabel: 'Year Ending 12/31/2026', priorLabel: 'Year Ending 12/31/2025' });
    expect(t.columns.map((c) => c.label)).toEqual(['Line', 'Year Ending 12/31/2025', 'Year Ending 12/31/2026']);
    expect(t.rows[0]).toEqual(['Employee Metrics', '', '']);
    expect(t.rows.find((r) => r[0].trim() === 'Bonus')).toEqual(['    Bonus', 3500, 850]);
    expect(t.rows.find((r) => r[0].trim() === '63203 Fuel')).toEqual(['    63203 Fuel', 27004.72, 1087.16]);
    expect(t.rows.at(-1)).toEqual(['Employee Net Pay', 60676.84, 39755.7]);
    expect(t.title).toBe('Employee Compensation Report - Valinda Cranfill (E-0084)');
  });

  it('leaves Net Pay blank on paper when it is not known, never 0.00 (the 12/17/2026 review)', () => {
    const unknown = { ...valinda, cur: { ...valinda.cur, netPay: null } };
    expect(statementRows(unknown).find((r) => r.kind === 'total' && r.key === 'netPay')).toMatchObject({ cur: null, prior: 60676.84 });
    expect(statementTable(unknown, { name: 'Valinda Cranfill (E-0084)' }).rows.at(-1)).toEqual(['Employee Net Pay', 60676.84, '']);
  });

  it('says why a report is empty and what a failed Time Clock read means', () => {
    expect(emptyReason()).toMatch(/carries an employee/);
    expect(buildingHint(9)).toBe('Building 9 months of payroll cards for every employee. This can take up to a minute.');
    expect(loadErrorMessage({ isNetworkError: true, name: 'AbortError' }, 9)).toMatch(/took longer than 3 minutes/);
    expect(loadErrorMessage({ message: 'Too many' }, 9)).toBe('Too many');
  });
});

// The 12/17/2026 pass: the period picks, the comparison in words and the
// sentence over the list.
describe('compensationModel - the period, the comparison and the sentence (12/17/2026)', () => {
  const june = new Date(2026, 5, 15);
  it('offers three periods and knows which one a range is', () => {
    expect(PERIODS.map((p) => p.label)).toEqual(['This Year So Far', 'Last Year', 'Last 12 Months']);
    expect(presetRange('year', june)).toEqual(['2026-01', '2026-12']);
    expect(presetRange('lastYear', june)).toEqual(['2025-01', '2025-12']);
    expect(presetRange('last12', june)).toEqual(['2025-07', '2026-06']);
    expect(presetRange('nothing', june)).toBeNull();
    expect(presetOf(['2026-01', '2026-12'], june)).toBe('year');
    expect(presetOf(['2025-01', '2025-12'], june)).toBe('lastYear');
    expect(presetOf(['2025-07', '2026-06'], june)).toBe('last12');
    expect(presetOf(['2026-03', '2026-05'], june)).toBe('custom');
    expect(presetOf(undefined, june)).toBe('custom');
  });

  const running = { from: '2026-01-01', to: '2026-12-31', through: '2026-12-17', prior: { from: '2025-01-01', to: '2025-12-31', through: '2025-12-17' } };
  const whole = { from: '2025-01-01', to: '2025-12-31', through: '2025-12-31', prior: { from: '2024-01-01', to: '2024-12-31', through: '2024-12-31' } };
  const months = { from: '2026-07-01', to: '2026-09-30', through: '2026-09-30', prior: { from: '2025-07-01', to: '2025-09-30', through: '2025-09-30' } };
  const rolling = { from: '2026-01-01', to: '2026-12-31', through: '2026-12-17', prior: { from: '2025-01-01', to: '2025-12-31', through: '2025-12-17' } };

  it('names the period and what it is compared with, a year still running read through today on both sides', () => {
    expect([periodShort(running), periodPhrase(running), coveredLabel(running)]).toEqual(['2026 So Far', 'so far in 2026', '01/01/2026 - 12/17/2026']);
    expect([priorWords(running), priorHeading(running), priorShort(running)]).toEqual(['the same days of 2025', 'vs Same Days 2025', 'Same Days 2025']);
    expect([periodShort(whole), periodPhrase(whole), coveredLabel(whole)]).toEqual(['2025', 'in 2025', '01/01/2025 - 12/31/2025']);
    expect([priorWords(whole), priorHeading(whole), priorShort(whole)]).toEqual(['2024', 'vs 2024', '2024']);
    expect([periodShort(months), periodPhrase(months)]).toEqual(['07/01/2026 - 09/30/2026', 'from 07/01/2026 to 09/30/2026']);
    expect([priorWords(months), priorHeading(months), priorShort(months)]).toEqual(['the same months a year before', 'vs a Year Before', 'A Year Before']);
    // A period that runs over two years, cut short today.
    const last12 = { from: '2026-01-01', to: '2026-12-31', through: '2026-06-15', prior: { from: '2024-07-01', to: '2025-06-30', through: '2025-06-15' } };
    expect(priorWords(last12)).toBe('the same days a year before');
    expect(priorHeading(last12)).toBe('vs a Year Before');
    // Nothing read yet: no words, and the heading still reads.
    expect([periodShort(null), periodPhrase(null), coveredLabel(null), priorWords(null), priorHeading(null), priorShort(null)]).toEqual(['', '', '', '', 'vs a Year Before', 'A Year Before']);
    expect(rolling.through < rolling.to).toBe(true);
  });

  it('sets All In against the prior period in words, and never divides by nothing', () => {
    const row = (now, before) => ({ cur: { allIn: now }, prior: { allIn: before } });
    expect(vsPrior(row(110, 100))).toEqual({ pct: 10, text: '+10%' });
    expect(vsPrior(row(90, 100))).toEqual({ pct: -10, text: '-10%' });
    expect(vsPrior(row(100.2, 100))).toEqual({ pct: 0.2, text: 'About the Same' });
    expect(vsPrior(row(2500000, 1000))).toEqual({ pct: 249900, text: '+249,900%' });
    expect(vsPrior(row(500, 0))).toEqual({ pct: null, text: 'Nothing Then' });
    expect(vsPrior(row(0, 500))).toEqual({ pct: -100, text: 'Nothing Now' });
    expect(vsPrior(row(0, 0))).toEqual({ pct: null, text: '' });
    expect(vsPrior(null)).toEqual({ pct: null, text: '' });
    expect([moreOrLess(112, 100), moreOrLess(96, 100), moreOrLess(100.3, 100), moreOrLess(50, 0), moreOrLess(50, null)])
      .toEqual(['12% more than', '4% less than', 'about the same as', '', '']);
    expect([missingWords(1), missingWords(4)]).toEqual(['1 thing is missing', '4 things are missing']);
    expect([wholeDollars(1234567.49), wholeDollars(-86.6), wholeDollars(null)]).toEqual(['$1,234,567', '-$87', '$0']);
  });

  it('says how a person works for the company from the pay setup in People', () => {
    const p = (o) => ({ pay: { employmentType: 'full_time', payType: 'hourly', rate: 20, currency: 'USD', ...o } });
    expect(worksAs(p())).toEqual({ main: 'Employee', sub: 'Hourly' });
    expect(worksAs(p({ payType: 'salary' }))).toEqual({ main: 'Employee', sub: 'Monthly' });
    expect(worksAs(p({ employmentType: 'contractor', payType: 'salary', rate: 95000, currency: 'INR' }))).toEqual({ main: 'Contractor', sub: 'Monthly, paid in INR' });
    expect(worksAs(p({ employmentType: 'intern', payType: '' }))).toEqual({ main: 'Intern', sub: '' });
    // A ledger row nobody in People matches says nothing rather than guessing.
    expect(worksAs({})).toEqual({ main: '', sub: '' });
    expect([isContractor(p({ employmentType: 'contractor' })), isContractor(p()), isContractor({})]).toEqual([true, false, false]);
  });

  it('keeps How to Read This as term and sentence rows, the five ways of reading first', () => {
    expect(HOW_TO_READ.map(([term]) => term).slice(0, 5)).toEqual(['Paid to Them', 'Company Paid on Top', 'Spent in Support', 'All In', 'Against Before']);
    HOW_TO_READ.forEach(([term, text]) => { expect(term).toBeTruthy(); expect(text).toMatch(/\.$/); expect(text).not.toMatch(/\u2014/); });
  });
});
