// How each Monthly Recurring Expenses figure is worked out (Neil, 12/10/2026:
// "It's critical we can drill down everything and see how these numbers are
// calculated"). Explanations for ExplainPanel.jsx: what PAID is posted and
// opens its ledger lines (the line's expense accounts for its vendor in its
// entity - mreLinesQueries); what is EXPECTED is worked out from the line's
// schedule (its amount, frequency, start / end and amount changes) and says
// so; the Balance is expected less paid over the months already judged (the
// API's JUDGED - Paid, Short, Over, Missed, Covered; an Upcoming month is not
// counted). Every explanation adds up to the figure it stands behind.

import { formatDate } from '../../lib/datetime';
import { frequencyLabel } from './recurringShared';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STATUS_WORD = { paid: 'Paid', covered: 'Covered', short: 'Short', over: 'Over', missed: 'Missed', upcoming: 'Upcoming', unknown: 'Not Read' };
export const MRE_JUDGED = ['paid', 'short', 'over', 'missed', 'covered'];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const monthLabel = (m) => (m ? `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}` : '');
const fmt = (n) => { const v = r2(n); const a = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return v < 0 ? `(${a})` : a; };

function monthRange(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return { from: `${monthKey}-01`, to: `${monthKey}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` };
}
const mk = (year, i) => `${year}-${String(i + 1).padStart(2, '0')}`;
/** "2026" for the whole year, else "Mar - Jun 2026". */
export const spanTitle = (year, [from, to]) => (from === 0 && to === 11 ? String(year) : `${MONTHS[from]}${to !== from ? ` - ${MONTHS[to]}` : ''} ${year}`);
const spanDates = (year, [from, to]) => ({ from: `${mk(year, from)}-01`, to: monthRange(mk(year, to)).to });

/** The ledger lines behind what a line paid between two dates (an ExplainPanel `lines` open). */
export function mreLinesOpen(line, from, to, title, figure = null) {
  const accounts = line.expenseAccounts || [];
  return {
    kind: 'lines',
    title: `${line.vendorName} - ${title}`,
    caption: `Posted to ${accounts.join(', ')} for vendor ${line.vendorId} in ${line.entityName || line.entityCode}, ${formatDate(from)} - ${formatDate(to)}`,
    queries: accounts.map((account) => ({ account, party_kind: 'vendor', party: line.vendorId, location: line.entityCode, from, to })),
    report: { ...(accounts.length === 1 ? { account: accounts[0], accountName: '' } : {}), party: { kind: 'vendor', code: line.vendorId, name: line.vendorName }, from, to, entity: line.entityCode },
    figure,
  };
}

const judgedCells = (row, [from, to]) => (row.months || []).slice(from, to + 1).filter((c) => c && MRE_JUDGED.includes(c.status));

/** One line's expected to date, paid to date and balance over the months shown (the API's figures, added up from its months). */
export function rowToDate(row, span) {
  // The whole year is the server's own figures (as the strip and the
  // Recurring Overview read them); a part of it is added up from its months.
  if (span[0] === 0 && span[1] === 11 && row.expectedToDate != null && row.paidToDate != null) {
    return { expected: r2(row.expectedToDate), paid: r2(row.paidToDate), balance: r2(row.balance ?? (row.expectedToDate - row.paidToDate)) };
  }
  const cells = judgedCells(row, span);
  const expected = r2(cells.reduce((s, c) => s + (Number(c.expected) || 0), 0));
  const paid = r2(cells.reduce((s, c) => s + (Number(c.paid) || 0), 0));
  return { expected, paid, balance: r2(expected - paid) };
}

const setupRows = (line) => [
  { key: 'amount', label: 'Expected Amount (set on the line)', text: fmt(line.expectedAmount) },
  { key: 'freq', label: 'Frequency', text: frequencyLabel(line) },
  { key: 'start', label: 'Starts', text: line.startDate ? formatDate(line.startDate) : 'Not set' },
  ...(line.endDate ? [{ key: 'end', label: 'Ends', text: formatDate(line.endDate) }] : []),
  ...(Number(line.variancePct) ? [{ key: 'var', label: 'Paid within this counts as Paid', text: `${Number(line.variancePct)}%` }] : []),
  ...[...(line.amountChanges || [])].sort((a, b) => (a.from || '').localeCompare(b.from || '')).map((c, i) => ({
    key: `chg${i}`, label: `From ${formatDate(c.from)}`, text: c.tenantPays ? 'Tenant Pays' : fmt(c.amount),
  })),
];

/** The Expected column: the line's own amount, and the months of the period it falls due in. */
export function rowExpectedExplain(row, span, year, shownAmount) {
  const line = row.line;
  const rows = (row.months || []).slice(span[0], span[1] + 1).filter((c) => c && Math.abs(Number(c.expected) || 0) > 0.005)
    .map((c) => ({ key: c.month, label: monthLabel(c.month), sub: STATUS_WORD[c.status] || '', amount: r2(c.expected) }));
  const total = r2(rows.reduce((s, r) => s + r.amount, 0));
  return {
    title: `${line.vendorName} - Expected`,
    caption: `${line.entityName || line.entityCode} · ${spanTitle(year, span)}`,
    lead: 'The Expected column is the amount this line expects each time it falls due, as it was set up - not a ledger figure. Each month expects the Expected Amount until the first amount change, then the latest change dated in or before it; a month the tenant pays expects nothing.',
    sections: [
      { key: 'setup', title: 'How the Line Is Set Up', rows: setupRows(line) },
      { key: 'months', title: `Expected in ${spanTitle(year, span)}`, rows, total: { label: 'Expected in the months shown', amount: total } },
    ],
    result: { label: 'Expected Each Time Now', amount: r2(shownAmount) },
  };
}

/** A line's Balance: expected less paid, over the months already judged. */
export function rowBalanceExplain(row, span, year) {
  const line = row.line;
  const cells = judgedCells(row, span);
  const exp = cells.filter((c) => Math.abs(Number(c.expected) || 0) > 0.005)
    .map((c) => ({ key: c.month, label: monthLabel(c.month), sub: STATUS_WORD[c.status] || '', amount: r2(c.expected) }));
  const paid = cells.filter((c) => Math.abs(Number(c.paid) || 0) > 0.005).map((c) => {
    const { from, to } = monthRange(c.month);
    return { key: c.month, label: monthLabel(c.month), sub: STATUS_WORD[c.status] || '', amount: r2(c.paid), open: mreLinesOpen(line, from, to, monthLabel(c.month), r2(c.paid)) };
  });
  const t = rowToDate(row, span);
  return {
    title: `${line.vendorName} - Balance`,
    caption: `${line.entityName || line.entityCode} · ${spanTitle(year, span)}`,
    lead: 'Expected less paid, counting only the months already judged (Paid, Short, Over, Missed, Covered). An upcoming month is not counted yet. Each paid amount opens its ledger lines.',
    sections: [
      { key: 'exp', title: 'Expected to Date', rows: exp, total: { label: 'Expected to Date', amount: t.expected } },
      { key: 'paid', title: 'Paid to Date', rows: paid, total: { label: 'Paid to Date', amount: t.paid } },
    ],
    result: { label: 'Balance (Expected less Paid)', amount: t.balance },
  };
}

/** A line's paid months (an explanation whose months open their lines). */
function rowPaidExplain(row, span, year) {
  const line = row.line;
  const cells = judgedCells(row, span).filter((c) => Math.abs(Number(c.paid) || 0) > 0.005);
  const rows = cells.map((c) => {
    const { from, to } = monthRange(c.month);
    return { key: c.month, label: monthLabel(c.month), sub: STATUS_WORD[c.status] || '', amount: r2(c.paid), open: mreLinesOpen(line, from, to, monthLabel(c.month), r2(c.paid)) };
  });
  return {
    title: `${line.vendorName} - Paid to Date`,
    caption: `${line.entityName || line.entityCode} · ${spanTitle(year, span)}`,
    lead: 'What posted to the line\'s expense accounts for its vendor in the months already judged. Each month opens its ledger lines.',
    sections: [{ key: 'paid', rows, total: { label: 'Paid to Date', amount: rowToDate(row, span).paid } }],
  };
}

const lineLabel = (r) => r.line.vendorName || r.line.vendorId;
const lineSub = (r) => r.line.entityName || r.line.entityCode || '';

/** The strip over the grid: Expected to Date, Paid to Date or Balance, line by line. */
export function summaryExplain(rows, span, year, which, shownOf = (r) => Number(r.line.expectedAmount) || 0) {
  const per = rows.map((r) => ({ r, t: rowToDate(r, span) }));
  const pick = (t) => (which === 'expected' ? t.expected : which === 'paid' ? t.paid : t.balance);
  const parts = per.filter(({ t }) => Math.abs(pick(t)) > 0.005).map(({ r, t }) => ({
    key: r.line.id, label: lineLabel(r), sub: lineSub(r), amount: pick(t),
    open: which === 'expected' ? { kind: 'explain', build: () => rowExpectedExplain(r, span, year, shownOf(r)) }
      : which === 'paid' ? { kind: 'explain', build: () => rowPaidExplain(r, span, year) }
        : { kind: 'explain', build: () => rowBalanceExplain(r, span, year) },
  }));
  const total = r2(per.reduce((s, { t }) => s + pick(t), 0));
  const name = which === 'expected' ? 'Expected to Date' : which === 'paid' ? 'Paid to Date' : 'Balance';
  const lead = which === 'expected'
    ? 'Worked out from each line\'s schedule: what every line expected in the months already judged (an upcoming month is not counted yet). Each line opens its own schedule.'
    : which === 'paid'
      ? 'Posted: what reached each line\'s expense accounts for its vendor in the months already judged. Each line opens its months, and each month its ledger lines.'
      : 'Expected to Date less Paid to Date, line by line. Each line opens its own months.';
  return {
    title: `${name} - ${spanTitle(year, span)}`,
    caption: `${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'line' : 'lines'}`,
    lead,
    sections: [{ key: 'lines', rows: parts, total: { label: name, amount: total } }],
    notes: parts.length < per.length ? [`${(per.length - parts.length).toLocaleString('en-US')} lines with nothing here are left out.`] : [],
  };
}

/** The Total Paid row: one month's paid, line by line, each opening its ledger lines. */
export function monthPaidExplain(rows, i, year) {
  const key = mk(year, i);
  const { from, to } = monthRange(key);
  const parts = rows.filter((r) => Math.abs(Number(r.months?.[i]?.paid) || 0) > 0.005).map((r) => ({
    key: r.line.id, label: lineLabel(r), sub: lineSub(r), amount: r2(r.months[i].paid),
    open: mreLinesOpen(r.line, from, to, monthLabel(key), r2(r.months[i].paid)),
  }));
  return {
    title: `Total Paid - ${monthLabel(key)}`,
    lead: 'Posted: what reached each line\'s expense accounts for its vendor this month, as the month cells show it. Each line opens its ledger lines.',
    sections: [{ key: 'lines', rows: parts, total: { label: 'Total Paid', amount: r2(rows.reduce((s, r) => s + (Number(r.months?.[i]?.paid) || 0), 0)) } }],
  };
}

/** The Total Paid row's Total: every line's paid over the months shown, each opening its lines. */
export function totalPaidExplain(rows, span, year, paidOf) {
  const { from, to } = spanDates(year, span);
  const parts = rows.map((r) => ({ r, p: r2(paidOf(r)) })).filter(({ p }) => Math.abs(p) > 0.005).map(({ r, p }) => ({
    key: r.line.id, label: lineLabel(r), sub: lineSub(r), amount: p, open: mreLinesOpen(r.line, from, to, spanTitle(year, span), p),
  }));
  return {
    title: `Total Paid - ${spanTitle(year, span)}`,
    lead: 'Posted: what every line paid in the months shown (upcoming months included). Each line opens its ledger lines.',
    sections: [{ key: 'lines', rows: parts, total: { label: 'Total Paid', amount: r2(rows.reduce((s, r) => s + paidOf(r), 0)) } }],
  };
}
