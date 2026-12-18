import { describe, it, expect } from 'vitest';
import {
  annualBaseTotals, changeKind, changeText, combine, gapNotes, groupRows, hourParts, insight, payChangeRows, payFacts, payHistoryTemplate, pctText,
  readPayHistoryFile, rowKey, statementTable, tenureText, withHours, withPay, withRange,
} from './compensationModel';
import { totals } from './compensationTestKit';

// Employee Compensation, 12/01/2026 (Neil: "pull in employee rate history and
// tenure with the company as well as current salary or pay details"): the pay
// setup from People beside the ledger's figures, the people the ledger has
// nothing for, the worked-out columns, the pay changes and what is missing.

const entry = (o) => ({ effectiveDate: '', payType: 'hourly', rate: 0, currency: 'USD', changedBy: '', changedAt: '', previous: null, change: null, pct: null, note: '', ...o });
const person = (o) => ({ email: '', code: '', name: '', company: 'c1', companyName: 'Greens Global', department: 'Storage', title: 'Site Manager', employmentType: 'full_time',
  active: true, internal: true, startDate: '', tenureMonths: null, payType: '', rate: 0, currency: '', rateEffective: '', annualBase: 0, lastChange: null, monthsSinceChange: null, upcoming: null, history: [], ...o });
const raise = entry({ effectiveDate: '2026-07-01', rate: 21, previous: 19.5, change: 1.5, pct: 7.69, changedBy: 'Charmi Desai', changedAt: '2026-06-20T10:00:00' });
const ana = person({ email: 'ana@x.com', code: 'E-0100', name: 'Ana Raised', startDate: '2023-04-17', tenureMonths: 43, payType: 'hourly', rate: 21, currency: 'USD', rateEffective: '2026-07-01',
  annualBase: 43680, lastChange: raise, monthsSinceChange: 5, history: [raise, entry({ effectiveDate: '2025-10-15', rate: 19.5, previous: 18, change: 1.5, pct: 8.33 }), entry({ rate: 18 })] });
const ravi = person({ email: 'ravi@x.com', code: 'GG-014', name: 'Ravi Monthly', companyName: 'GGCon Pvt. Ltd (India)', employmentType: 'contractor', startDate: '2026-10-05', tenureMonths: 1,
  payType: 'salary', rate: 90000, currency: 'INR', rateEffective: '2026-10-05', annualBase: 1080000, history: [entry({ effectiveDate: '2026-10-05', payType: 'salary', rate: 90000, currency: 'INR' })] });
const gone = person({ email: 'gone@x.com', code: 'E-0050', name: 'Gone Leaver', active: false, payType: 'hourly', rate: 16, currency: 'USD', annualBase: 33280,
  history: [entry({ effectiveDate: '2026-02-01', rate: 16, previous: 17, change: -1, pct: -5.88 }), entry({ rate: 17 })] });
const pay = { asOf: '2026-12-01', annualHours: 2080, historyFrom: '2025-10-15', people: [ana, ravi, gone], gaps: { noStartDate: ['Sam Nodate'], noRate: ['Pat Norate', 'Lee Norate'] } };

const ledger = (o) => ({ code: '', name: '', email: '', companyName: 'Greens Global', department: 'Storage', inPeople: true, active: true, hasRate: true, nameMismatch: '',
  cur: { overtime: 0, totalPayroll: 0, totalEmployer: 0 }, prior: { totalEmployer: 0 }, accounts: { cur: {}, prior: {} }, workersComp: { cur: [], prior: [] }, ...o });

describe('compensation - pay and tenure beside the ledger', () => {
  it('reads tenure in years and months', () => {
    expect(tenureText(43)).toBe('3 Years 7 Months');
    expect(tenureText(12)).toBe('1 Year');
    expect(tenureText(7)).toBe('7 Months');
    expect(tenureText(1)).toBe('1 Month');
    expect(tenureText(0)).toBe('Under 1 Month');
    expect(tenureText(null)).toBe('');
  });

  it('says what a history entry changed, in the pay\'s own currency', () => {
    expect(changeText(raise)).toBe('+$1.50 (+7.69%)');
    expect(changeText(entry({ rate: 16, previous: 17, change: -1, pct: -5.88 }))).toBe('-$1.00 (-5.88%)');
    expect(changeText(entry({ rate: 95000, previous: 90000, change: 5000, pct: 5.56, currency: 'INR' }))).toBe('+₹5,000.00 (+5.56%)');
    expect(changeText(entry({ note: 'Pay Type Changed' }))).toBe('Pay Type Changed');
    expect(changeText(entry({ rate: 18 }))).toBe('');
    expect(pctText(null)).toBe('');
    expect([changeKind(raise), changeKind(entry({ change: -1 })), changeKind(entry({ note: 'Currency Changed' })), changeKind(entry({}))])
      .toEqual(['Raise', 'Decrease', 'Currency Changed', 'First Rate on Record']);
  });

  it('sets a person\'s pay beside their ledger row by the person matched, never by a code People has on somebody else', () => {
    const rows = [
      ledger({ code: 'E-0100', name: 'Ana Raised', email: 'ana@x.com' }),
      ledger({ code: 'E-0050', name: 'Somebody Else', email: '', nameMismatch: 'Gone Leaver' }),
      ledger({ code: 'E-0999', name: 'Ledger Only', email: '', inPeople: false }),
    ];
    const got = withPay(rows, pay, { to: '2026-12-31' });
    const by = Object.fromEntries(got.rows.map((r) => [r.name, r]));
    expect(by['Ana Raised'].pay.rate).toBe(21);
    expect(by['Somebody Else'].pay).toBeUndefined();
    expect(by['Ledger Only'].pay).toBeUndefined();
  });

  it('adds a row for a person working here with a pay rate and nothing on the ledger - not for a leaver, not before they start', () => {
    const rows = [ledger({ code: 'E-0100', name: 'Ana Raised', email: 'ana@x.com' })];
    const got = withPay(rows, pay, { to: '2026-12-31' });
    expect(got.offLedger).toBe(1);
    const extra = got.rows.find((r) => r.offLedger);
    expect([extra.name, extra.code, extra.pay.currency, extra.cur.totalEmployer, extra.cur.netPay]).toEqual(['Ravi Monthly', 'GG-014', 'INR', 0, 0]);
    expect(rowKey(extra)).toBe('GG-014');
    expect(got.rows.some((r) => r.name === 'Gone Leaver')).toBe(false);
    // A guest sign-in with a pay rate is paid like anyone else: a row too.
    const guest = person({ email: 'guest@x.com', name: 'Gil Guest', internal: false, payType: 'hourly', rate: 20, currency: 'USD', annualBase: 41600 });
    expect(withPay(rows, { ...pay, people: [...pay.people, guest] }, { to: '2026-12-31' }).rows.filter((r) => r.offLedger).map((r) => r.name)).toEqual(['Ravi Monthly', 'Gil Guest']);
    // A year that ended before Ravi started: he is not expected on its ledger.
    expect(withPay(rows, pay, { to: '2025-12-31' }).offLedger).toBe(0);
    // No pay read yet: the ledger rows alone, untouched.
    expect(withPay(rows, null, { to: '2026-12-31' }).rows).toEqual(rows);
  });

  it('adds the Annualized Base up per currency, dollars first, never together', () => {
    const got = withPay([ledger({ code: 'E-0100', name: 'Ana Raised', email: 'ana@x.com' })], pay, { to: '2026-12-31' });
    expect(annualBaseTotals(got.rows)).toEqual([{ currency: 'USD', amount: 43680, people: 1 }, { currency: 'INR', amount: 1080000, people: 1 }]);
  });
});

describe('compensation - the worked-out columns', () => {
  // 40,000 of gross pay; 6,000 on top (2,000 benefits, 3,000 payroll taxes, 1,000 workers' comp); nothing else.
  const full = ledger({ code: 'E-1', email: 'a@x.com', cur: totals({ payroll: 39000, overtime: 1000, health: 2000, socsec: 3000 }, { workersComp: 1000 }), prior: totals({ payroll: 50000 }),
    regMin: 110000, overtimeMin: 10000, hoursIn: true, hourMonths: 12, rangeMonths: 12, rangeFrom: '2026-01' });

  it('works each figure out from the row, and gives none when there is nothing to divide by', () => {
    expect([full.cur.totalPayroll, full.cur.onTop, full.cur.totalEmployer]).toEqual([40000, 6000, 46000]);
    expect(insight(full)).toEqual({ costPerHour: 23, burdenPct: 15, overtimePct: 2.5, yoyPct: -8 });
    expect(insight(ledger({}))).toEqual({ costPerHour: null, burdenPct: null, overtimePct: null, yoyPct: null });
  });

  it('Burden % is what the company paid ON TOP of gross pay - spend in support of the job is not a burden on pay (12/17/2026)', () => {
    // The same person with a fuel card and fees billed beside the wages: 15% still.
    const carded = { ...full, cur: totals({ payroll: 39000, overtime: 1000, health: 2000, socsec: 3000, support: 9000, fees: 5000 }, { workersComp: 1000 }) };
    expect(carded.cur.totalEmployer).toBe(60000);
    expect(insight(carded).burdenPct).toBe(15);
    // Fees with no payroll: nothing to divide by.
    expect(insight(ledger({ cur: totals({ fees: 38400 }) })).burdenPct).toBeNull();
  });

  it('gives a cost per hour only when Time Clock has hours for every month of the person\'s in the range', () => {
    // Paid all year, punching since July: half the hours would read as twice the cost.
    expect(insight({ ...full, hourMonths: 6 }).costPerHour).toBeNull();
    // Started in July: six months of hours cover every month of theirs.
    expect(hourParts({ ...full, hourMonths: 6, pay: { startDate: '2026-07-13' } })).toEqual({ cost: 46000, min: 120000 });
    expect(hourParts({ ...full, hourMonths: 5, pay: { startDate: '2026-07-13' } })).toEqual({ cost: 0, min: 0 });
    // Still loading (hoursIn false) or no hours at all: none.
    expect(insight({ ...full, hoursIn: false }).costPerHour).toBeNull();
    expect(insight({ ...full, regMin: 0, overtimeMin: 0 }).costPerHour).toBeNull();
  });

  it('a group\'s cost per hour counts only the people whose hours are complete', () => {
    const partial = { ...full, code: 'E-2', email: 'b@x.com', hourMonths: 3 };
    const total = combine([full, partial]);
    expect([total.hourCost, total.hourMin]).toEqual([46000, 120000]);
    expect(insight(total).costPerHour).toBe(23);
    expect(insight(total).burdenPct).toBe(15);
    const groups = groupRows([full, partial], 'department');
    expect(insight(combine(groups)).costPerHour).toBe(23);
  });

  it('withRange and withHours carry what the cost per hour needs', () => {
    const hours = { people: [{ employeeId: 'E-1', name: 'A', regMin: 600, otMin: 60, dtMin: 0, sickMin: 0, vacationMin: 0, payType: 'hourly', rate: 20, months: 3 }] };
    const rows = withRange(withHours([ledger({ code: 'E-1', cur: { totalPayroll: 100, totalEmployer: 110 } })], hours).rows, ['2026-01', '2026-03']);
    expect([rows[0].hourMonths, rows[0].rangeMonths, rows[0].rangeFrom]).toEqual([3, 3, '2026-01']);
    expect(insight(rows[0]).costPerHour).toBe(10);
    expect(withRange(rows, null)).toBe(rows);
  });
});

describe('compensation - pay changes and what is missing', () => {
  it('lists every change that took effect in the months asked, newest first', () => {
    const rows = payChangeRows(pay, { from: '2026-01-01', to: '2026-12-31' });
    expect(rows.map((r) => [r.name, r.effectiveDate, r.kind])).toEqual([
      ['Ravi Monthly', '2026-10-05', 'First Rate on Record'],
      ['Ana Raised', '2026-07-01', 'Raise'],
    ]);
    expect([rows[1].previous, rows[1].rate, rows[1].change, rows[1].pct, rows[1].changedBy]).toEqual([19.5, 21, 1.5, 7.69, 'Charmi Desai']);
    // A year earlier: only Ana's first dated change; "since always" is never a change.
    expect(payChangeRows(pay, { from: '2025-01-01', to: '2025-12-31' }).map((r) => r.effectiveDate)).toEqual(['2025-10-15']);
  });

  it('leaves people who have left out until Show Inactive Employees is on, and never lists an overtime-rule row', () => {
    expect(payChangeRows(pay, { from: '2026-01-01', to: '2026-12-31', showInactive: true }).map((r) => [r.name, r.kind]))
      .toContainEqual(['Gone Leaver', 'Decrease']);
    const ruled = { people: [person({ email: 'r@x.com', name: 'Rule Only', history: [entry({ effectiveDate: '2026-05-01', rate: 20, note: 'Overtime Rule Changed' }), entry({ rate: 20 })] })] };
    expect(payChangeRows(ruled, { from: '2026-01-01', to: '2026-12-31' })).toEqual([]);
  });

  it('says what People or the ledger is missing, one plain sentence each', () => {
    const rows = [ledger({ cur: { totalPayroll: 100 }, hasRate: false }), ledger({ cur: { totalPayroll: 100 }, hasRate: false }), { offLedger: true, hasRate: undefined, cur: { totalPayroll: 0 } }];
    expect(gapNotes({ pay, rows, notInPeople: 37 })).toEqual([
      'No start date in People, so no tenure, for Sam Nodate.',
      'No pay rate in People for Pat Norate, Lee Norate.',
      '37 employee IDs on the ledger match nobody in People, so those rows have no company, department, tenure or pay.',
      "No workers' comp rate is set for any of the 2 people paid, so Workers' Comp, Company Paid on Top and All In leave it out for them.",
    ]);
    expect(gapNotes({ pay: { gaps: { noStartDate: ['A', 'B', 'C', 'D', 'E', 'F'], noRate: [] } }, rows: [ledger({ cur: { totalPayroll: 5 } })] }))
      .toEqual(['No start date in People, so no tenure, for A, B, C, D and 2 more.']);
    expect(gapNotes({ pay: null, rows: [] })).toEqual([]);
    // One of several, and one alone.
    expect(gapNotes({ rows: [ledger({ cur: { totalPayroll: 1 }, hasRate: false }), ledger({ cur: { totalPayroll: 1 } })] })[0]).toMatch(/^No workers' comp rate is set for 1 of the 2 people paid,/);
    expect(gapNotes({ rows: [ledger({ cur: { totalPayroll: 1 }, hasRate: false })] })[0]).toMatch(/^No workers' comp rate is set for the one person paid,/);
  });

  it('says so when take-home is not known or does not tie, and when Time Clock has hours the ledger does not (12/17/2026)', () => {
    // The payroll journal could not be read: it leads, because nothing under it can be trusted for take-home.
    expect(gapNotes({ pay, rows: [], paycheckRead: false })[0]).toBe('The payroll journal could not be read, so take-home (Employee Net Pay) is not known. Refresh reads it again.');
    expect(gapNotes({ rows: [], paycheckRead: true })).toEqual([]);
    // Net pay credited to Payroll Liability under another employee in Intacct: the people it is off for are named.
    const tied = ledger({ name: 'Tia Tied', cur: totals({ payroll: 1000, pjGross: 1000, fedWh: -100 }) });
    const off = ledger({ name: 'Otto Off', cur: totals({ payroll: 1000, pjGross: 1000, fedWh: -100, netPayBooked: 0 }) });
    expect([tied.cur.netPayGap, off.cur.netPayGap]).toEqual([0, -900]);
    expect(gapNotes({ rows: [tied, off] })).toEqual([
      'Take-home does not tie to what payroll credited to Payroll Liability for Otto Off. A net pay line tagged to a different employee in Intacct reads this way.',
    ]);
    // A cent of rounding is not a gap.
    expect(gapNotes({ rows: [ledger({ name: 'Rae Round', cur: { totalPayroll: 0, netPayGap: 0.004 } })] })).toEqual([]);
    expect(gapNotes({ rows: [], timeClockOnly: ['Only Punches', 'Other Punches'] })).toEqual(['Time Clock has hours and the ledger has nothing for Only Punches, Other Punches.']);
    // In the order to fix them: the journal, People, the ledger's own gaps, Time Clock last.
    const all = gapNotes({ pay, rows: [off, ledger({ cur: { totalPayroll: 100 }, hasRate: false })], notInPeople: 1, paycheckRead: false, timeClockOnly: ['Only Punches'] });
    expect(all.map((t) => t.split(' ').slice(0, 3).join(' '))).toEqual(['The payroll journal', 'No start date', 'No pay rate', '1 employee ID', "No workers' comp", 'Take-home does not', 'Time Clock has']);
  });

  it('puts one person\'s pay and tenure in words, and leads their export with them', () => {
    expect(payFacts(ana)).toEqual([
      ['Hire Date', '04/17/2023'],
      ['Tenure', '3 Years 7 Months'],
      ['Employment Type', 'Full Time'],
      ['Current Rate', '$21.00 per hour since 07/01/2026'],
      ['Annualized Base', '$43,680.00 (the hourly rate x 2,080 hours)'],
      ['Last Pay Change', '+$1.50 (+7.69%) on 07/01/2026 - 5 months ago'],
    ]);
    expect(payFacts(ravi).slice(3)).toEqual([
      ['Current Rate', '₹90,000.00 per month since 10/05/2026'],
      ['Annualized Base', '₹1,080,000.00 (the monthly salary x 12)'],
      ['Last Pay Change', 'None on record'],
    ]);
    expect(payFacts(person({ name: 'No Setup' }))).toEqual([['Hire Date', 'Not set in People'], ['Employment Type', 'Full Time'], ['Current Rate', 'Not set in People']]);
    expect(payFacts(null)).toEqual([]);
    const t = statementTable({ ...ledger({ code: 'E-0100', name: 'Ana Raised' }), pay: ana }, { name: 'Ana Raised (E-0100)', curLabel: 'Year Ending 12/31/2026', priorLabel: 'Year Ending 12/31/2025' });
    const labels = t.rows.map((r) => r[0]);
    expect(labels.slice(0, 2)).toEqual(['Pay and Tenure (People)', '  Hire Date: 04/17/2023']);
    expect(labels).toContain('    07/01/2026: $21.00 per hour - +$1.50 (+7.69%)');
    expect(labels).toContain('    Since always: $18.00 per hour');
    // A group's report has no pay block.
    expect(statementTable(combine([ledger({})]), {}).rows[0][0]).toBe('Employee Metrics');
  });
});

describe('compensation - the one-time import of pay from before Nexus', () => {
  it('writes a template with the oldest rate Nexus has for each person working here', () => {
    const lines = payHistoryTemplate(pay).split('\r\n');
    expect(lines[0]).toBe('Employee ID,Employee,Effective Date,Pay Type,Rate,What Nexus Has (Leave As Is)');
    expect(lines[1]).toBe('E-0100,Ana Raised,,Hourly,18,18.00 per hour since always');
    expect(lines[2]).toBe('GG-014,Ravi Monthly,,Salary,90000,"90,000.00 per month from 10/05/2026"');
    expect(lines).toHaveLength(3);   // the leaver is not on it
  });

  it('reads a filled file by its headings, whatever their order or case, and skips blank lines', () => {
    const text = 'employee,RATE,Pay Type,Employee ID,effective date\r\nAna Raised,"1,500.00",Hourly,E-0100,03/04/2019\r\n,,,,\r\nAna Raised,18,Hourly,E-0100,01/01/2024\r\n';
    expect(readPayHistoryFile(text)).toEqual({ error: '', rows: [
      { employee: 'E-0100', effectiveDate: '03/04/2019', payType: 'Hourly', rate: '1,500.00' },
      { employee: 'E-0100', effectiveDate: '01/01/2024', payType: 'Hourly', rate: '18' },
    ] });
    // The template itself reads back: every person, their date still to fill in.
    expect(readPayHistoryFile(payHistoryTemplate(pay)).rows.map((r) => [r.employee, r.effectiveDate, r.rate])).toEqual([['E-0100', '', '18'], ['GG-014', '', '90000']]);
  });

  it('says what is wrong with a file it cannot read', () => {
    expect(readPayHistoryFile('').error).toBe('The file is empty.');
    expect(readPayHistoryFile('Employee ID,Rate\nE-1,5').error).toBe('The file has no Effective Date, Pay Type column. Start from the template.');
    expect(readPayHistoryFile('Employee ID,Effective Date,Pay Type,Rate\n').error).toBe('The file has headings and no rows.');
  });
});
