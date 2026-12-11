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
  { key: 'people', label: 'By Employee' },
  { key: 'company', label: 'By Company' },
  { key: 'department', label: 'By Department' },
  // Neil, 12/01/2026: every pay change that took effect in the months asked.
  { key: 'changes', label: 'Pay Changes' },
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
export const LINES = [
  { key: 'bonus', label: 'Bonus', shown: true },
  { key: 'payroll', label: 'Salaried / Hourly Payroll', shown: true },
  // Charmi, Teams 11/05/2026: "I do not see Overtime Payroll" - account 61909.
  { key: 'overtime', label: 'Overtime Payroll', shown: true },
  { key: 'totalPayroll', label: 'Total Payroll Expenses', parts: ['bonus', 'payroll', 'overtime'] },
  // 10/30 (Charmi: "401K Compensation is not included... there should be
  // breakdown"): the benefit parts show beside their total, not only
  // behind Columns.
  { key: 'k401', label: '401(k) Contribution (Company)', shown: true },
  { key: 'health', label: 'Health Insurance (Company)', shown: true },
  { key: 'totalBenefits', label: 'Total Benefits', parts: ['k401', 'health'], shown: true },
  { key: 'futa', label: 'FUTA' },
  { key: 'medicare', label: 'Medicare' },
  { key: 'socsec', label: 'Social Security' },
  { key: 'suta', label: 'SUTA' },
  { key: 'ett', label: 'CA Employment Training Tax' },
  { key: 'otherTaxes', label: 'Other Payroll Taxes', optional: true },
  { key: 'totalTaxes', label: 'Total Employer Payroll Taxes', parts: ['futa', 'medicare', 'socsec', 'suta', 'ett', 'otherTaxes'], shown: true },
  // Intacct keeps Other Benefits (every other expense line carrying the
  // employee, item 12) as its own group, outside Total Benefits.
  { key: 'otherBenefits', label: 'Other Benefits', byAccount: true, shown: true },
  { key: 'workersComp', label: "Workers' Comp", shown: true },
  { key: 'totalEmployer', label: 'Total Employer Expenses', parts: ['totalPayroll', 'totalBenefits', 'totalTaxes', 'otherBenefits', 'workersComp'], shown: true },
  // Charmi, Teams 11/05/2026: the employee's own health premium and 401(k)
  // come out of the paycheck - shown beside the company's share, so the
  // table does not read as if the company paid 100% of the insurance.
  { key: 'dedHealth', label: 'Health Insurance (Employee Deduction)', shown: true },
  { key: 'ded401k', label: '401(k) (Employee Deduction)', shown: true },
  { key: 'dedOther', label: 'Other Deductions', optional: true },
  { key: 'totalDeductions', label: 'Total Deductions from Gross Pay', parts: ['dedHealth', 'ded401k', 'dedOther'], shown: true },
  { key: 'fedWh', label: 'Federal Withholding' },
  { key: 'medicareWh', label: 'Medicare (Employee)' },
  { key: 'socsecWh', label: 'Social Security (Employee)' },
  { key: 'sdi', label: 'SDI' },
  { key: 'stateWh', label: 'State Withholding' },
  { key: 'totalWithheld', label: 'Total Employee Taxes Withheld', parts: ['fedWh', 'medicareWh', 'socsecWh', 'sdi', 'stateWh'] },
  { key: 'netPay', label: 'Employee Net Pay', parts: ['totalPayroll', 'totalDeductions', 'totalWithheld'], shown: true },
];
const LINE = Object.fromEntries(LINES.map((l) => [l.key, l]));
export const lineLabel = (key) => LINE[key]?.label || key;

/** The lines a figure is made of, down to the ledger's own (a total's parts, its parts' parts). */
export function leafLines(key) {
  const l = LINE[key];
  return l?.parts ? l.parts.flatMap(leafLines) : [key];
}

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
    const h = byId.get(String(p.code || '').toUpperCase());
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
      Object.entries(r[p] || {}).forEach(([k, v]) => { out[p][k] = r2((out[p][k] || 0) + (Number(v) || 0)); });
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
  const leaves = key === 'workersComp' ? leafLines('totalPayroll') : leafLines(key);
  const specs = [];
  leaves.forEach((leaf) => (subject?.accounts?.[period]?.[leaf] || []).forEach((a) => {
    if (account && a.account !== account) return;
    const spec = `${a.account}${a.side ? `:${a.side}` : ''}`;
    if (!specs.includes(spec)) specs.push(spec);
  }));
  return { employees: subject?.codes || (subject?.code ? [subject.code] : []), accounts: specs };
}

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
  const money = (k) => ({ key: k, prior: val('prior', k), cur: val('cur', k) });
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

/** A row's key in the table: its employee ID, else its email (a person off the ledger may have no ID yet). */
export const rowKey = (r) => r.code || r.email || r.name;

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
 *   burdenPct    employer cost above gross pay (benefits, taxes, other benefits,
 *                workers' comp) as a percent of Total Payroll Expenses
 *   overtimePct  Overtime Payroll as a percent of Total Payroll Expenses
 *   yoyPct       Total Employer Expenses against the same months a year before
 * Each is null when there is nothing to divide by.
 */
export function insight(r) {
  const cur = r?.cur || {};
  const prior = r?.prior || {};
  const gross = Number(cur.totalPayroll) || 0;
  const employer = Number(cur.totalEmployer) || 0;
  const hp = r?.hourCost != null ? { cost: r.hourCost, min: r.hourMin } : hourParts(r);
  const before = Number(prior.totalEmployer) || 0;
  return {
    costPerHour: hp.min > 0 && hp.cost > 0 ? r2(hp.cost / (hp.min / 60)) : null,
    burdenPct: gross > 0 ? r2((employer - gross) / gross * 100) : null,
    overtimePct: gross > 0 ? r2((Number(cur.overtime) || 0) / gross * 100) : null,
    yoyPct: before > 0 ? r2((employer - before) / before * 100) : null,
  };
}
export const INSIGHT_COLUMNS = [
  { key: 'costPerHour', label: 'Cost Per Hour Worked', type: 'amount', shown: true, hint: "Total Employer Expenses divided by Time Clock's regular and overtime hours. Blank unless Time Clock has hours for every month of the person's in the range." },
  { key: 'burdenPct', label: 'Burden %', type: 'number', shown: true, hint: 'Employer cost above gross pay - benefits, payroll taxes, other benefits and workers\' comp - as a percent of Total Payroll Expenses.' },
  { key: 'overtimePct', label: 'Overtime %', type: 'number', hint: 'Overtime Payroll as a percent of Total Payroll Expenses.' },
  { key: 'yoyPct', label: 'Change From Prior Year %', type: 'number', shown: true, hint: 'Total Employer Expenses against the same months a year before. Blank when there was none.' },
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
export function gapNotes({ pay, rows = [], notInPeople = 0 } = {}) {
  const out = [];
  const noStart = pay?.gaps?.noStartDate || [];
  const noRate = pay?.gaps?.noRate || [];
  if (noStart.length) out.push(`No start date in People, so no tenure, for ${names(noStart)}.`);
  if (noRate.length) out.push(`No pay rate in People for ${names(noRate)}.`);
  if (notInPeople) out.push(`${plural(notInPeople, 'employee ID on the ledger matches', 'employee IDs on the ledger match')} nobody in People, so ${notInPeople === 1 ? 'that row has' : 'those rows have'} no company, department, tenure or pay.`);
  const onLedger = rows.filter((r) => !r.offLedger && (Number(r.cur?.totalPayroll) || 0) > 0);
  const noWc = onLedger.filter((r) => r.hasRate === false).length;
  if (noWc) out.push(`No workers' comp rate is set for ${noWc === onLedger.length ? (noWc === 1 ? 'the one person paid' : `any of the ${noWc} people paid`) : `${noWc} of the ${onLedger.length} people paid`}, so Workers' Comp and Total Employer Expenses leave it out for them.`);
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
