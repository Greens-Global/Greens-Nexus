// How the Compensation report's worked-out figures are made (Neil, 12/10/2026:
// "It's critical we can drill down everything and see how these numbers are
// calculated"). Explanations for ExplainPanel.jsx, built from insight() /
// hourParts() / annualBaseTotals() in compensationModel.js - nothing is worked
// out a second way:
//   Cost Per Hour Worked      Total Employer Expenses / hours worked (Time Clock)
//   Burden %                  employer cost above gross pay / Total Payroll Expenses
//   Overtime %                Overtime Payroll / Total Payroll Expenses
//   Change From Prior Year %  Total Employer Expenses against the same months a year before
//   Annualized base pay today the pay setup in People: hourly rate x the year's
//                             hours or monthly salary x 12, one row a person
// A posted input opens the screen's own ledger lines (`go.lines(key, period)`,
// the same panel its amount opens in the table); hours open the person's days
// (`go.hours(key)`, people view only). Pay shows only what the table already
// shows on this screen (Current Rate and Annualized Base), never more.

import { formatHM } from '../../lib/hoursText';
import { formatAmount } from './Amount';
import { hourParts, insight, lineLabel, payMoney, payUnit } from './compensationModel';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pct = (v) => (v == null ? '-' : `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`);
const hoursText = (min) => `${formatHM(min)} hours`;

/** A row that opens the screen's ledger lines for one line of the report. */
const linesRow = (key, label, amount, r, go, period = 'cur', extra = {}) => ({
  key: `${key}-${period}`, label, amount: r2(amount), ...extra,
  open: Number(amount) && go?.lines ? { kind: 'run', label: 'Open the ledger lines', run: () => go.lines(key, period) } : undefined,
});
const hoursRow = (key, label, min, go) => ({
  key, label, text: hoursText(min),
  open: min && go?.hours ? { kind: 'run', label: 'Open the days', run: () => go.hours(key) } : undefined,
});

/** Cost Per Hour Worked. `name` = the person, group or "Total". */
export function costPerHourExplain(r, name, curLabel, go) {
  const v = insight(r);
  const single = r.hourCost == null;
  const hp = single ? hourParts(r) : { cost: r.hourCost, min: r.hourMin };
  const reg = Number(r.regMin) || 0;
  const ot = Number(r.overtimeMin) || 0;
  return {
    title: `Cost Per Hour Worked - ${name}`,
    caption: curLabel,
    lead: "Worked out: Total Employer Expenses divided by Time Clock's regular and overtime hours. Only when Time Clock has hours for every month of the person's in the range.",
    sections: [
      single
        ? { key: 'cost', rows: [linesRow('totalEmployer', lineLabel('totalEmployer'), hp.cost, r, go)] }
        : { key: 'cost', rows: [{ key: 'cost', label: lineLabel('totalEmployer'), sub: 'Of the people whose hours cover their months', amount: r2(hp.cost) }] },
      {
        key: 'hours',
        title: 'Divided by Hours Worked',
        rows: single
          ? [hoursRow('regMin', 'Regular Hours (Time Clock)', reg, go), hoursRow('overtimeMin', 'Overtime Hours (Time Clock)', ot, go)]
          : [{ key: 'h', label: 'Regular and overtime hours', sub: 'Of the same people', text: hoursText(hp.min) }],
        total: { label: 'Hours Worked', text: hoursText(hp.min) },
      },
    ],
    result: { label: 'Cost Per Hour Worked', text: v.costPerHour == null ? '-' : formatAmount(v.costPerHour) },
  };
}

/** Burden %: employer cost above gross pay, over gross pay. */
export function burdenExplain(r, name, curLabel, go) {
  const cur = r.cur || {};
  const gross = Number(cur.totalPayroll) || 0;
  const employer = Number(cur.totalEmployer) || 0;
  return {
    title: `Burden % - ${name}`,
    caption: curLabel,
    lead: 'Worked out: what the employer paid above gross pay - benefits, payroll taxes, other benefits and workers\' comp - divided by Total Payroll Expenses, times 100.',
    sections: [
      {
        key: 'above',
        title: 'Above Gross Pay',
        rows: ['totalBenefits', 'totalTaxes', 'otherBenefits', 'workersComp'].map((k) => linesRow(k, lineLabel(k), cur[k] || 0, r, go)),
        total: { label: `${lineLabel('totalEmployer')} less ${lineLabel('totalPayroll')}`, amount: r2(employer - gross) },
      },
      { key: 'gross', title: 'Divided by Gross Pay', rows: [linesRow('totalPayroll', lineLabel('totalPayroll'), gross, r, go)] },
    ],
    result: { label: 'Burden %', text: pct(insight(r).burdenPct) },
  };
}

/** Overtime %: Overtime Payroll over Total Payroll Expenses. */
export function overtimeExplain(r, name, curLabel, go) {
  const cur = r.cur || {};
  return {
    title: `Overtime % - ${name}`,
    caption: curLabel,
    lead: 'Worked out: Overtime Payroll divided by Total Payroll Expenses, times 100.',
    sections: [
      { key: 'ot', rows: [linesRow('overtime', lineLabel('overtime'), cur.overtime || 0, r, go)] },
      { key: 'gross', title: 'Divided by', rows: [linesRow('totalPayroll', lineLabel('totalPayroll'), cur.totalPayroll || 0, r, go)] },
    ],
    result: { label: 'Overtime %', text: pct(insight(r).overtimePct) },
  };
}

/** Change From Prior Year %: this period's Total Employer Expenses against the same months a year before. */
export function yoyExplain(r, name, curLabel, priorLabel, go) {
  const now = Number(r.cur?.totalEmployer) || 0;
  const before = Number(r.prior?.totalEmployer) || 0;
  return {
    title: `Change From Prior Year % - ${name}`,
    caption: priorLabel ? `${curLabel} compared with ${priorLabel}` : curLabel,
    lead: 'Worked out: this period\'s Total Employer Expenses less the same months a year before, divided by the year before, times 100.',
    sections: [
      {
        key: 'change',
        rows: [
          linesRow('totalEmployer', `This period ${lineLabel('totalEmployer')}`, now, r, go, 'cur', { sub: curLabel }),
          { ...linesRow('totalEmployer', `Less the year before`, before, r, go, 'prior', { sub: priorLabel }), amount: -r2(before) },
        ],
        total: { label: 'Change', amount: r2(now - before) },
      },
      { key: 'before', title: 'Divided by the year before', rows: [{ key: 'b', label: lineLabel('totalEmployer'), sub: priorLabel, amount: r2(before) }] },
    ],
    result: { label: 'Change From Prior Year %', text: pct(insight(r).yoyPct) },
  };
}

/**
 * "Annualized base pay today": one row a person, their rate x the year's hours
 * or x 12, by currency (dollars and rupees are never added). From the pay
 * setup in People as of today - the same rate and Annualized Base the table
 * shows for each person on screen.
 */
export function annualBaseExplain(rows, annualHours = 2080, asOf = '') {
  const by = new Map();
  (rows || []).forEach((r) => {
    const p = r.pay;
    if (!p || !(Number(p.annualBase) > 0)) return;
    const c = p.currency || 'USD';
    if (!by.has(c)) by.set(c, []);
    by.get(c).push({
      key: r.email || r.code || r.name,
      label: r.name,
      sub: `${payMoney(p.rate, c)} ${payUnit(p.payType)} x ${p.payType === 'salary' ? '12 months' : `${Number(annualHours).toLocaleString('en-US')} hours`}`,
      amount: r2(p.annualBase),
    });
  });
  const currencies = [...by.keys()].sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)));
  return {
    title: 'Annualized Base Pay Today',
    caption: asOf ? `The pay setup in People as of ${asOf}` : 'The pay setup in People as of today',
    lead: `From the pay setup in People (People > Pay & Benefits), not the ledger: each person's hourly rate x ${Number(annualHours).toLocaleString('en-US')} hours or monthly salary x 12, in the pay's own currency. A year of today's pay - not what was paid.`,
    sections: currencies.map((c) => ({
      key: c,
      title: currencies.length > 1 ? `Paid in ${c}` : undefined,
      rows: by.get(c).sort((a, b) => a.label.localeCompare(b.label)),
      total: { label: currencies.length > 1 ? `Total in ${c}` : 'Total', amount: r2(by.get(c).reduce((s, x) => s + x.amount, 0)) },
    })),
  };
}
