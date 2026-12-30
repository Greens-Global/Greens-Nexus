import { describe, it, expect } from 'vitest';
import { compColumns, insightText, payOf } from './compensationColumns';
import { bonusRound } from './compensationPerson';
import { COLUMN_LINES, HOUR_COLUMNS, INSIGHT_COLUMNS, LINES, rowKey } from './compensationModel';
import { totals } from './compensationTestKit';

// Employee Compensation's columns, one set per view (the 12/17/2026 pass):
// the people view leads with ten that fit the window and read the cost the
// new way; every column of the old table is still there, off until it is
// picked under Columns, under the key a saved view already names.

// This year so far against the same days of last year, and a finished year against the one before.
const soFar = { from: '2026-01-01', to: '2026-12-31', through: '2026-12-17', prior: { from: '2025-01-01', to: '2025-12-31', through: '2025-12-17' } };
const whole = { from: '2025-01-01', to: '2025-12-31', prior: { from: '2024-01-01', to: '2024-12-31' } };
const labels = (cols) => cols.map((c) => c.label);
const keys = (cols) => cols.map((c) => c.key);
const shown = (cols) => cols.filter((c) => !c.off);
const byKey = (cols) => Object.fromEntries(cols.map((c) => [c.key, c]));

const jordan = {
  code: 'E-0112', name: 'Jordan Avery', companyName: 'Greens Storage', department: 'Operations', title: 'Site Manager',
  pay: { employmentType: 'full_time', startDate: '2022-03-14', tenureMonths: 57, payType: 'hourly', rate: 27.5, currency: 'USD', rateEffective: '2026-07-01', annualBase: 57200,
    lastChange: { effectiveDate: '2026-07-01', change: 1.5, pct: 5.77 }, monthsSinceChange: 5 },
  cur: totals({ payroll: 46000, bonus: 4000, socsec: 4000, health: 6480, support: 6575 }), prior: totals({ payroll: 44000, bonus: 3815.12, socsec: 3800, health: 6000, support: 6000 }),
};

describe('compensationColumns - By Person', () => {
  const cols = compColumns('people', { report: soFar });

  it('leads with the ten columns a person reads first, in this order', () => {
    expect(labels(shown(cols))).toEqual(['Person', 'Works As', 'Hired', 'Pay Today', 'Paid to Them', 'Of Which Bonuses', 'Company Paid on Top', 'Spent in Support', 'All In', 'vs Same Days 2025']);
    expect(keys(shown(cols))).toEqual(['name', 'worksAs', 'startDate', 'rate', 'paid', 'bonus', 'onTop', 'support', 'allIn', 'vsPrior']);
    // The shown ones lead the list, so the table opens on them without anybody arranging anything.
    expect(keys(cols).slice(0, 10)).toEqual(keys(shown(cols)));
    // The person is the one column that cannot be hidden.
    expect(cols.filter((c) => c.fixed).map((c) => c.key)).toEqual(['name']);
    // The comparison is named for what it is set against.
    expect(byKey(compColumns('people', { report: whole })).vsPrior.label).toBe('vs 2024');
    expect(byKey(compColumns('people')).vsPrior.label).toBe('vs a Year Before');
  });

  it('keeps every column of the old table, off until it is picked, under the key it always had', () => {
    const by = byKey(cols);
    // No key twice (a saved view names a column by its key).
    expect(new Set(keys(cols)).size).toBe(cols.length);
    // Every line of the ledger is still a column: the five the list leads with are on, the rest are off.
    COLUMN_LINES.forEach((l) => {
      expect(by[l.key], l.key).toBeTruthy();
      expect(by[l.key].label, l.key).toBe(l.list || l.label);
      expect(by[l.key].type, l.key).toBe('amount');
      expect(!!by[l.key].off, l.key).toBe(!['paid', 'bonus', 'onTop', 'support', 'allIn'].includes(l.key));
    });
    // A line that is hidden from the columns (what payroll credited to Payroll Liability) is no column at all.
    LINES.filter((l) => l.hidden).forEach((l) => expect(by[l.key], l.key).toBeUndefined());
    // The old table's own headings are all here.
    ['Salaried / Hourly Payroll', 'Overtime Payroll', 'Total Payroll Expenses', 'Total Employer Expenses', 'Employee Net Pay'].forEach((label) => expect(labels(cols), label).toContain(label));
    // People's columns, Time Clock's hours and the worked-out figures: off, never gone.
    ['company', 'department', 'title', 'tenure', 'employmentType', 'payType', 'annualBase', 'lastChange', 'monthsSinceChange', ...HOUR_COLUMNS.map((c) => c.key), ...INSIGHT_COLUMNS.map((c) => c.key)]
      .forEach((k) => expect(by[k]?.off, k).toBe(true));
    expect(HOUR_COLUMNS.map((c) => by[c.key].label)).toEqual(HOUR_COLUMNS.map((c) => c.label));
    expect(INSIGHT_COLUMNS.map((c) => by[c.key].label)).toEqual(['Cost Per Hour Worked', 'Burden %', 'Overtime %', 'Change From Prior Year %']);
  });

  it('reads a row into each column, and exports what the old columns exported', () => {
    const by = byKey(cols);
    expect(by.name.text(jordan)).toBe('Jordan Avery');
    expect(by.startDate.text(jordan)).toBe('03/14/2022');
    expect(by.rate.value(jordan)).toBe(27.5);
    expect([by.paid.value(jordan), by.bonus.value(jordan), by.onTop.value(jordan), by.support.value(jordan), by.allIn.value(jordan)]).toEqual([50000, 4000, 10480, 6575, 67055]);
    expect(by.allIn.text(jordan)).toBe('67,055.00');
    expect(by.vsPrior.text(jordan)).toBe('+5%');
    expect([by.company.text(jordan), by.department.text(jordan), by.title.text(jordan)]).toEqual(['Greens Storage', 'Operations', 'Site Manager']);
    expect(by.annualBase.value(jordan)).toBe(57200);
    expect(by.lastChange.text(jordan)).toBe('07/01/2026');
    expect(by.burdenPct.value(jordan)).toBe(20.96);
    // One column on the screen, several in the file: the ID beside the name, the tenure beside the hire date, the rate with its unit, currency and day.
    expect(by.name.exportAs.map((e) => [e.label, e.get(jordan)])).toEqual([['Person', 'Jordan Avery'], ['Employee ID', 'E-0112']]);
    expect(by.startDate.exportAs.map((e) => e.label)).toEqual(['Hire Date', 'Tenure', 'Tenure (Months)', 'Left']);
    expect(by.startDate.exportAs.map((e) => e.get(jordan))).toEqual(['03/14/2022', '4 Years 9 Months', 57, '']);
    expect(by.rate.exportAs.map((e) => e.label)).toEqual(['Current Rate', 'Rate Is', 'Currency', 'Rate Effective']);
    expect(by.rate.exportAs.map((e) => e.get(jordan))).toEqual([27.5, 'per hour', 'USD', '07/01/2026']);
    expect(by.lastChange.exportAs.map((e) => [e.label, e.get(jordan)])).toEqual([['Last Pay Change', '07/01/2026'], ['Last Change Amount', 1.5], ['Last Change %', 5.77]]);
    // Tenure rides the hire date's export, so its own column adds nothing to the file.
    expect(by.tenure.exportAs).toEqual([]);
    // A ledger row nobody in People matches: blanks, never a zero that reads as a fact.
    const stray = { code: 'X-9', name: 'X-9', cur: totals({ payroll: 100 }), prior: totals() };
    expect([by.startDate.text(stray), by.rate.text(stray), by.annualBase.text(stray), by.worksAs.text(stray)].every((t) => typeof t === 'string')).toBe(true);
    expect([by.startDate.value(stray), by.rate.value(stray), by.annualBase.value(stray)]).toEqual(['', '', '']);
  });

  it('exports Net Pay that is not known as a blank, never 0.00 in the file or its total (the 12/17/2026 review)', () => {
    const by = byKey(cols);
    const unknown = { ...jordan, cur: { ...jordan.cur, netPay: null } };
    expect([by.netPay.value(unknown), by.netPay.text(unknown)]).toEqual(['', '']);
    expect(by.netPay.value({ ...jordan, cur: { ...jordan.cur, netPay: 0 } })).toBe(0);
  });

  it('takes the pay setup from People, else Time Clock\'s for the period', () => {
    expect(payOf(jordan)).toBe(jordan.pay);
    expect(payOf({ pay: { rate: 0 }, payType: 'hourly', rate: 21, currency: 'USD' })).toEqual({ payType: 'hourly', rate: 21, currency: 'USD' });
    expect(payOf({})).toEqual({ payType: undefined, rate: undefined, currency: undefined });
    expect([insightText({ type: 'amount' }, 23), insightText({ type: 'number' }, 20.96), insightText({ type: 'number' }, null)]).toEqual(['23.00', '20.96%', '']);
  });
});

describe('compensationColumns - By Company and By Department', () => {
  it('names the group, counts its people, then reads the same five figures', () => {
    const company = compColumns('company', { report: soFar });
    expect(labels(shown(company))).toEqual(['Company', 'People', 'Paid to Them', 'Of Which Bonuses', 'Company Paid on Top', 'Spent in Support', 'All In', 'vs Same Days 2025']);
    expect(company.filter((c) => c.fixed).map((c) => c.key)).toEqual(['label']);
    const department = compColumns('department', { report: soFar });
    expect(labels(shown(department))[0]).toBe('Department');
    expect(keys(department)).toEqual(keys(company));
    // People add up in the total row; a percent does not.
    const by = byKey(company);
    expect([by.people.total, by.allIn.total, by.vsPrior.total]).toEqual([true, true, undefined]);
    expect(by.people.value({ people: 7 })).toBe(7);
    // Nothing that belongs to one person (a hire date, a rate) is offered for a group.
    ['name', 'worksAs', 'startDate', 'rate', 'annualBase', 'lastChange', 'title'].forEach((k) => expect(by[k], k).toBeUndefined());
    // The hours, every other line and the worked-out figures are there, off.
    [...HOUR_COLUMNS.map((c) => c.key), ...COLUMN_LINES.map((l) => l.key).filter((k) => !['paid', 'bonus', 'onTop', 'support', 'allIn'].includes(k)), ...INSIGHT_COLUMNS.map((c) => c.key)]
      .forEach((k) => expect(by[k]?.off, k).toBe(true));
  });
});

describe('compensationColumns - Pay Changes', () => {
  it('reads one change a row: who, when, what, from, to and who entered it', () => {
    const cols = compColumns('changes', { report: soFar });
    expect(labels(shown(cols))).toEqual(['Person', 'Company', 'Department', 'Effective Date', 'What Changed', 'Pay Type', 'From', 'To', 'Change', 'Change %', 'Entered By']);
    expect(labels(cols.filter((c) => c.off))).toEqual(['Title', 'Currency', 'Entered On']);
    const by = byKey(cols);
    const row = { name: 'Jordan Avery', effectiveDate: '2026-07-01', kind: 'Raise', payType: 'hourly', previous: 26, rate: 27.5, change: 1.5, pct: 5.77, changedBy: 'Dana Reyes', changedAt: '2026-06-28T17:02:00Z' };
    expect([by.effectiveDate.text(row), by.kind.text(row), by.previous.text(row), by.rate.text(row), by.change.text(row), by.changedBy.text(row), by.changedAt.text(row)])
      .toEqual(['07/01/2026', 'Raise', '26.00', '27.50', '1.50', 'Dana Reyes', '06/28/2026']);
    // A first rate has nothing before it.
    expect([by.previous.text({ rate: 22 }), by.change.text({ rate: 22 }), by.currency.text({ rate: 22 })]).toEqual(['', '', 'USD']);
  });
});

describe('compensationColumns - Bonuses', () => {
  const cols = compColumns('bonuses', { report: soFar, lastYear: '2025' });

  it('sets what was paid and given beside what is typed and what it would come to', () => {
    expect(labels(shown(cols))).toEqual(['Person', 'Works As', 'Annualized Base', 'Paid, 2026 So Far', 'Bonuses, 2025', 'Bonuses, 2026 So Far', 'Add', 'Bonuses Would Be', 'Cost to the Company']);
    expect(labels(cols.filter((c) => c.off))).toEqual(['Company', 'Department']);
    // A finished year reads as the year; with nothing read yet the headings still say something.
    expect(labels(compColumns('bonuses', { report: whole, lastYear: '2024' }))).toEqual(expect.arrayContaining(['Paid, 2025', 'Bonuses, 2024', 'Bonuses, 2025']));
    expect(labels(compColumns('bonuses'))).toEqual(expect.arrayContaining(['Paid, This Period', 'Bonuses, Last Year', 'Bonuses, This Period']));
    // What is typed is never added up beside the ledger's totals: it may be in another currency.
    const by = byKey(cols);
    expect([by.paid.total, by.bonusLast.total, by.bonus.total, by.add.total, by.wouldBe.total, by.cost.total]).toEqual([true, true, true, undefined, undefined, undefined]);
    // The file says the typed column is not saved anywhere.
    expect(by.add.exportAs.map((e) => e.label)).toEqual(['Add (Typed, Not Saved)']);
    expect(by.annualBase.exportAs.map((e) => e.label)).toEqual(['Annualized Base', 'Currency']);
  });

  it('reads a round\'s rows: dollars come to bonuses and a cost, another currency stays what was typed', () => {
    const priya = { code: 'C-211', name: 'Priya Nair', pay: { employmentType: 'contractor', payType: 'salary', rate: 95000, currency: 'INR', annualBase: 1140000 }, cur: totals({ fees: 13680 }), prior: totals() };
    const quiet = { code: 'E-0098', name: 'Maya Castillo', pay: { ...jordan.pay }, cur: totals({ payroll: 50000 }), prior: totals() };
    const round = bonusRound([jordan, priya, quiet], { 'E-0112': 2500, 'C-211': 50000 }, { 'E-0112': 3815.12 }, rowKey);
    const by = byKey(cols);
    const [j, p, q] = round.rows;
    // 4,000 given and 2,500 typed: 6,500, costing 2,700 with 8 cents on the dollar of payroll taxes.
    expect([by.paid.value(j), by.bonusLast.value(j), by.bonus.value(j), by.add.value(j), by.wouldBe.value(j), by.cost.value(j)]).toEqual([50000, 3815.12, 4000, 2500, 6500, 2700]);
    expect([by.wouldBe.text(j), by.cost.text(j)]).toEqual(['6,500.00', '2,700.00']);
    // Rupees: what was typed, never added to the ledger's dollars; no payroll tax on a contractor.
    expect([by.add.value(p), by.wouldBe.value(p), by.cost.value(p), by.bonusLast.value(p)]).toEqual([50000, 50000, 50000, 0]);
    expect(by.annualBase.exportAs.map((e) => e.get(p))).toEqual([1140000, 'INR']);
    // Nothing typed: the three columns are blank, never a row of zeros.
    expect([by.add.text(q), by.wouldBe.text(q), by.cost.text(q)]).toEqual(['', '', '']);
    // Last year not read yet: blank, never a zero that reads as "no bonus".
    const unread = bonusRound([jordan], {}, null, rowKey).rows[0];
    expect([by.bonusLast.value(unread), by.bonusLast.text(unread)]).toEqual(['', '']);
  });
});
