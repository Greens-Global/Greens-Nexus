// The columns of Accounting > Reporting > Employee Compensation, one set per
// view, for the standard table view (tableView): what each column is called,
// how it sorts and filters, what it exports and whether it shows before the
// person picks columns. ONE definition a view - the screen draws the cells,
// this says what the column IS (the 12/17/2026 pass; the people view had its
// columns written out twice).
//
// The people view leads with ten columns that fit a 1440 window: who, how
// they work for us, since when, their pay today, then what they cost read the
// new way (paid to them, of which bonuses, paid on top, spent in support, all
// in) and against the same days a year before. Every column of the old table
// is still here, off until picked under Columns - the keys are unchanged, so
// a saved view keeps naming them.
import { formatAmount } from './Amount';
import { formatDate } from '../../lib/datetime';
import { formatHM } from '../../lib/hoursText';
import {
  COLUMN_LINES, employmentLabel, HOUR_COLUMNS, hoursOf, insight, INSIGHT_COLUMNS, leftWords, payTypeLabel, payUnit, pctText, periodShort, priorHeading,
  tenureText, vsPrior, worksAs,
} from './compensationModel';

/** The pay setup on a row: People's, else Time Clock's for the period (a ledger row with no People match has neither). */
export const payOf = (r) => (r.pay && Number(r.pay.rate) > 0 ? r.pay : { payType: r.payType, rate: r.rate, currency: r.currency });
export const insightText = (c, v) => (v == null ? '' : c.type === 'amount' ? formatAmount(v) : `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`);
const LEAD = new Set(['paid', 'bonus', 'onTop', 'support', 'allIn']);

const personColumn = { key: 'name', label: 'Person', fixed: true, text: (r) => r.name || '', exportAs: [{ label: 'Person', width: 160, get: (r) => r.name }, { label: 'Employee ID', width: 80, get: (r) => r.code }] };
const worksAsColumn = { key: 'worksAs', label: 'Works As', text: (r) => { const w = worksAs(r); return [w.main, w.sub].filter(Boolean).join(', '); } };
const vsPriorColumn = (report) => ({ key: 'vsPrior', label: priorHeading(report), type: 'number', value: (r) => vsPrior(r).pct ?? '', text: (r) => vsPrior(r).text });
// A figure the server could not know (Net Pay with no payroll journal) is null: blank in an export, never 0.00 added to the total.
const moneyColumn = (l) => ({ key: l.key, label: l.list || l.label, type: 'amount', total: true, off: !l.shown,
  value: (r) => (r.cur?.[l.key] === null ? '' : Number(r.cur?.[l.key]) || 0), text: (r) => (r.cur?.[l.key] == null ? '' : formatAmount(r.cur[l.key] || 0)) });
const hourColumns = () => HOUR_COLUMNS.map((c) => ({ key: c.key, label: c.label, type: 'number', total: true, off: true, value: (r) => hoursOf(r[c.key]), text: (r) => (r[c.key] ? formatHM(r[c.key]) : '') }));
const workedColumns = () => INSIGHT_COLUMNS.map((c) => ({ key: c.key, label: c.label, type: c.type, off: true, value: (r) => insight(r)[c.key] ?? '', text: (r) => insightText(c, insight(r)[c.key]) }));

function peopleColumns(report) {
  const lead = COLUMN_LINES.filter((l) => LEAD.has(l.key)).map(moneyColumn);
  const rest = COLUMN_LINES.filter((l) => !LEAD.has(l.key)).map(moneyColumn);
  return [
    personColumn,
    worksAsColumn,
    // The pay setup and tenure from People (12/01/2026). Pay Type and the rate keep their keys (saved views name them).
    { key: 'startDate', label: 'Hired', type: 'date', value: (r) => r.pay?.startDate || '', text: (r) => (r.pay?.startDate ? formatDate(r.pay.startDate) : ''),
      exportAs: [{ label: 'Hire Date', width: 100, get: (r) => (r.pay?.startDate ? formatDate(r.pay.startDate) : '') }, { label: 'Tenure', width: 130, get: (r) => tenureText(r.pay?.tenureMonths) },
        { label: 'Tenure (Months)', num: true, width: 90, get: (r) => r.pay?.tenureMonths ?? '' }, { label: 'Left', width: 100, get: (r) => leftWords(r).replace(/^Left /, '') }] },
    { key: 'rate', label: 'Pay Today', type: 'amount', value: (r) => Number(payOf(r).rate) || '', text: (r) => (payOf(r).rate ? formatAmount(payOf(r).rate) : ''),
      exportAs: [{ label: 'Current Rate', num: true, width: 100, get: (r) => Number(payOf(r).rate) || '' }, { label: 'Rate Is', width: 80, get: (r) => payUnit(payOf(r).payType) },
        { label: 'Currency', width: 70, get: (r) => (payOf(r).rate ? payOf(r).currency || 'USD' : '') }, { label: 'Rate Effective', width: 100, get: (r) => (r.pay?.rateEffective ? formatDate(r.pay.rateEffective) : '') }] },
    ...lead,
    vsPriorColumn(report),
    { key: 'company', label: 'Company', off: true, text: (r) => r.companyName || '' },
    { key: 'department', label: 'Department', off: true, text: (r) => r.department || '' },
    { key: 'title', label: 'Title', off: true, text: (r) => r.title || '' },
    { key: 'tenure', label: 'Tenure', type: 'number', off: true, value: (r) => r.pay?.tenureMonths ?? '', text: (r) => tenureText(r.pay?.tenureMonths), exportAs: [] },
    { key: 'employmentType', label: 'Employment Type', off: true, text: (r) => employmentLabel(r.pay?.employmentType) },
    { key: 'payType', label: 'Pay Type', off: true, text: (r) => payTypeLabel(payOf(r).payType) },
    { key: 'annualBase', label: 'Annualized Base', type: 'amount', off: true, value: (r) => Number(r.pay?.annualBase) || '', text: (r) => (r.pay?.annualBase ? formatAmount(r.pay.annualBase) : '') },
    { key: 'lastChange', label: 'Last Pay Change', type: 'date', off: true, value: (r) => r.pay?.lastChange?.effectiveDate || '', text: (r) => (r.pay?.lastChange?.effectiveDate ? formatDate(r.pay.lastChange.effectiveDate) : ''),
      exportAs: [{ label: 'Last Pay Change', width: 100, get: (r) => (r.pay?.lastChange?.effectiveDate ? formatDate(r.pay.lastChange.effectiveDate) : '') },
        { label: 'Last Change Amount', num: true, width: 100, get: (r) => r.pay?.lastChange?.change ?? '' }, { label: 'Last Change %', num: true, width: 90, get: (r) => r.pay?.lastChange?.pct ?? '' }] },
    { key: 'monthsSinceChange', label: 'Months Since Pay Change', type: 'number', off: true, value: (r) => r.pay?.monthsSinceChange ?? '', text: (r) => (r.pay?.monthsSinceChange == null ? '' : String(r.pay.monthsSinceChange)) },
    ...hourColumns(), ...rest, ...workedColumns(),
  ];
}

function groupColumns(view, report) {
  const lead = COLUMN_LINES.filter((l) => LEAD.has(l.key)).map(moneyColumn);
  const rest = COLUMN_LINES.filter((l) => !LEAD.has(l.key)).map(moneyColumn);
  return [
    { key: 'label', label: view === 'company' ? 'Company' : 'Department', fixed: true, text: (r) => r.label || '' },
    { key: 'people', label: 'People', type: 'number', total: true, value: (r) => Number(r.people) || 0, text: (r) => String(r.people ?? '') },
    ...lead, vsPriorColumn(report), ...hourColumns(), ...rest, ...workedColumns(),
  ];
}

// Pay Changes (12/01/2026): one row per change that took effect in the months asked.
const CHANGE_COLUMNS = [
  personColumn,
  { key: 'company', label: 'Company', text: (r) => r.companyName || '' },
  { key: 'department', label: 'Department', text: (r) => r.department || '' },
  { key: 'title', label: 'Title', off: true, text: (r) => r.title || '' },
  { key: 'effectiveDate', label: 'Effective Date', type: 'date', value: (r) => r.effectiveDate, text: (r) => formatDate(r.effectiveDate) },
  { key: 'kind', label: 'What Changed', text: (r) => r.kind },
  { key: 'payType', label: 'Pay Type', text: (r) => payTypeLabel(r.payType) },
  { key: 'previous', label: 'From', type: 'amount', value: (r) => r.previous ?? '', text: (r) => (r.previous == null ? '' : formatAmount(r.previous)) },
  { key: 'rate', label: 'To', type: 'amount', value: (r) => r.rate, text: (r) => formatAmount(r.rate) },
  { key: 'change', label: 'Change', type: 'amount', value: (r) => r.change ?? '', text: (r) => (r.change == null ? '' : formatAmount(r.change)) },
  { key: 'pct', label: 'Change %', type: 'number', value: (r) => r.pct ?? '', text: (r) => pctText(r.pct) },
  { key: 'currency', label: 'Currency', off: true, text: (r) => r.currency || 'USD' },
  { key: 'changedBy', label: 'Entered By', text: (r) => r.changedBy || '' },
  { key: 'changedAt', label: 'Entered On', type: 'date', off: true, value: (r) => String(r.changedAt || '').slice(0, 10), text: (r) => (r.changedAt ? formatDate(r.changedAt) : '') },
];

/**
 * Bonuses (Neil, 12/17/2026): the round on one sheet. The rows are
 * bonusRound()'s - each person with what is typed for them (`add`), what it
 * comes to (`round`) and last year's bonuses (`bonusLastYear`, null until
 * that year is read). Amounts in a person's own currency are never added to
 * dollars, so only dollar rows count toward the export's totals.
 */
function bonusColumns(report, lastYear) {
  const short = periodShort(report) || 'This Period';
  const usd = (r) => !r.pay?.currency || r.pay.currency === 'USD';
  return [
    personColumn,
    worksAsColumn,
    { key: 'company', label: 'Company', off: true, text: (r) => r.companyName || '' },
    { key: 'department', label: 'Department', off: true, text: (r) => r.department || '' },
    { key: 'annualBase', label: 'Annualized Base', type: 'amount', value: (r) => Number(r.pay?.annualBase) || '', text: (r) => (r.pay?.annualBase ? formatAmount(r.pay.annualBase) : ''),
      exportAs: [{ label: 'Annualized Base', num: true, width: 110, get: (r) => Number(r.pay?.annualBase) || '' }, { label: 'Currency', width: 70, get: (r) => (r.pay?.annualBase ? r.pay.currency || 'USD' : '') }] },
    { key: 'paid', label: `Paid, ${short}`, type: 'amount', total: true, value: (r) => Number(r.cur?.paid) || 0, text: (r) => formatAmount(r.cur?.paid || 0) },
    { key: 'bonusLast', label: `Bonuses, ${lastYear || 'Last Year'}`, type: 'amount', total: true, value: (r) => (r.bonusLastYear == null ? '' : r.bonusLastYear), text: (r) => (r.bonusLastYear == null ? '' : formatAmount(r.bonusLastYear)) },
    { key: 'bonus', label: `Bonuses, ${short}`, type: 'amount', total: true, value: (r) => Number(r.cur?.bonus) || 0, text: (r) => formatAmount(r.cur?.bonus || 0) },
    { key: 'add', label: 'Add', type: 'amount', value: (r) => r.add || '', text: (r) => (r.add ? formatAmount(r.add) : ''),
      exportAs: [{ label: 'Add (Typed, Not Saved)', num: true, width: 110, get: (r) => r.add || '' }] },
    { key: 'wouldBe', label: 'Bonuses Would Be', type: 'amount', value: (r) => (r.add && usd(r) ? r.round.periodBonuses : r.add || ''), text: (r) => (r.add ? formatAmount(usd(r) ? r.round.periodBonuses : r.add) : '') },
    { key: 'cost', label: 'Cost to the Company', type: 'amount', value: (r) => (r.add ? r.round.cost : ''), text: (r) => (r.add ? formatAmount(r.round.cost) : '') },
  ];
}

/** The columns of one view. `report` names the periods; `lastYear` the year the Bonuses view sets beside this one. */
export function compColumns(view, { report = null, lastYear = '' } = {}) {
  if (view === 'changes') return CHANGE_COLUMNS;
  if (view === 'bonuses') return bonusColumns(report, lastYear);
  if (view === 'people') return peopleColumns(report);
  return groupColumns(view, report);
}
