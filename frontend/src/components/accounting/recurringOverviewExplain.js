// How each Recurring Overview figure is worked out (Neil, 12/10/2026: "It's
// critical we can drill down everything and see how these numbers are
// calculated"). Explanations for ExplainPanel.jsx, added up from the two
// screens' own answers exactly as recurringOverviewModel.js adds them:
// income by source (the rent roll's months already judged), expenses by line
// (the MRE grid's months already judged), the net as income less expenses.
// What is received or posted opens, month by month, its ledger lines; what
// is expected says it is worked out from the lease terms or the line's
// schedule. Every explanation adds up to the figure it stands behind.

import { baseEntity, mriToDate } from './recurringOverviewModel';
import { summaryExplain } from './mreExplain';
import { leaseLinesOpen } from './leasingExplain';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const monthName = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const judged = (c) => c && c.inForce && !c.outside && !['upcoming', 'unknown'].includes(c.status);
const monthDates = (key) => {
  const [y, m] = key.split('-').map(Number);
  return { from: `${key}-01`, to: `${key}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` };
};
const at = (code) => (code == null ? () => true : (c) => baseEntity(c) === code);
const where = (name) => (name ? ` at ${name}` : '');

/** The screens' rows at one entity (null = every entity). */
export const mriRowsAt = (mri, code) => (mri?.rows || []).filter((r) => at(code)(r.lease?.entityCode));
export const mreRowsAt = (mre, code) => (mre?.rows || []).filter((r) => at(code)(r.line?.entityCode));

function sourceMonths(row, which) {
  const l = row.lease;
  const cells = (row.months || []).filter(judged).filter((c) => Math.abs(Number(which === 'expected' ? c.expected : c.received) || 0) > 0.005);
  const rows = cells.map((c) => {
    const { from, to } = monthDates(c.month);
    return which === 'expected'
      ? { key: c.month, label: monthName(c.month), sub: c.adjustment ? 'From the lease terms, less an adjustment' : 'From the lease terms', amount: r2(c.expected) }
      : { key: c.month, label: monthName(c.month), amount: r2(c.received), open: leaseLinesOpen(row, from, to, monthName(c.month)) };
  });
  const t = mriToDate(row);
  return {
    title: `${l.propertyName} - ${which === 'expected' ? 'Income Expected' : 'Income Received'}`,
    caption: l.tenantName || l.customerId || '',
    lead: which === 'expected' ? 'Worked out from the lease terms over the months already judged (an upcoming month is not counted yet).' : 'Posted: what reached the lease\'s income accounts for its customer in the months already judged. Each month opens its ledger lines.',
    sections: [{ key: 'm', rows, total: { label: which === 'expected' ? 'Expected' : 'Received', amount: which === 'expected' ? t.expected : t.actual } }],
  };
}

/** Income Expected or Income Received at an entity (null = all), source by source. */
export function incomeExplain(mri, code, which, year, name = '') {
  const list = mriRowsAt(mri, code);
  const pick = (r) => (which === 'expected' ? mriToDate(r).expected : mriToDate(r).actual);
  const rows = list.filter((r) => Math.abs(pick(r)) > 0.005).map((r) => ({
    key: r.lease.id, label: r.lease.propertyName, sub: r.lease.tenantName || r.lease.customerId || '', amount: pick(r),
    open: { kind: 'explain', build: () => sourceMonths(r, which) },
  }));
  const word = which === 'expected' ? 'Income Expected' : 'Income Received';
  return {
    title: `${word}${where(name)}`,
    caption: `${year} to date`,
    lead: which === 'expected' ? 'Worked out from each source\'s lease terms, over the months already judged on Monthly Recurring Income. Each source opens its months.'
      : 'Posted: what each source received in the months already judged on Monthly Recurring Income. Each source opens its months, and each month its ledger lines.',
    sections: [
      { key: 'rows', rows, total: { label: word, amount: r2(list.reduce((s, r) => s + pick(r), 0)) } },
      { key: 'go', rows: [{ key: 'go', label: 'The whole rent roll, month by month', text: 'Open', open: { kind: 'run', label: 'Monthly Recurring Income', run: () => go('mri') } }] },
    ],
  };
}

/** Expenses Expected or Expenses Posted at an entity (null = all), line by line (mreExplain's own explanation). */
export function expenseExplain(mre, code, which, year, name = '') {
  const ex = summaryExplain(mreRowsAt(mre, code), [0, 11], year, which === 'expected' ? 'expected' : 'paid');
  const word = which === 'expected' ? 'Expenses Expected' : 'Expenses Posted';
  return {
    ...ex,
    title: `${word}${where(name)}`,
    caption: `${year} to date · ${ex.caption}`,
    sections: [
      { ...ex.sections[0], total: { ...ex.sections[0].total, label: word } },
      { key: 'go', rows: [{ key: 'go', label: 'The whole grid, month by month', text: 'Open', open: { kind: 'run', label: 'Monthly Recurring Expenses', run: () => go('mre') } }] },
    ],
  };
}

/** Net Expected or Net Actual at an entity (null = all): income less expenses. */
export function netExplain(mre, mri, code, which, year, name = '') {
  const inc = incomeExplain(mri, code, which === 'expected' ? 'expected' : 'received', year, name);
  const exp = expenseExplain(mre, code, which === 'expected' ? 'expected' : 'posted', year, name);
  const i = inc.sections[0].total.amount;
  const e = exp.sections[0].total.amount;
  return {
    title: `${which === 'expected' ? 'Net Expected' : 'Net Actual'}${where(name)}`,
    caption: `${year} to date`,
    lead: which === 'expected' ? 'Worked out: the income the leases expect less the expenses the lines expect, over the months already judged.' : 'Worked out from posted figures: income received less expenses posted, over the months already judged.',
    sections: [{
      key: 'net',
      rows: [
        { key: 'inc', label: which === 'expected' ? 'Income Expected' : 'Income Received', amount: i, open: { kind: 'explain', ex: inc } },
        { key: 'exp', label: which === 'expected' ? 'Less Expenses Expected' : 'Less Expenses Posted', amount: -e, open: { kind: 'explain', ex: exp } },
      ],
      total: { label: which === 'expected' ? 'Net Expected' : 'Net Actual', amount: r2(i - e) },
    }],
  };
}

function go(sub) { window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'accounting', sub } })); }
