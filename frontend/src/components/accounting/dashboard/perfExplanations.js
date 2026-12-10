import { PL_GROUPS, cashAt, incomeStatement, incomeStatementRange, isRevenue, priorRange, sumLines } from '../../../accounting/dashboard/model/ledger';
import { fmtMDY, mEnd, mShort, mStart, monthLong, monthsBetween, shiftKey } from '../../../accounting/dashboard/model/months';
import { pct, pctTxt } from '../../../accounting/dashboard/model/money';
import { cashAtExplain, cashOnHandExplain, investmentsExplain, titleCase } from './cashExplanations';

// How every figure on the headline cards and Dashboard > Performance is worked
// out (Neil, 12/10/2026: "It's critical we can drill down everything and see
// how these numbers are calculated"). The same explanation shape as the Cash
// tab's (cashExplanations.js), drawn by the same side panel (CashExplain.jsx):
// a posted figure opens its ledger lines, a worked-out figure opens the parts
// it is made of, each part opening the next step down. Pure, so the tests hold
// each explanation to the figure it explains.
//
// Spans are month keys ({ from: '2026-01', to: '2026-10' }). Income statement
// amounts carry the ledger's own P&L sign (income positive, costs negative)
// unless a builder is asked for the other side (`sign: -1`, a cost as a
// positive figure, as the Operating Expenses tile shows it).

const GROUP_TITLES = { Revenue: 'Revenue', 'Cost of Revenue': 'Cost of Revenue', 'Operating Expenses': 'Operating Expenses', Other: 'Interest and Depreciation' };
const explain = (build) => ({ kind: 'explain', build });
const sumOf = (rows) => rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
const acctLabel = (l) => `${l.gl ? `${l.gl} ` : ''}${l.name || ''}`.trim();
const fmt = (ctx, v) => (ctx.m ? ctx.m(v) : String(Math.round(v)));
export const BUDGET_GO = { kind: 'go', sub: 'budget', label: 'Trackers > Budgets' };
export const BUDGET_NOTE = 'A budget is not posted: each amount is kept under Trackers > Budgets.';

/** The span a year earlier, or `n` months earlier. */
export const shiftSpan = (span, n) => ({ from: shiftKey(span.from, n), to: shiftKey(span.to, n) });
/** "October 2026" for one month, "Jan 2026 - Oct 2026" for several. */
export const spanWords = (span) => (span.from === span.to ? monthLong(span.to) : `${mShort(span.from)} - ${mShort(span.to)}`);
/** { from, to } ISO dates, what the Income Statement on Reports takes. */
export const isoSpan = (span) => ({ from: mStart(span.from), to: mEnd(span.to) });

/** One account's ledger lines over a span; `figure` is debit less credit, the opposite of a P&L amount. */
export const accountLines = (ctx, l, span, amount) => ({
  kind: 'lines', title: `${acctLabel(l)} - ${spanWords(span)}`, gls: [l.gl], from: mStart(span.from), to: mEnd(span.to),
  entities: ctx.scopeEntities || [], figure: -amount,
});

/** A row that opens the Income Statement on Reports for a span (`statement` is useStatementOpen's opener). */
const statementRow = (statement, span, amount, label = 'Income Statement for these months') => ({
  key: 'statement', label, sub: 'Every account, each opening its ledger lines', amount,
  open: { kind: 'run', run: () => statement(isoSpan(span)), label: 'the Income Statement on Reports' },
});

/**
 * The income statement lines in a span that make one figure, by P&L group.
 * `test` picks the lines, `field` which amount ('actual', 'budget', 'prior', 'py'),
 * `sign` turns costs positive (-1). A posted amount opens its ledger lines for
 * `span`; a budget amount opens Trackers > Budgets.
 */
export function plTotalExplain(ctx, { key, title, caption, lead, lines, test = () => true, field = 'actual', sign = 1, span, statement = null, resultLabel, notes = [] }) {
  const picked = (lines || []).filter(test);
  const budget = field === 'budget';
  const sections = PL_GROUPS.map((g) => {
    const rows = picked.filter((l) => l.group === g && Math.abs(l[field] ?? 0) >= 0.005)
      .sort((x, y) => String(x.gl).localeCompare(String(y.gl), 'en-US', { numeric: true }))
      .map((l) => ({ key: l.id, label: acctLabel(l), amount: sign * l[field], open: budget ? BUDGET_GO : accountLines(ctx, l, span, l[field]) }));
    return rows.length ? { key: g, title: GROUP_TITLES[g], rows, total: { label: `Total ${GROUP_TITLES[g].toLowerCase()}`, amount: sumOf(rows) } } : null;
  }).filter(Boolean);
  const amount = sign * sumLines(picked, () => true, field);
  const reports = statement && !budget && sections.length ? [{ key: 'reports', title: 'On Reports', rows: [statementRow(statement, span, amount)] }] : [];
  return {
    key: `pl:${key}:${field}:${span.from}:${span.to}`, title, caption: caption ?? spanWords(span), lead,
    sections: [...sections, ...reports],
    result: { label: resultLabel || title, amount },
    notes: [...(budget ? [BUDGET_NOTE] : []), ...(sections.length ? [] : [budget ? 'No budget for these accounts in these months.' : 'Nothing posted to these accounts in these months.']), ...notes],
  };
}

/**
 * A figure against another (budget, last month, last year): the two figures, the
 * difference and the percent the screen shows. `a` / `b`: { label, amount, open }.
 * `words`: how the percent is written (pct = signed, the screen's "+4.2%").
 */
export function compareExplain(ctx, { key, title, caption, lead, a, b, resultLabel = 'Change', words = pct, notes = [] }) {
  const diff = a.amount - b.amount;
  const ratio = b.amount ? diff / Math.abs(b.amount) : null;
  return {
    key: `cmp:${key}`, title, caption, lead,
    sections: [{ rows: [{ key: 'a', ...a }, { key: 'b', ...b, label: `Less ${b.label}`, amount: -b.amount }], total: { label: 'Difference', amount: diff } }],
    result: { label: resultLabel, text: ratio == null ? '-' : words(ratio) },
    notes: [ratio == null ? 'There is nothing to compare against, so there is no percent.' : `${fmt(ctx, diff)} ÷ ${fmt(ctx, Math.abs(b.amount))} = ${words(ratio)}.`, ...notes],
  };
}

// ------------------------------------------------------------ the P&L figures

const isRev = (l) => l.group === 'Revenue';
const isCor = (l) => l.group === 'Cost of Revenue';
const isOpx = (l) => l.group === 'Operating Expenses';
const isOperating = (l) => l.group !== 'Other';

/** The income statement before `span`, as long as it (the month before, or the run of months before a range); null when not loaded. */
export function priorLinesOf(L, span) {
  const p = span.from === span.to ? { from: shiftKey(span.from, 1), to: shiftKey(span.to, 1) } : priorRange(span.from, span.to);
  if (!L.months.includes(p.from) || !L.months.includes(p.to)) return null;
  return { span: p, lines: incomeStatementRange(L, p.from, p.to) };
}

/** The same months a year earlier; null when not loaded. */
export function lastYearLinesOf(L, span) {
  const p = shiftSpan(span, 12);
  if (!L.months.includes(p.from)) return null;
  return { span: p, lines: incomeStatementRange(L, p.from, p.to) };
}

/** Net income: every income statement line in the span, by group. */
export const netIncomeExplain = (ctx, { lines, span, statement, title = 'Net Income', field = 'actual', caption }) => plTotalExplain(ctx, {
  key: 'net', title, caption, lines, span, statement, field, resultLabel: field === 'budget' ? 'Net income budget' : 'Net income',
  lead: field === 'budget' ? 'Every account\'s budget for these months, income less costs.' : 'Every income and expense account posted in these months, income less costs. Each amount opens its ledger lines.',
});

/** Operating margin: operating income (revenue, cost of revenue and operating expenses) over revenue. */
export function marginExplain(ctx, { lines, span, statement = null, title = 'Operating Margin' }) {
  const rev = sumLines(lines, isRev);
  const op = sumLines(lines, isOperating);
  const part = (k, label, test, sign = 1) => ({
    key: k, label, amount: sign * sumLines(lines, test),
    open: explain(() => plTotalExplain(ctx, { key: k, title: titleCase(label), lines, test, span, statement, sign })),
  });
  return {
    key: `margin:${span.from}:${span.to}`, title, caption: spanWords(span),
    lead: 'Operating income as a share of revenue. Operating income is revenue less cost of revenue and operating expenses - before interest and depreciation.',
    sections: [
      { key: 'op', title: 'Operating Income', rows: [part('rev', 'Revenue', isRev), part('cor', 'Cost of revenue', isCor), part('opx', 'Operating expenses', isOpx)], total: { label: 'Operating income', amount: op } },
      { key: 'by', title: 'Divided By', rows: [part('by-rev', 'Revenue', isRev)] },
    ],
    result: { label: 'Operating margin', text: rev ? pctTxt(op / rev) : '-' },
    notes: [rev ? `${fmt(ctx, op)} ÷ ${fmt(ctx, rev)} = ${pctTxt(op / rev)}.` : 'No revenue in these months, so there is no margin.'],
  };
}

/** The margin card's change: this period's margin less the prior period's, in points. */
export function marginDeltaExplain(ctx, { lines, span, prior, statement = null }) {
  const side = (ls, sp, title) => {
    const rev = sumLines(ls, isRev);
    const op = sumLines(ls, isOperating);
    const section = {
      key: title, title: `${title} - ${spanWords(sp)}`,
      rows: [
        { key: 'op', label: 'Operating income', amount: op, open: explain(() => marginExplain(ctx, { lines: ls, span: sp, statement })) },
        { key: 'rev', label: 'Revenue', amount: rev, open: explain(() => plTotalExplain(ctx, { key: 'rev', title: 'Revenue', lines: ls, test: isRev, span: sp, statement })) },
      ],
      total: { label: 'Operating margin', text: rev ? pctTxt(op / rev) : '-' },
    };
    return { section, margin: rev ? op / rev : null };
  };
  const now = side(lines, span, 'This Period');
  const before = prior ? side(prior.lines, prior.span, 'Prior Period') : null;
  const pts = before && now.margin != null && before.margin != null ? (now.margin - before.margin) * 100 : null;
  return {
    key: `margin-delta:${span.from}:${span.to}`, title: 'Operating Margin Change', caption: spanWords(span),
    lead: 'This period\'s operating margin less the same margin over the run of months just before it, in percentage points.',
    sections: [now.section, ...(before ? [before.section] : [])],
    result: { label: 'Change', text: pts == null ? '-' : `${pts >= 0 ? '+' : '-'}${Math.abs(pts).toFixed(1)} pts` },
    notes: [pts == null ? 'The prior period is not loaded or has no revenue, so there is nothing to compare against.' : ''].filter(Boolean),
  };
}

/** A P&L figure (net income, a tile) against the same figure for another span or the budget. */
export function plCompareExplain(ctx, { key, title, lines, span, test = () => true, sign = 1, statement, other, otherLabel, budget = false, words = pct }) {
  const name = (t) => titleCase(t);
  const a = { label: `${spanWords(span)}, posted`, amount: sign * sumLines(lines.filter(test)), open: explain(() => plTotalExplain(ctx, { key, title: name(title), lines, test, sign, span, statement })) };
  const b = budget
    ? { label: 'budget', amount: sign * sumLines(lines.filter(test), () => true, 'budget'), open: explain(() => plTotalExplain(ctx, { key, title: `${name(title)} Budget`, lines, test, sign, span, field: 'budget' })) }
    : other
      ? { label: otherLabel || spanWords(other.span), amount: sign * sumLines(other.lines.filter(test)), open: explain(() => plTotalExplain(ctx, { key, title: name(title), lines: other.lines, test, sign, span: other.span, statement })) }
      : { label: otherLabel || 'prior', amount: 0 };
  return compareExplain(ctx, {
    key: `${key}:${budget ? 'budget' : 'other'}:${span.from}:${span.to}`,
    title: `${name(title)} vs ${budget ? 'Budget' : titleCase(otherLabel || 'Prior')}`, caption: spanWords(span), a, b, words,
    lead: budget ? 'What was posted against the budget for the same months.' : `What was posted against the same figure for ${b.label}.`,
  });
}

/** The Performance tiles: which lines make each, and which way round it is shown. */
export const TILE_LINES = {
  Revenue: { test: isRev, sign: 1 },
  'Operating expenses': { test: isOpx, sign: -1 },
  NOI: { test: (l) => isRev(l) || isCor(l) || isOpx(l), sign: 1 },
  'Net income': { test: () => true, sign: 1 },
};

export function tileExplain(ctx, { tile, lines, span, statement }) {
  const t = TILE_LINES[tile];
  return plTotalExplain(ctx, {
    key: `tile:${tile}`, title: titleCase(tile), lines, test: t.test, sign: t.sign, span, statement,
    lead: tile === 'NOI' ? 'Revenue less cost of revenue and operating expenses - before interest and depreciation.'
      : tile === 'Operating expenses' ? 'Every operating expense account posted in these months, shown as a cost.'
        : tile === 'Revenue' ? 'Every revenue and other income account posted in these months.'
          : 'Every income and expense account posted in these months, income less costs.',
  });
}

// ------------------------------------------------------------- one account

/** One account's budget, month by month across the span. */
export function accountBudgetExplain(ctx, l, span) {
  const rows = monthsBetween(span.from, span.to).map((k) => ({ key: k, label: monthLong(k), amount: ctx.L?.budget?.get(l.id)?.get(k) ?? 0, open: BUDGET_GO }))
    .filter((r) => Math.abs(r.amount) >= 0.005);
  return {
    key: `budget:${l.id}:${span.from}:${span.to}`, title: `${acctLabel(l)} - Budget`, caption: spanWords(span),
    lead: 'The budget posted for this account, month by month. Income is positive and costs negative, as on the income statement.',
    sections: [{ rows, total: { label: 'Budget', amount: l.budget } }],
    notes: [BUDGET_NOTE, ...(rows.length ? [] : ['No budget for this account in these months.'])],
  };
}

/** One account against its budget: actual less budget, and the percent. */
export function accountVarianceExplain(ctx, l, span) {
  const v = l.actual - l.budget;
  return {
    key: `var:${l.id}:${span.from}:${span.to}`, title: `${acctLabel(l)} - Budget vs Actual`, caption: spanWords(span),
    lead: 'What was posted less the budget. Income is positive and costs negative, so a positive variance is favorable either way.',
    sections: [{ rows: [
      { key: 'a', label: 'Actual', amount: l.actual, open: accountLines(ctx, l, span, l.actual) },
      { key: 'b', label: 'Less budget', amount: -l.budget, open: explain(() => accountBudgetExplain(ctx, l, span)) },
    ], total: { label: 'Variance', amount: v } }],
    result: { label: 'Variance %', text: l.budget ? pctTxt(v / Math.abs(l.budget)) : '-' },
    notes: [l.budget ? `${fmt(ctx, v)} ÷ ${fmt(ctx, Math.abs(l.budget))} = ${pctTxt(v / Math.abs(l.budget))}.` : 'No budget for this account, so there is no variance.'],
  };
}

/** One account against the same months last year (`py` = last year's amount). */
export function accountYoyExplain(ctx, l, span, py) {
  const pySpan = shiftSpan(span, 12);
  return compareExplain(ctx, {
    key: `yoy:${l.id}:${span.from}:${span.to}`, title: `${acctLabel(l)} - vs Last Year`, caption: spanWords(span),
    lead: 'What was posted less what was posted in the same months a year earlier.',
    a: { label: spanWords(span), amount: l.actual, open: accountLines(ctx, l, span, l.actual) },
    b: { label: spanWords(pySpan), amount: py ?? 0, open: py ? accountLines(ctx, l, pySpan, py) : null },
  });
}

/** A "What Moved" line: the account against budget and, when loaded, last year. */
export function whatMovedExplain(ctx, v, span) {
  const pySpan = shiftSpan(span, 12);
  const sections = [{ key: 'budget', title: 'Against Budget', rows: [
    { key: 'a', label: 'Actual', amount: v.actual, open: accountLines(ctx, v, span, v.actual) },
    { key: 'b', label: 'Less budget', amount: -v.budget, open: explain(() => accountBudgetExplain(ctx, v, span)) },
  ], total: { label: 'Variance', amount: v.actual - v.budget } }];
  if (v.py != null) {
    sections.push({ key: 'py', title: 'Against Last Year', rows: [
      { key: 'a', label: spanWords(span), amount: v.actual, open: accountLines(ctx, v, span, v.actual) },
      { key: 'b', label: `Less ${spanWords(pySpan)}`, amount: -v.py, open: v.py ? accountLines(ctx, v, pySpan, v.py) : null },
    ], total: { label: 'Change', amount: v.actual - v.py } });
  }
  return {
    key: `moved:${v.id}:${span.from}:${span.to}`, title: acctLabel(v), caption: spanWords(span),
    lead: 'Why this line is listed: it is at least $5K or 5% away from its budget. Each posted amount opens its ledger lines.',
    sections,
    result: { label: 'Variance to budget', amount: v.actual - v.budget },
    notes: [v.budget ? `${pct(v.p)} of the budget.` : ''].filter(Boolean),
  };
}

// --------------------------------------------------------------- one month

/** A month of the 12-month and six-month charts: revenue, expenses and net income, with the budget. */
export function monthExplain(ctx, k, statement = null) {
  const lines = incomeStatement(ctx.L, k);
  const span = { from: k, to: k };
  const side = (rev) => lines.filter((l) => isRevenue(l.account) === rev && Math.abs(l.actual) >= 0.005)
    .map((l) => ({ key: l.id, label: acctLabel(l), amount: rev ? l.actual : -l.actual, open: accountLines(ctx, l, span, l.actual) }));
  const revenue = side(true);
  const expense = side(false);
  const budRev = sumLines(lines, (l) => isRevenue(l.account), 'budget');
  const budExp = -sumLines(lines, (l) => !isRevenue(l.account), 'budget');
  const budget = Math.abs(budRev) >= 0.005 || Math.abs(budExp) >= 0.005 ? [{ key: 'budget', title: 'Budget', rows: [
    { key: 'rev', label: 'Revenue budget', amount: budRev, open: explain(() => plTotalExplain(ctx, { key: 'rev', title: 'Revenue Budget', lines, test: (l) => isRevenue(l.account), field: 'budget', span })) },
    { key: 'exp', label: 'Less expense budget', amount: -budExp, open: explain(() => plTotalExplain(ctx, { key: 'exp', title: 'Expense Budget', lines, test: (l) => !isRevenue(l.account), field: 'budget', sign: -1, span })) },
  ], total: { label: 'Net income budget', amount: budRev - budExp } }] : [];
  const net = sumOf(revenue) - sumOf(expense);
  return {
    key: `month:${k}`, title: monthLong(k), caption: 'Revenue, expenses and net income',
    lead: 'Every income and expense account posted this month. Each amount opens its ledger lines.',
    sections: [
      { key: 'rev', title: 'Revenue', rows: revenue, total: { label: 'Revenue', amount: sumOf(revenue) } },
      { key: 'exp', title: 'Expenses', rows: expense, total: { label: 'Expenses', amount: sumOf(expense) } },
      ...budget,
      ...(statement ? [{ key: 'reports', title: 'On Reports', rows: [statementRow(statement, span, net, 'Income Statement for this month')] }] : []),
    ],
    result: { label: 'Net income', amount: net },
    notes: [],
  };
}

// ------------------------------------------------------------ headline cards

/** Cash on Hand against last month: today's bank balances less last month end's ledger cash. */
export function cashDeltaExplain(ctx, { prev, ledgerNc = null, ncCodes = [] }) {
  const { L, period, cashSplit } = ctx;
  const pk = shiftKey(period, 1);
  const prevExplain = () => {
    if (cashSplit.ncOnly || !ledgerNc) return { ...cashAtExplain(ctx, pk), title: `${cashSplit.ncOnly ? 'Non-Controllable' : 'Controllable'} Cash at ${fmtMDY(mEnd(pk))}` };
    const all = cashAt(L, pk);
    const nc = cashAt(ledgerNc, pk);
    return {
      key: `ctl-cash:${pk}`, title: `Controllable Cash at ${fmtMDY(mEnd(pk))}`,
      lead: 'Every cash account in the ledger at that month end, less the partner entities\' own cash.',
      sections: [{ rows: [
        { key: 'all', label: 'Cash in every entity', amount: all, open: explain(() => cashAtExplain(ctx, pk)) },
        { key: 'nc', label: 'Less partner entities\' cash', amount: -nc, open: explain(() => cashAtExplain({ ...ctx, L: ledgerNc, scopeEntities: ncCodes }, pk)) },
      ] }],
      result: { label: 'Controllable cash', amount: all - nc }, notes: [],
    };
  };
  return compareExplain(ctx, {
    key: `cash-delta:${period}`, title: 'Cash on Hand vs Last Month', caption: `${fmtMDY(mEnd(pk))} to ${fmtMDY(mEnd(period))}`,
    lead: 'Cash on hand at this month end against the cash at the month end before.',
    a: { label: `Cash on hand at ${fmtMDY(mEnd(period))}`, amount: cashSplit.onHand, open: explain(() => cashOnHandExplain(ctx)) },
    b: { label: `cash at ${fmtMDY(mEnd(pk))}`, amount: prev, open: explain(prevExplain) },
    notes: ['This month end is read from the bank accounts; the month before from the ledger\'s cash accounts.'],
  });
}

/** Investment Portfolio against a month ago: each holding's change in market value. */
export function investDeltaExplain(ctx) {
  const holdings = ctx.holdings || [];
  const prior = holdings.reduce((t, h) => t + (h.prior_value || 0), 0);
  const rows = holdings.map((h, i) => ({
    key: `${h.account_label}|${h.symbol}|${i}`, label: [h.account_label, h.symbol].filter(Boolean).join(' - ') || 'Holding',
    sub: `${fmt(ctx, h.market_value)} now, ${fmt(ctx, h.prior_value || 0)} a month ago`,
    amount: h.market_value - (h.prior_value || 0), open: { kind: 'go', sub: 'investments', label: 'Financing > Investments' },
  })).sort((x, y) => Math.abs(y.amount) - Math.abs(x.amount));
  const change = sumOf(rows);
  return {
    key: 'invest-delta', title: 'Investments - Change This Month',
    lead: 'Each holding\'s market value now less its value a month ago, as kept under Financing > Investments.',
    sections: [
      { key: 'rows', rows, total: { label: 'Change in market value', amount: change } },
      { key: 'base', title: 'Against', rows: [{ key: 'mv', label: 'Market value now', amount: ctx.mv, open: explain(() => investmentsExplain(ctx)) }, { key: 'prior', label: 'Market value a month ago', amount: prior, open: { kind: 'go', sub: 'investments', label: 'Financing > Investments' } }] },
    ],
    result: { label: 'Change', text: prior ? pct(change / prior) : '-' },
    notes: [prior ? `${fmt(ctx, change)} ÷ ${fmt(ctx, prior)} = ${pct(change / prior)}.` : 'No value a month ago, so there is no percent.'],
  };
}

const BEHIND = (r) => r.status === 'Behind' || r.status === 'Difference';

/** "3/5 completed": every account on the reconciliation list, by where it stands. */
export function reconCountExplain(ctx, rows, { openList = null, openAll = null } = {}) {
  const { period } = ctx;
  const thru = (r) => (r.thru ? `reconciled through ${fmtMDY(String(r.thru).slice(0, 10))}` : 'never reconciled');
  const row = (r) => ({
    key: r.key, label: r.name || r.key,
    sub: [r.type, r.ref, r.status === 'Difference' ? `difference of ${fmt(ctx, r.diff)}` : '', thru(r)].filter(Boolean).join(' - '),
    amount: r.book,
    open: r.gl ? { kind: 'lines', title: `${r.gl} ${r.name}`, gls: [r.gl], from: '', to: mEnd(period), entities: r.entityCode ? [r.entityCode] : (ctx.scopeEntities || []), figure: r.book }
      : BEHIND(r) && openList ? { kind: 'run', run: openList, label: 'Close > Reconciliations' }
        : r.type === 'Investment' ? { kind: 'go', sub: 'investments', label: 'Financing > Investments' }
          : { kind: 'go', sub: 'loans', label: 'Financing > Loans' },
  });
  const done = rows.filter((r) => r.status === 'Reconciled');
  const behind = rows.filter(BEHIND);
  const going = rows.filter((r) => r.status !== 'Reconciled' && !BEHIND(r));
  const sec = (key, title, list) => ({ key, title: `${title} - ${list.length}`, rows: list.map(row) });
  return {
    key: `recon:${period}`, title: 'Reconciliations', caption: `Through ${fmtMDY(mEnd(period))}`,
    lead: 'Every bank, credit card, mortgage, credit line and investment account in this scope. An account is completed once it is reconciled through this month end; in progress is reconciled through the month before; behind is older, never reconciled, or off from its statement.',
    sections: [sec('done', 'Completed', done), sec('behind', 'Behind', behind), sec('going', 'In Progress', going),
      ...(openAll ? [{ key: 'list', title: 'The Whole List', rows: [{ key: 'all', label: 'Every account in Close > Reconciliations', text: `${rows.length} accounts`, open: { kind: 'run', run: openAll, label: 'Close > Reconciliations' } }] }] : [])],
    result: { label: 'Completed', text: `${done.length} of ${rows.length}` },
    notes: ['Each amount is the account\'s book balance at the month end; it opens the ledger lines behind it.'],
  };
}

/** Total NOI across the entities with revenue this month (the accounting app's NOI read). */
export function noiTotalExplain(ctx, { rows, month, statementFor }) {
  const list = rows.map((r) => ({
    key: r.code || r.name, label: r.name, sub: `${fmt(ctx, r.revenue)} revenue less ${fmt(ctx, r.expense)} expenses`,
    amount: r.noi, open: r.code && statementFor ? { kind: 'run', run: () => statementFor(r.code), label: `the Income Statement for ${r.name}` } : null,
  }));
  return {
    key: `noi:${month}`, title: 'Total NOI', caption: monthLong(month),
    lead: 'Each entity\'s revenue less its operating expenses this month, posted against its Intacct location. Each figure opens that entity\'s Income Statement for the month.',
    sections: [{ rows: list, total: { label: 'Total NOI', amount: sumOf(list) } }],
    notes: list.some((r) => !r.open) ? ['Income with no location is corporate and has no statement of its own.'] : [],
  };
}

/** One entity's NOI margin: NOI over revenue. */
export function noiMarginExplain(ctx, { row, month, statementFor }) {
  const open = row.code && statementFor ? { kind: 'run', run: () => statementFor(row.code), label: `the Income Statement for ${row.name}` } : null;
  return {
    key: `noi-margin:${row.code}:${month}`, title: `${row.name} - NOI Margin`, caption: monthLong(month),
    lead: 'NOI as a share of revenue: revenue less operating expenses, over revenue.',
    sections: [{ rows: [
      { key: 'rev', label: 'Revenue', amount: row.revenue, open },
      { key: 'exp', label: 'Less operating expenses', amount: -row.expense, open },
    ], total: { label: 'NOI', amount: row.revenue - row.expense } }],
    result: { label: 'NOI margin', text: row.revenue ? pctTxt(row.noi / row.revenue, 0) : '-' },
    notes: [row.revenue ? `${fmt(ctx, row.noi)} ÷ ${fmt(ctx, row.revenue)} = ${pctTxt(row.noi / row.revenue)}.` : 'No revenue, so there is no margin.'],
  };
}
