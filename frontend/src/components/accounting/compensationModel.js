// Accounting > Reporting > Employee Compensation (Neil, 10/15; rebuilt from
// the Intacct ledger after the 10/27 call with Charmi, items 11-19): the pure
// side of the report - the lines of Intacct's Employee Compensation Report,
// Time Clock's hours beside them, the groupings, the accounts behind a figure
// (the drill-down) and one person's statement. The figures come added up from
// the backend (routers/accounting_compensation.py); here only rows are summed.
import { COMP_REQUEST_TIMEOUT_MS } from './assumptions';
import { formatDate } from '../../lib/datetime';
import { formatAmount } from './Amount';
import { moneyPrefix } from '../../asset/lib/currency';
import { parseCsv } from './statementImport';
import { showsZero } from '../../lib/numberText';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** The line under the loading dots (CR-02: Jan-Sep showed empty rows with no word for minutes). */
export const buildingHint = (months) =>
  `Building ${plural(months, 'month', 'months')} of payroll cards for every employee. This can take up to a minute.`;

/** Why the report is empty: nothing on the ledger carries an employee in these months. */
export const emptyReason = () =>
  'No payroll on the ledger carries an employee in these months. A line counts here when it has the Employee set in Intacct.';

/** The words for a failed Time Clock read: our own timeout gets its own sentence, the server's 422 says what it says. */
export function loadErrorMessage(e, months) {
  if (e?.isNetworkError && e?.name === 'AbortError') {
    const minutes = Math.max(1, Math.round(COMP_REQUEST_TIMEOUT_MS / 60_000));
    return `Building ${plural(months, 'month', 'months')} took longer than ${plural(minutes, 'minute', 'minutes')}, so it was stopped. Pick fewer months and run it again.`;
  }
  return e?.message || 'Could not build the report.';
}

/** Minutes -> hours, two decimals (a number, for the table and the export). */
export const hoursOf = (min) => Math.round((Number(min) || 0) / 60 * 100) / 100;

/** Months from "YYYY-MM" to "YYYY-MM", both counted (0 when either is not a month). */
export function monthsBetween(from, to) {
  if (!/^\d{4}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}$/.test(to || '')) return 0;
  return (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
}

/** The months of [from, to] that have started by `now` (Time Clock has no hours ahead): [from, to] or null. */
export function hoursRange([from, to], now = new Date()) {
  const cur = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  if (from > cur) return null;
  return [from, to > cur ? cur : to];
}

export const VIEWS = [
  // "By Person": a contractor's fees are on the ledger beside the employees' pay (12/17/2026).
  { key: 'people', label: 'By Person' },
  { key: 'company', label: 'By Company' },
  { key: 'department', label: 'By Department' },
  // Neil, 12/01/2026: every pay change that took effect in the months asked.
  { key: 'changes', label: 'Pay Changes' },
  // Neil, 12/17/2026: the whole round on one sheet - a scratchpad, nothing saved.
  { key: 'bonuses', label: 'Bonuses' },
];

// Hours stay Time Clock's (item 11: "may stay from Time Clock, labeled as
// such"); no Personal Hours (item 15). Overtime includes double time, as on
// Intacct's report. Each a minutes field.
export const HOUR_COLUMNS = [
  { key: 'regMin', label: 'Regular Hours (Time Clock)', short: 'Regular' },
  { key: 'overtimeMin', label: 'Overtime Hours (Time Clock)', short: 'Overtime' },
  { key: 'sickMin', label: 'Sick Hours (Time Clock)', short: 'Sick' },
  { key: 'vacationMin', label: 'Vacation Hours (Time Clock)', short: 'Vacation' },
];

// Intacct's Employee Compensation Report, line by line (items 13 and 14).
// `parts` = what a total adds up; `optional` lines show only when not zero;
// `shown` = in the table before the person picks columns.
//
// The 12/17/2026 pass (Neil: "see an individual employee in a very clear
// manner"): the same ledger lines read a second way, added up ON THE SERVER
// (with_totals) - what went to the person (`paid`), what the company paid on
// top (`onTop`), what was spent in support of their work (`support`) and the
// three together (`allIn`). Those five lead the list (`shown`); every line of
// Intacct's layout is still a column, under Columns. `of: [line, part]` = the
// accounts of `line` the server marked with that part; `payroll` = the
// employee's side, read from the payroll journal alone, so its lines are the
// payroll journal's; `list` = the heading it takes in the list.
export const LINES = [
  { key: 'paid', label: 'Paid to Them', parts: ['totalPayroll', 'fees'], shown: true },
  { key: 'bonus', label: 'Bonus', list: 'Of Which Bonuses', shown: true },
  { key: 'onTop', label: 'Company Paid on Top', parts: ['totalBenefits', 'totalTaxes', 'workersComp'], shown: true },
  { key: 'support', label: 'Spent in Support', of: ['otherBenefits', 'support'], shown: true },
  { key: 'allIn', label: 'All In', parts: ['paid', 'onTop', 'support'], shown: true },
  { key: 'fees', label: 'Fees Paid to Them', of: ['otherBenefits', 'fees'] },
  { key: 'advances', label: 'Cash Advances, Given Less Repaid', of: ['otherBenefits', 'advances'] },
  { key: 'payroll', label: 'Salaried / Hourly Payroll' },
  { key: 'regular', label: 'Regular Pay', of: ['payroll', ''] },
  { key: 'sick', label: 'Sick Pay', of: ['payroll', 'sick'] },
  { key: 'vacation', label: 'Vacation Pay', of: ['payroll', 'vacation'] },
  // Charmi, Teams 11/05/2026: "I do not see Overtime Payroll" - account 61909.
  { key: 'overtime', label: 'Overtime Payroll' },
  { key: 'totalPayroll', label: 'Total Payroll Expenses', parts: ['bonus', 'payroll', 'overtime'] },
  // 10/30 (Charmi: "401K Compensation is not included... there should be
  // breakdown"): the benefit parts are columns of their own.
  { key: 'k401', label: '401(k) Contribution (Company)' },
  { key: 'health', label: 'Health Insurance (Company)' },
  { key: 'totalBenefits', label: 'Total Benefits', parts: ['k401', 'health'] },
  { key: 'futa', label: 'FUTA' },
  { key: 'medicare', label: 'Medicare' },
  { key: 'socsec', label: 'Social Security' },
  { key: 'suta', label: 'SUTA' },
  { key: 'ett', label: 'CA Employment Training Tax' },
  { key: 'otherTaxes', label: 'Other Payroll Taxes', optional: true },
  { key: 'totalTaxes', label: 'Total Employer Payroll Taxes', parts: ['futa', 'medicare', 'socsec', 'suta', 'ett', 'otherTaxes'] },
  // Intacct keeps Other Benefits (every other expense line carrying the
  // employee, item 12) as its own group, outside Total Benefits.
  { key: 'otherBenefits', label: 'Other Benefits', byAccount: true },
  { key: 'workersComp', label: "Workers' Comp" },
  { key: 'totalEmployer', label: 'Total Employer Expenses', parts: ['totalPayroll', 'totalBenefits', 'totalTaxes', 'otherBenefits', 'workersComp'] },
  // Charmi, Teams 11/05/2026: the employee's own health premium and 401(k)
  // come out of the paycheck - shown beside the company's share, so the
  // table does not read as if the company paid 100% of the insurance.
  { key: 'dedHealth', label: 'Health Insurance (Employee Deduction)', payroll: true },
  { key: 'ded401k', label: '401(k) (Employee Deduction)', payroll: true },
  { key: 'dedOther', label: 'Other Deductions', optional: true, payroll: true },
  { key: 'totalDeductions', label: 'Total Deductions from Gross Pay', parts: ['dedHealth', 'ded401k', 'dedOther'] },
  { key: 'fedWh', label: 'Federal Withholding', payroll: true },
  { key: 'medicareWh', label: 'Medicare (Employee)', payroll: true },
  { key: 'socsecWh', label: 'Social Security (Employee)', payroll: true },
  { key: 'sdi', label: 'SDI', payroll: true },
  { key: 'stateWh', label: 'State Withholding', payroll: true },
  { key: 'totalWithheld', label: 'Total Employee Taxes Withheld', parts: ['fedWh', 'medicareWh', 'socsecWh', 'sdi', 'stateWh'] },
  // What else rode the paycheck: an advance repaid comes off it, a reimbursement paid with the wages adds.
  { key: 'paycheckOther', label: 'Other Paycheck Items', optional: true, payroll: true },
  // Net Pay is the payroll journal's (12/17/2026): gross paid less what came out, worked out on the
  // server, so it opens how it is made (compensationExplain.js netPayExplain) - beside it, never a
  // column, what payroll credited to Payroll Liability for the person.
  { key: 'netPay', label: 'Employee Net Pay', worked: true },
  { key: 'netPayBooked', label: 'Net Pay Credited to Payroll Liability', payroll: true, hidden: true },
];
const LINE = Object.fromEntries(LINES.map((l) => [l.key, l]));
export const lineLabel = (key) => LINE[key]?.label || key;
/** The lines that are columns (the booked net pay stands behind Employee Net Pay, never beside it). */
export const COLUMN_LINES = LINES.filter((l) => !l.hidden);

/** The lines a figure is made of, down to the ledger's own (a total's parts, its parts' parts). */
export function leafLines(key) {
  return leafSpecs(key).map((s) => s.line);
}

/**
 * The same, with the part of each line that counts: [{ line, part }] - `part`
 * undefined = every account of the line, '' = the accounts with no part
 * (Regular Pay is Payroll less Sick and Vacation).
 */
export function leafSpecs(key) {
  const l = LINE[key];
  if (l?.parts) return l.parts.flatMap(leafSpecs);
  if (l?.of) return [{ line: l.of[0], part: l.of[1] }];
  return [{ line: key }];
}
/** A figure with Workers' Comp inside it: worked out, so its ledger lines add up to the rest. */
export const hasWorkedOutPart = (key) => key !== 'workersComp' && leafLines(key).includes('workersComp');

// One person's report, laid out as Intacct's Employee Compensation Report
// (10/27 call at 13:06 / 14:33 / 28:46): three sections, each made of groups
// that fold like Intacct's triangles and end in their own total row. `lines`
// are report lines, `hours` Time Clock minutes fields, `rates` the pay setup
// rate, `accounts` the line whose accounts are listed one by one.
export const STATEMENT = [
  {
    id: 'metrics', heading: 'Employee Metrics', groups: [
      { id: 'rates', heading: 'Rates', rates: true },
      { id: 'worked', heading: 'Hours Worked', hours: ['regMin', 'overtimeMin'], totalLabel: 'Total Hours Worked' },
      { id: 'accruals', heading: 'Accruals', hours: ['sickMin', 'vacationMin'], totalLabel: 'Total Accruals' },
    ],
  },
  {
    id: 'employer', heading: 'Employer Expenses', total: 'totalEmployer', groups: [
      { id: 'payroll', heading: 'Payroll Expenses', lines: ['bonus', 'payroll', 'overtime'], total: 'totalPayroll' },
      { id: 'benefits', heading: 'Benefits', lines: ['k401', 'health'], total: 'totalBenefits' },
      { id: 'taxes', heading: 'Employer Payroll Taxes', lines: ['futa', 'medicare', 'socsec', 'suta', 'ett', 'otherTaxes'], total: 'totalTaxes' },
      { id: 'other', heading: 'Other Benefits', accounts: 'otherBenefits', total: 'otherBenefits', totalLabel: 'Total Other Benefits' },
    ],
    lines: ['workersComp'],
  },
  {
    id: 'net', heading: 'Employee Net Pay', total: 'netPay', groups: [
      { id: 'gross', heading: 'Payroll Expenses', lines: ['bonus', 'payroll', 'overtime'], total: 'totalPayroll' },
      { id: 'deductions', heading: 'Deductions from Gross Pay', lines: ['dedHealth', 'ded401k', 'dedOther'], total: 'totalDeductions' },
      { id: 'withheld', heading: 'Employee Taxes Withheld', lines: ['fedWh', 'medicareWh', 'socsecWh', 'sdi', 'stateWh'], total: 'totalWithheld' },
    ],
  },
];

const HOUR_KEYS = HOUR_COLUMNS.map((c) => c.key);
const blankHours = () => Object.fromEntries(HOUR_KEYS.map((k) => [k, 0]));

/**
 * Time Clock's hours beside each person on the ledger, by employee ID (the
 * Nexus employee code is the Intacct employee ID - Valinda Cranfill is
 * E-0084 in both). `timeClockOnly` = names with hours but nothing on the
 * ledger, for a line under the table.
 */
export function withHours(people, hours) {
  const byId = new Map();
  (hours?.people || []).forEach((h) => { if (h.employeeId) byId.set(String(h.employeeId).toUpperCase(), h); });
  const used = new Set();
  const rows = (people || []).map((p) => {
    // A code People has on somebody else (`nameMismatch`): those hours and that rate are the other person's.
    const h = p.nameMismatch ? null : byId.get(String(p.code || '').toUpperCase());
    if (!h) return { ...p, codes: [p.code], ...blankHours(), hoursIn: !!hours };
    used.add(String(h.employeeId).toUpperCase());
    return {
      ...p, codes: [p.code], hoursIn: true, payType: h.payType, rate: h.rate, rateChanged: !!h.rateChanged, currency: h.currency,
      hourMonths: Number(h.months) || 0,
      regMin: Number(h.regMin) || 0, overtimeMin: (Number(h.otMin) || 0) + (Number(h.dtMin) || 0),
      sickMin: Number(h.sickMin) || 0, vacationMin: Number(h.vacationMin) || 0,
    };
  });
  const timeClockOnly = (hours?.people || []).filter((h) => !h.employeeId || !used.has(String(h.employeeId).toUpperCase()))
    .filter((h) => HOUR_KEYS.some((k) => (k === 'overtimeMin' ? (Number(h.otMin) || 0) + (Number(h.dtMin) || 0) : Number(h[k]) || 0)))
    .map((h) => h.name);
  return { rows, timeClockOnly };
}

function addAccounts(into, from) {
  Object.entries(from || {}).forEach(([line, accts]) => {
    const list = into[line] || (into[line] = []);
    (accts || []).forEach((a) => {
      const hit = list.find((x) => x.account === a.account && (x.side || '') === (a.side || ''));
      if (hit) hit.amount = r2(hit.amount + a.amount);
      else list.push({ ...a });
    });
  });
}

/** Several rows as one: every line, hour and account added up, the employee IDs gathered. Pure. */
export function combine(rows) {
  const out = { codes: [], cur: {}, prior: {}, accounts: { cur: {}, prior: {} }, workersComp: { cur: [], prior: [] }, ...blankHours(), hoursIn: true, people: 0 };
  (rows || []).forEach((r) => {
    out.codes.push(...(r.codes || [r.code]).filter(Boolean));
    out.people += r.people || 1;
    ['cur', 'prior'].forEach((p) => {
      // `netPayUnknown` is a count kept below, never a line: summed here too, a total of groups counted those people twice.
      Object.entries(r[p] || {}).forEach(([k, v]) => { if (k !== 'netPayUnknown') out[p][k] = r2((out[p][k] || 0) + (Number(v) || 0)); });
      // Net Pay not known for someone (payroll and no payroll journal): the sum leaves them out and says so.
      if (r[p] && r[p].netPay === null) out[p].netPayUnknown = (out[p].netPayUnknown || 0) + 1;
      else if (r[p]?.netPayUnknown) out[p].netPayUnknown = (out[p].netPayUnknown || 0) + r[p].netPayUnknown;
      addAccounts(out.accounts[p], r.accounts?.[p]);
      out.workersComp[p].push(...(r.workersComp?.[p] || []).map((w) => ({ ...w, name: r.name || r.label })));
    });
    HOUR_KEYS.forEach((k) => { out[k] += Number(r[k]) || 0; });
    out.hoursIn = out.hoursIn && r.hoursIn !== false;
    // Cost Per Hour Worked adds up only the people whose hours cover their months (hourParts).
    const hp = r.hourCost != null ? { cost: r.hourCost, min: r.hourMin } : hourParts(r);
    out.hourCost = r2((out.hourCost || 0) + hp.cost);
    out.hourMin = (out.hourMin || 0) + hp.min;
  });
  out.codes = [...new Set(out.codes)];
  return out;
}

/**
 * Nothing in this period, and gone: marked as left in People, or not in People
 * at all (Neil, 12/30/2026: "Only if they left in the current year should it
 * still show"). They are off the list; `withPriorOf` keeps what they cost in
 * the period before's total. Someone who left and was paid in the period IS on
 * the list (`leftWords`), so the period's total is everybody's. Pure.
 */
export const paidOnlyBefore = (r) => !!r.priorOnly && (r.active === false || !r.inPeople);

/** "Left 09/03/2026" for someone no longer working here, else ''. */
export const leftWords = (r) => (r?.active !== false ? '' : r.leftOn ? `Left ${formatDate(r.leftOn)}` : 'No longer working here');

/** A total with the period-before figures of people who are not on the list. They are not counted as people. Pure. */
export const withPriorOf = (rows, offList) => (offList?.length ? { ...combine([...rows, ...offList]), people: combine(rows).people } : combine(rows));

/** The totals by company or by department: one row per group, each the combined people. */
export function groupRows(rows, by) {
  const keyOf = by === 'company'
    ? (r) => [r.company || '', r.companyName || 'No Company']
    : (r) => [r.department || '', r.department || 'No Department'];
  const groups = new Map();
  (rows || []).forEach((r) => {
    const [k, label] = keyOf(r);
    const g = groups.get(k) || { key: k, label, members: [] };
    g.members.push(r);
    groups.set(k, g);
  });
  return [...groups.values()]
    .map((g) => ({ ...combine(g.members), key: g.key, label: g.label, people: g.members.length }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * What one figure's drill-down reads: the employee IDs and the accounts
 * ("61903:c" = that account's credits only) behind `key` in `period` -
 * one `account` only when an Other Benefits account was clicked.
 */
export function drillSpec(subject, key, period, account = null) {
  const leaves = key === 'workersComp' ? leafSpecs('totalPayroll') : leafSpecs(key);
  const specs = [];
  drillAccounts(subject, key, period, account).forEach((a) => {
    const spec = `${a.account}${a.side ? `:${a.side}` : ''}`;
    if (!specs.includes(spec)) specs.push(spec);
  });
  // The employee's side of pay is the payroll journal's alone, so its lines are read from that journal.
  const payroll = leaves.length > 0 && leaves.every(({ line }) => !!LINE[line]?.payroll);
  return { employees: subject?.codes || (subject?.code ? [subject.code] : []), accounts: specs, payroll };
}
/** The account rows behind `key` in `period` ({ account, title, side, amount, part }) - one `account` only when asked. */
export function drillAccounts(subject, key, period, account = null) {
  const leaves = key === 'workersComp' ? leafSpecs('totalPayroll') : leafSpecs(key);
  return leaves.flatMap(({ line, part }) => (subject?.accounts?.[period]?.[line] || [])
    .filter((a) => (!account || a.account === account) && (part === undefined || (a.part || '') === part)));
}
/** The most accounts one drill-down reads (the server's MAX_DRILL_ACCOUNTS). */
export const MAX_DRILL_ACCOUNTS = 60;

/** "Year Ending 12/31/2026" for a whole year (as Intacct heads its columns), else "01/01/2026 - 09/30/2026". */
export function periodLabel(from, to) {
  if (!from || !to) return '';
  if (from.slice(5) === '01-01' && to.slice(5) === '12-31' && from.slice(0, 4) === to.slice(0, 4)) return `Year Ending ${formatDate(to)}`;
  return `${formatDate(from)} - ${formatDate(to)}`;
}

const HOUR_SHORT = Object.fromEntries(HOUR_COLUMNS.map((c) => [c.key, c.short]));

/**
 * One person's (or group's) report as rows, Intacct's layout (STATEMENT).
 * Each row: { kind: 'section' | 'heading' | 'line' | 'account' | 'hours' |
 * 'rate' | 'total', section, group, level, key, label, prior, cur }. A
 * section or group heading carries its total too, shown on the heading while
 * it is folded (as Intacct shows "Other Benefits 1,087.16"). Hours are Time
 * Clock's and rates the pay setup's, for the period asked only (prior null).
 */
export function statementRows(subject) {
  const out = [];
  const val = (p, k) => Number(subject?.[p]?.[k]) || 0;
  // Net Pay the payroll journal could not tell stays null (Not known on screen, blank on paper), never 0.
  const known = (p, k) => (subject?.[p]?.[k] === null ? null : val(p, k));
  const money = (k) => ({ key: k, prior: known('prior', k), cur: known('cur', k) });
  const hoursIn = subject?.hoursIn !== false;
  const hoursAt = (k) => (hoursIn ? hoursOf(subject?.[k]) : null);
  STATEMENT.forEach((s) => {
    out.push({ kind: 'section', section: s.id, group: null, level: 0, label: s.heading, ...(s.total ? money(s.total) : { key: null, prior: null, cur: null }) });
    s.groups.forEach((g) => {
      const at = { section: s.id, group: g.id };
      if (g.rates) {
        out.push({ kind: 'heading', ...at, level: 1, label: g.heading, key: null, prior: null, cur: null });
        const rate = Number(subject?.rate) || 0;
        out.push({ kind: 'rate', ...at, level: 2, key: 'hourly', label: 'Hourly', prior: null, cur: subject?.payType === 'hourly' ? rate : null });
        out.push({ kind: 'rate', ...at, level: 2, key: 'fixed', label: 'Fixed (per month)', prior: null, cur: subject?.payType === 'salary' ? rate : null });
        return;
      }
      if (g.hours) {
        const total = hoursIn ? r2(g.hours.reduce((n, k) => n + hoursOf(subject?.[k]), 0)) : null;
        out.push({ kind: 'heading', ...at, level: 1, label: g.heading, key: null, prior: null, cur: total, hours: true });
        g.hours.forEach((k) => out.push({ kind: 'hours', ...at, level: 2, key: k, label: HOUR_SHORT[k], prior: null, cur: hoursAt(k) }));
        out.push({ kind: 'total', ...at, level: 1, key: null, label: g.totalLabel, prior: null, cur: total, hours: true });
        return;
      }
      out.push({ kind: 'heading', ...at, level: 1, label: g.heading, ...money(g.total) });
      (g.lines || []).forEach((k) => {
        if (LINE[k].optional && !val('cur', k) && !val('prior', k)) return;
        out.push({ kind: 'line', ...at, level: 2, label: LINE[k].label, ...money(k) });
      });
      if (g.accounts) {
        const seen = new Map();
        ['prior', 'cur'].forEach((p) => (subject?.accounts?.[p]?.[g.accounts] || []).forEach((a) => {
          const row = seen.get(a.account) || { kind: 'account', ...at, level: 2, key: g.accounts, account: a.account, label: `${a.account} ${a.title || ''}`.trim(), prior: 0, cur: 0 };
          row[p] = r2(row[p] + a.amount);
          seen.set(a.account, row);
        }));
        out.push(...[...seen.values()].sort((a, b) => a.account.localeCompare(b.account)));
      }
      out.push({ kind: 'total', ...at, level: 1, label: g.totalLabel || LINE[g.total].label, ...money(g.total) });
    });
    (s.lines || []).forEach((k) => out.push({ kind: 'line', section: s.id, group: null, level: 1, label: LINE[k].label, ...money(k) }));
    if (s.total) out.push({ kind: 'total', section: s.id, group: null, level: 0, label: LINE[s.total].label, strong: true, ...money(s.total) });
  });
  return out;
}

/** The rows left on screen with some sections / groups folded (`folded` = a Set of their ids). */
export function visibleRows(rows, folded) {
  return (rows || []).filter((r) => {
    if (r.kind === 'section') return true;
    if (folded?.has(r.section)) return false;
    if (r.kind === 'heading') return true;
    return !(r.group && folded?.has(r.group));
  });
}

/** The statement as a linesExport table (Excel / PDF / CSV / Print) - every group open. */
export function statementTable(subject, { name = '', curLabel = '', priorLabel = '', annualHours = 2080 } = {}) {
  const rows = statementRows(subject).map((r) => {
    const label = `${'  '.repeat(r.level)}${r.label}`;
    // A heading's figure is its total row's; on paper the total row says it.
    if (r.kind === 'section' || r.kind === 'heading') return [label, '', ''];
    return [label, r.prior ?? '', r.cur ?? ''];
  });
  return {
    title: `Employee Compensation Report - ${name}`,
    subtitle: 'From the Intacct ledger; hours from Time Clock; pay and tenure from People',
    period: curLabel.replace(/\//g, '-'),
    columns: [{ label: 'Line', num: false, width: 260 }, { label: priorLabel, num: true, width: 120 }, { label: curLabel, num: true, width: 120 }],
    // One person's pay and tenure lead their report (12/01/2026); a group has none.
    rows: [...payExportRows(subject?.pay, annualHours), ...rows],
    totals: null,
  };
}

export const payTypeLabel = (t) => (t === 'salary' ? 'Salary' : t === 'hourly' ? 'Hourly' : '');
export const rateLabel = (p) => (p.payType === 'salary' ? 'per month' : p.payType === 'hourly' ? 'per hour' : '');


// ── Pay setup, tenure and pay history (Neil, 12/01/2026) ────────────────────
// "Pull in employee rate history and tenure with the company as well as
// current salary or pay details." All of it is the pay SETUP from People
// (GET /accounting/compensation/pay), set beside the ledger's figures by the
// person the ledger row was matched to - never by a code People has on
// somebody else. What was paid stays the ledger's; nothing here is posted, so
// nothing here drills to ledger lines.

const EMPLOYMENT = { full_time: 'Full Time', part_time: 'Part Time', contractor: 'Contractor', intern: 'Intern' };
export const employmentLabel = (t) => EMPLOYMENT[t] || '';

/** 43 -> "3 Years 7 Months"; 7 -> "7 Months"; 0 -> "Under 1 Month"; null -> ''. */
export function tenureText(months) {
  if (months == null || months === '' || Number.isNaN(Number(months))) return '';
  const m = Math.max(0, Math.floor(Number(months)));
  if (m < 1) return 'Under 1 Month';
  const y = Math.floor(m / 12);
  const rest = m % 12;
  return [y ? plural(y, 'Year', 'Years') : '', rest ? plural(rest, 'Month', 'Months') : ''].filter(Boolean).join(' ');
}

/** "$21.00" / "₹90,000.00" - a pay figure in its own currency (never converted). */
export const payMoney = (v, currency = 'USD') => `${moneyPrefix(currency)}${formatAmount(Math.abs(Number(v) || 0))}`;
export const payUnit = (payType) => (payType === 'salary' ? 'per month' : payType === 'hourly' ? 'per hour' : '');
const signed = (n) => (Number(n) < 0 ? '-' : '+');
/** "+7.69%" / "-9.09%" ('' when there is no percent to give). */
export const pctText = (n) => {
  if (n == null || Number.isNaN(Number(n))) return '';
  const t = Math.abs(Number(n)).toLocaleString('en-US', { maximumFractionDigits: 2 });
  return `${showsZero(t) ? '' : signed(n)}${t}%`;
};
/** What one history entry changed: "+$1.50 (+7.69%)", "Pay Type Changed", or '' for the first on record. */
export function changeText(e, currency = e?.currency) {
  if (!e) return '';
  if (e.change == null) return e.note || '';
  const pct = pctText(e.pct);
  return `${signed(e.change)}${payMoney(e.change, currency)}${pct ? ` (${pct})` : ''}`;
}
/** The kind of change, for the Pay Changes table: Raise, Decrease, the note, or First Rate on Record. */
export function changeKind(e) {
  if (!e) return '';
  if (e.change != null) return e.change < 0 ? 'Decrease' : 'Raise';
  return e.note || 'First Rate on Record';
}

const blankLines = () => Object.fromEntries(LINES.map((l) => [l.key, 0]));
const up = (v) => String(v || '').toUpperCase();

/**
 * The pay setup beside each row of the ledger report, and a row for every
 * person working here today with a pay rate and NOTHING on the ledger in the
 * months asked (`offLedger`) - until now they were not on the report at all.
 * How a person signs in does not matter (production, 12/01/2026: three people
 * with guest sign-ins are paid hourly) - a pay rate in People is what counts.
 * `to` = the period's last day: someone who starts after it is not expected
 * on its ledger. A row whose People code names somebody else (`nameMismatch`)
 * gets no pay - it would be the wrong person's.
 */
export function withPay(people, pay, { to = '' } = {}) {
  const list = pay?.people || [];
  const byEmail = new Map();
  const byCode = new Map();
  list.forEach((p) => {
    if (p.email) byEmail.set(p.email.toLowerCase(), p);
    if (p.code && (!byCode.has(up(p.code)) || p.active)) byCode.set(up(p.code), p);
  });
  const used = new Set();
  const rows = (people || []).map((r) => {
    if (r.nameMismatch) return r;
    const p = (r.email && byEmail.get(String(r.email).toLowerCase())) || (r.inPeople && !r.email ? byCode.get(up(r.code)) : null) || null;
    if (!p) return r;
    used.add(p);
    return { ...r, pay: p };
  });
  const extra = pay ? list.filter((p) => p.active && Number(p.rate) > 0 && !used.has(p) && (!p.startDate || !to || p.startDate <= to))
    .map((p) => ({
      code: p.code || '', name: p.name || p.email, email: p.email || '', company: p.company || '', companyName: p.companyName || '',
      department: p.department || '', title: p.title || '', inPeople: true, active: true, nameMismatch: '', offLedger: true,
      cur: blankLines(), prior: blankLines(), accounts: { cur: {}, prior: {} }, workersComp: { cur: [], prior: [] }, pay: p,
    })) : [];
  const key = (r) => [String(r.companyName || '').toLowerCase(), String(r.department || '').toLowerCase(), String(r.name || '').toLowerCase()];
  const all = [...rows, ...extra];
  if (extra.length) all.sort((a, b) => { const x = key(a); const y = key(b); return x[0].localeCompare(y[0]) || x[1].localeCompare(y[1]) || x[2].localeCompare(y[2]); });
  return { rows: all, offLedger: extra.length };
}

/**
 * A row's key in the table: its employee ID, else its email (a person off the
 * ledger may have no ID yet). A ledger row whose code People has on somebody
 * else keeps a key of its own - that somebody may be a row too.
 */
export const rowKey = (r) => (r.nameMismatch ? `${r.code}~ledger` : r.code || r.email || r.name);

/**
 * The cost and the minutes Cost Per Hour Worked may use for one person: only
 * when Time Clock has hours for every month of theirs in the range - a person
 * paid all year who started punching in July would otherwise read as twice
 * the cost per hour. `months` = the months of the range that have started
 * (the row carries `rangeMonths` and `rangeFrom`, set by withRange).
 */
export function hourParts(r) {
  const min = (Number(r?.regMin) || 0) + (Number(r?.overtimeMin) || 0);
  const cost = Number(r?.cur?.totalEmployer) || 0;
  if (r?.hoursIn === false || !min || cost <= 0 || !r.rangeMonths) return { cost: 0, min: 0 };
  let expected = r.rangeMonths;
  const start = String(r.pay?.startDate || '').slice(0, 7);
  if (start && r.rangeFrom && start > r.rangeFrom) expected = Math.max(1, expected - monthsBetween(r.rangeFrom, start) + 1);
  return (Number(r.hourMonths) || 0) >= expected ? { cost, min } : { cost: 0, min: 0 };
}

/** Each row told which months of the range have started, so hourParts can judge its hours. */
export function withRange(rows, range) {
  if (!range) return rows || [];
  const months = monthsBetween(range[0], range[1]);
  return (rows || []).map((r) => ({ ...r, rangeMonths: months, rangeFrom: range[0] }));
}

/**
 * Four figures worked out from a row (a person, a group or the total) - none
 * of them posted, so none drills down:
 *   costPerHour  Total Employer Expenses / hours worked (Time Clock), see hourParts
 *   burdenPct    what the company paid on top of gross pay (benefits, payroll
 *                taxes, workers' comp) as a percent of Total Payroll Expenses -
 *                since 12/17/2026 without the spend in support of the job
 *                (fuel on a company card is not a burden on pay)
 *   overtimePct  Overtime Payroll as a percent of Total Payroll Expenses
 *   yoyPct       Total Employer Expenses against the same months a year before
 * Each is null when there is nothing to divide by.
 */
export function insight(r) {
  const cur = r?.cur || {};
  const prior = r?.prior || {};
  const gross = Number(cur.totalPayroll) || 0;
  const employer = Number(cur.totalEmployer) || 0;   // Intacct's total: Cost Per Hour and the prior-year change keep reading it
  const hp = r?.hourCost != null ? { cost: r.hourCost, min: r.hourMin } : hourParts(r);
  const before = Number(prior.totalEmployer) || 0;
  return {
    costPerHour: hp.min > 0 && hp.cost > 0 ? r2(hp.cost / (hp.min / 60)) : null,
    burdenPct: gross > 0 ? r2((Number(cur.onTop) || 0) / gross * 100) : null,
    overtimePct: gross > 0 ? r2((Number(cur.overtime) || 0) / gross * 100) : null,
    yoyPct: before > 0 ? r2((employer - before) / before * 100) : null,
  };
}
export const INSIGHT_COLUMNS = [
  { key: 'costPerHour', label: 'Cost Per Hour Worked', type: 'amount', hint: "Total Employer Expenses divided by Time Clock's regular and overtime hours. Blank unless Time Clock has hours for every month of the person's in the range." },
  { key: 'burdenPct', label: 'Burden %', type: 'number', hint: 'What the company paid on top of gross pay - benefits, payroll taxes and workers\' comp - as a percent of Total Payroll Expenses.' },
  { key: 'overtimePct', label: 'Overtime %', type: 'number', hint: 'Overtime Payroll as a percent of Total Payroll Expenses.' },
  { key: 'yoyPct', label: 'Change From Prior Year %', type: 'number', hint: 'Total Employer Expenses against the same months a year before. Blank when there was none.' },
];

/** The Annualized Base of the rows, per currency (dollars and rupees are never added): [{ currency, amount, people }]. */
export function annualBaseTotals(rows) {
  const by = new Map();
  (rows || []).forEach((r) => {
    const p = r.pay;
    if (!p || !(Number(p.annualBase) > 0)) return;
    const g = by.get(p.currency || 'USD') || { currency: p.currency || 'USD', amount: 0, people: 0 };
    g.amount = r2(g.amount + Number(p.annualBase));
    g.people += 1;
    by.set(g.currency, g);
  });
  return [...by.values()].sort((a, b) => (a.currency === 'USD' ? -1 : b.currency === 'USD' ? 1 : a.currency.localeCompare(b.currency)));
}

/**
 * Every pay change that took effect from `from` to `to` (YYYY-MM-DD), newest
 * first, one row each. The "since always" entry is not a change, and neither
 * is a row that only moved the overtime rule. `people` = pay.people; pass
 * `showInactive` to keep people who have left.
 */
export function payChangeRows(pay, { from = '', to = '', showInactive = false } = {}) {
  const out = [];
  (pay?.people || []).forEach((p) => {
    if (!showInactive && !p.active) return;
    (p.history || []).forEach((e, i) => {
      if (!e.effectiveDate || (from && e.effectiveDate < from) || (to && e.effectiveDate > to)) return;
      if (e.change == null && e.note === 'Overtime Rule Changed') return;
      out.push({
        key: `${p.email || p.code || p.name}|${e.effectiveDate}|${i}`, name: p.name, code: p.code || '', email: p.email || '',
        companyName: p.companyName || '', department: p.department || '', title: p.title || '', active: p.active,
        effectiveDate: e.effectiveDate, payType: e.payType, previous: e.previous, rate: e.rate, change: e.change, pct: e.pct,
        note: e.note || '', currency: e.currency || 'USD', kind: changeKind(e), changedBy: e.changedBy || '', changedAt: e.changedAt || '',
      });
    });
  });
  return out.sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate) || a.name.localeCompare(b.name));
}

const names = (list, max = 4) => (list.length <= max ? list.join(', ') : `${list.slice(0, max).join(', ')} and ${list.length - max} more`);

/**
 * What the report cannot say because People or the ledger is missing it -
 * one plain sentence each, in the order to fix them. `rows` = the people rows
 * on screen (ledger and off-ledger).
 */
export function gapNotes({ pay, rows = [], notInPeople = 0, paycheckRead = true, timeClockOnly = [] } = {}) {
  const out = [];
  if (!paycheckRead) out.push('The payroll journal could not be read, so take-home (Employee Net Pay) is not known. Refresh reads it again.');
  const noStart = pay?.gaps?.noStartDate || [];
  const noRate = pay?.gaps?.noRate || [];
  if (noStart.length) out.push(`No start date in People, so no tenure, for ${names(noStart)}.`);
  if (noRate.length) out.push(`No pay rate in People for ${names(noRate)}.`);
  if (notInPeople) out.push(`${plural(notInPeople, 'employee ID on the ledger matches', 'employee IDs on the ledger match')} nobody in People, so ${notInPeople === 1 ? 'that row has' : 'those rows have'} no company, department, tenure or pay.`);
  const onLedger = rows.filter((r) => !r.offLedger && (Number(r.cur?.totalPayroll) || 0) > 0);
  const noWc = onLedger.filter((r) => r.hasRate === false).length;
  if (noWc) out.push(`No workers' comp rate is set for ${noWc === onLedger.length ? (noWc === 1 ? 'the one person paid' : `any of the ${noWc} people paid`) : `${noWc} of the ${onLedger.length} people paid`}, so Workers' Comp, Company Paid on Top and All In leave it out for them.`);
  // Net pay credited to Payroll Liability under a different employee in Intacct (production, 2026: six pay runs).
  const gap = rows.filter((r) => Math.abs(Number(r.cur?.netPayGap) || 0) >= 0.01).map((r) => r.name);
  if (gap.length) out.push(`Take-home does not tie to what payroll credited to Payroll Liability for ${names(gap)}. A net pay line tagged to a different employee in Intacct reads this way.`);
  if (timeClockOnly.length) out.push(`Time Clock has hours and the ledger has nothing for ${names(timeClockOnly)}.`);
  return out;
}

/** One person's pay and tenure in words, for their report and its export: [[label, text]]. */
export function payFacts(p, { annualHours = 2080 } = {}) {
  if (!p) return [];
  const out = [];
  out.push(['Hire Date', p.startDate ? formatDate(p.startDate) : 'Not set in People']);
  if (p.tenureMonths != null) out.push(['Tenure', tenureText(p.tenureMonths)]);
  if (employmentLabel(p.employmentType)) out.push(['Employment Type', employmentLabel(p.employmentType)]);
  if (Number(p.rate) > 0) {
    out.push(['Current Rate', `${payMoney(p.rate, p.currency)} ${payUnit(p.payType)}${p.rateEffective ? ` since ${formatDate(p.rateEffective)}` : ''}`]);
    out.push(['Annualized Base', `${payMoney(p.annualBase, p.currency)} (${p.payType === 'salary' ? 'the monthly salary x 12' : `the hourly rate x ${Number(annualHours).toLocaleString('en-US')} hours`})`]);
    const lc = p.lastChange;
    out.push(['Last Pay Change', lc ? `${changeText(lc)} on ${formatDate(lc.effectiveDate)}${p.monthsSinceChange != null ? ` - ${p.monthsSinceChange < 1 ? 'under a month ago' : `${tenureText(p.monthsSinceChange).toLowerCase()} ago`}` : ''}` : 'None on record']);
    if (p.upcoming) out.push(['Already Entered', `${payMoney(p.upcoming.rate, p.upcoming.currency)} ${payUnit(p.upcoming.payType)} from ${formatDate(p.upcoming.effectiveDate)}`]);
  } else {
    out.push(['Current Rate', 'Not set in People']);
  }
  return out;
}

/** The pay history as export rows under the facts: [label, '', ''] lines for statementTable. */
function payExportRows(p, annualHours) {
  if (!p) return [];
  const rows = [['Pay and Tenure (People)', '', ''], ...payFacts(p, { annualHours }).map(([k, v]) => [`  ${k}: ${v}`, '', ''])];
  if ((p.history || []).length) {
    rows.push(['  Pay History', '', '']);
    p.history.forEach((e) => rows.push([`    ${e.effectiveDate ? formatDate(e.effectiveDate) : 'Since always'}: ${payMoney(e.rate, e.currency)} ${payUnit(e.payType)}${changeText(e) ? ` - ${changeText(e)}` : ''}`, '', '']));
  }
  return rows;
}


// ── Pay history from before Nexus: the one-time import (Neil, 12/01/2026) ───
// The server decides everything (routers/accounting_compensation.py
// plan_pay_history); here only the template is written and the file is read.
export const PAY_HISTORY_HEADERS = ['Employee ID', 'Employee', 'Effective Date', 'Pay Type', 'Rate', 'What Nexus Has (Leave As Is)'];
const csvCell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));

/**
 * The template as CSV text: one row per person working here with a pay rate,
 * carrying the OLDEST rate Nexus has for them - the rate their last row must
 * end at. The person filling it gives that row its date and adds the earlier
 * rates above it.
 */
export function payHistoryTemplate(pay) {
  const rows = (pay?.people || []).filter((p) => p.active && Number(p.rate) > 0 && (p.history || []).length)
    .map((p) => {
      const oldest = p.history[p.history.length - 1];
      const has = `${formatAmount(oldest.rate)} ${payUnit(oldest.payType)} ${oldest.effectiveDate ? `from ${formatDate(oldest.effectiveDate)}` : 'since always'}`;
      return [p.code || p.email, p.name, '', payTypeLabel(oldest.payType), oldest.rate, has];
    });
  return [PAY_HISTORY_HEADERS, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
}

/**
 * A filled file as the rows the import takes. Columns are found by their
 * heading (any order, any case); a blank line is skipped. `error` says what
 * is wrong with the file as a whole.
 */
export function readPayHistoryFile(text) {
  const table = parseCsv(text).filter((r) => r.some((c) => c !== ''));
  if (!table.length) return { rows: [], error: 'The file is empty.' };
  const head = table[0].map((h) => h.toLowerCase());
  const at = (...names) => head.findIndex((h) => names.includes(h));
  const col = { employee: at('employee id', 'work email', 'email'), day: at('effective date'), type: at('pay type'), rate: at('rate') };
  const missing = [['Employee ID', col.employee], ['Effective Date', col.day], ['Pay Type', col.type], ['Rate', col.rate]].filter(([, i]) => i < 0).map(([n]) => n);
  if (missing.length) return { rows: [], error: `The file has no ${missing.join(', ')} column. Start from the template.` };
  const rows = table.slice(1).map((r) => ({ employee: r[col.employee] || '', effectiveDate: r[col.day] || '', payType: r[col.type] || '', rate: r[col.rate] || '' }));
  return rows.length ? { rows, error: '' } : { rows: [], error: 'The file has headings and no rows.' };
}


// ── The period, the list's own columns and its sentence (Neil, 12/17/2026) ──
const pad2 = (n) => String(n).padStart(2, '0');
const monthOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;

/** The period picks. Each gives [from, to] months; the server reads a period still running through today. */
export const PERIODS = [
  { key: 'year', label: 'This Year So Far', range: (now) => [`${now.getFullYear()}-01`, `${now.getFullYear()}-12`] },
  { key: 'lastYear', label: 'Last Year', range: (now) => [`${now.getFullYear() - 1}-01`, `${now.getFullYear() - 1}-12`] },
  { key: 'last12', label: 'Last 12 Months', range: (now) => [monthOf(new Date(now.getFullYear(), now.getMonth() - 11, 1)), monthOf(now)] },
];
export const presetRange = (key, now = new Date()) => PERIODS.find((p) => p.key === key)?.range(now) || null;
/** The pick a range is, or 'custom'. */
export function presetOf([from, to] = [], now = new Date()) {
  const hit = PERIODS.find((p) => { const r = p.range(now); return r[0] === from && r[1] === to; });
  return hit ? hit.key : 'custom';
}

/** The days the figures cover: the period through the day the server read it to. */
export function coveredLabel(report) {
  if (!report?.from) return '';
  return `${formatDate(report.from)} - ${formatDate(report.through || report.to)}`;
}
/** What the prior figures are, in words: "the same days of 2025", "2025", "the same months a year before". */
export function priorWords(report) {
  const p = report?.prior;
  if (!p?.from) return '';
  const oneYear = p.from.slice(0, 4) === (p.through || p.to).slice(0, 4);
  if (report.through && report.through < report.to) return oneYear ? `the same days of ${p.from.slice(0, 4)}` : 'the same days a year before';
  if (oneYear && p.from.slice(5) === '01-01' && p.to.slice(5) === '12-31') return p.from.slice(0, 4);
  return 'the same months a year before';
}
/** The heading of the comparison column: "vs Same Days 2025", "vs 2025", "vs a Year Before". */
export function priorHeading(report) {
  const w = priorWords(report);
  if (!w) return 'vs a Year Before';
  if (w.startsWith('the same days of ')) return `vs Same Days ${w.slice(-4)}`;
  if (/^\d{4}$/.test(w)) return `vs ${w}`;
  return 'vs a Year Before';
}

/** Employee or Contractor, and how they are paid: { main, sub } ('' when People has no pay setup for the row). */
export function worksAs(r) {
  const p = r?.pay;
  if (!p) return { main: '', sub: '' };
  const main = p.employmentType === 'contractor' ? 'Contractor' : p.employmentType === 'intern' ? 'Intern' : 'Employee';
  const how = p.payType === 'salary' ? 'Monthly' : p.payType === 'hourly' ? 'Hourly' : '';
  const cur = p.currency && p.currency !== 'USD' && Number(p.rate) > 0 ? `paid in ${p.currency}` : '';
  return { main, sub: [how, cur].filter(Boolean).join(', ') };
}
export const isContractor = (r) => r?.pay?.employmentType === 'contractor';

/**
 * All In against the prior period: { pct, text }. Worked out, so it opens how
 * it is made, never ledger lines. "About the Same" inside half a percent;
 * nothing to compare with says so.
 */
export function vsPrior(r) {
  const now = Number(r?.cur?.allIn) || 0;
  const before = Number(r?.prior?.allIn) || 0;
  if (!(before > 0)) return { pct: null, text: now > 0 ? 'Nothing Then' : '' };
  if (!(now > 0)) return { pct: -100, text: 'Nothing Now' };
  const pct = r2((now - before) / before * 100);
  const whole = Math.round(pct);
  return { pct, text: whole === 0 ? 'About the Same' : `${whole > 0 ? '+' : '-'}${Math.abs(whole).toLocaleString('en-US')}%` };
}

/** "$1,234,567" - a whole-dollar figure for a sentence (the table keeps the cents). */
export const wholeDollars = (n) => `${Number(n) < 0 ? '-' : ''}$${Math.abs(Math.round(Number(n) || 0)).toLocaleString('en-US')}`;

/** "12% more than", "4% less than", "about the same as" - for the sentence over the list. */
export function moreOrLess(now, before) {
  if (!(Number(before) > 0)) return '';
  const whole = Math.round((Number(now) - Number(before)) / Number(before) * 100);
  return whole === 0 ? 'about the same as' : `${Math.abs(whole).toLocaleString('en-US')}% ${whole > 0 ? 'more' : 'less'} than`;
}

/** What is missing, counted for the one link over the list ("4 things are missing"). */
export const missingWords = (n) => (n === 1 ? '1 thing is missing' : `${n} things are missing`);

/** The period in a few words, for a heading: "2026 So Far", "2025", or the days. */
export function periodShort(report) {
  if (!report?.from) return '';
  const through = report.through || report.to;
  const year = report.from.slice(0, 4);
  const wholeYear = report.from.slice(5) === '01-01' && report.to.slice(5) === '12-31' && report.to.slice(0, 4) === year;
  if (wholeYear) return through < report.to ? `${year} So Far` : year;
  return `${formatDate(report.from)} - ${formatDate(through)}`;
}
/** The same inside a sentence: "so far in 2026", "in 2025", "from 07/01/2026 to 12/17/2026". */
export function periodPhrase(report) {
  const short = periodShort(report);
  if (!short) return '';
  if (short.endsWith(' So Far')) return `so far in ${short.slice(0, 4)}`;
  if (/^\d{4}$/.test(short)) return `in ${short}`;
  return `from ${formatDate(report.from)} to ${formatDate(report.through || report.to)}`;
}
/** The prior period in a few words, for a heading: "Same Days 2025", "2024", "A Year Before". */
export function priorShort(report) {
  const h = priorHeading(report);
  return h.startsWith('vs ') ? h.slice(3).replace(/^a /, 'A ') : h;
}

// How the list is read (the 12/17/2026 pass): the paragraph that stood under
// the table is a link over it, as on Income Roll - it takes no height until
// it is asked for. [term, sentence].
export const HOW_TO_READ = [
  ['Paid to Them', 'Gross pay and bonuses on the ledger lines that carry the person, plus fees paid for their work - also when the fee went through another vendor.'],
  ['Bonus', 'The Bonus account, and any other line that carries the person and says bonus in its memo - a Diwali bonus booked as a fee is a bonus, not their pay.'],
  ['Company Paid on Top', "Employer payroll taxes, the company's health insurance and 401(k) lines, and workers' comp at the rate set in People."],
  ['Spent in Support', 'Every other expense line in Intacct that carries the person - fuel, tools, travel. Not pay.'],
  ['All In', 'The three together. A cash advance is not a cost and is left out.'],
  ['Against Before', 'All In against the same days a year before. A period still running is read through today on both sides.'],
  ['Pay Today, Hired', 'The pay setup in People as of today, not the ledger. Pay in another currency is never converted or added to dollars.'],
  ['Click', 'A name opens the person. An amount opens its ledger lines. A figure that is worked out opens how it is made.'],
  ['Columns', "Every line of Intacct's Employee Compensation Report, Time Clock's hours and the worked-out percents are under Columns."],
];
