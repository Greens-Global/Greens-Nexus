import { describe, it, expect } from 'vitest';
import { buildLedger, cashAt, incomeStatement, incomeStatementWindow, monthTotals, sumLines } from '../../../accounting/dashboard/model/ledger';
import { perfTiles, variances, ytdVariance } from '../../../accounting/dashboard/model/perf';
import { monthsBetween } from '../../../accounting/dashboard/model/months';
import { pct } from '../../../accounting/dashboard/model/money';
import {
  TILE_LINES, accountBudgetExplain, accountVarianceExplain, accountYoyExplain, cashDeltaExplain, compareExplain, investDeltaExplain,
  lastYearLinesOf, marginDeltaExplain, marginExplain, monthExplain, netIncomeExplain, noiMarginExplain, noiTotalExplain, plCompareExplain,
  plTotalExplain, priorLinesOf, reconCountExplain, tileExplain, whatMovedExplain,
} from './perfExplanations';

// Headline cards and Performance (Neil, 12/10/2026: "It's critical we can drill
// down everything and see how these numbers are calculated"): every explanation
// must add up to the figure it explains, worked out by the dashboard's own model.

const MONTHS = monthsBetween('2025-01', '2026-10');
// [gl, name, section, cash?, (i) => debit - credit for month i]
const ACCTS = [
  ['1000', 'Operating Bank', 'asset', true, (i) => 900 + 130 * Math.sin(i)],
  ['4000', 'Rental Income', 'revenue', false, (i) => -(20000 + 700 * i)],
  ['4200', 'Interest Income', 'other_income', false, (i) => -15 * i],
  ['4300', 'Late Fees', 'revenue', false, (i) => (i === MONTHS.length - 2 ? -800 : 0)],   // only the month before the last
  ['5100', 'Contractor Wages', 'cogs', false, (i) => 3000 + 10 * i],
  ['6000', 'Payroll Expense', 'expense', false, (i) => 8000 + 50 * i],
  ['6100', 'Utilities', 'expense', false, (i) => 1200 + 33 * i],
  ['6400', 'Depreciation', 'other_expense', false, () => 900],
  ['7000', 'Interest Expense', 'other_expense', false, () => 1100],
];
const budget = MONTHS.flatMap((month) => [
  { account_id: '4000', month, amount: 21000 }, { account_id: '6000', month, amount: 8200 }, { account_id: '6100', month, amount: 1000 },
]);
const L = buildLedger({
  accounts: ACCTS.map(([gl, name, section, cash]) => ({ id: gl, gl, name, section, cash })),
  rows: ACCTS.flatMap(([gl, , , , f]) => MONTHS.map((m, i) => { const v = Math.round(f(i) * 100) / 100; return { a: gl, m, d: v > 0 ? v : 0, c: v < 0 ? -v : 0 }; })),
  open: [{ a: '1000', b: 150000 }], from: '2025-01-01', to: '2026-10-31',
}, budget);
const m = (v) => `$${Math.round(v).toLocaleString('en-US')}`;
const ctx = { L, m, period: '2026-10', fromKey: '2026-08', scopeEntities: ['E1'] };
const span = { from: '2026-08', to: '2026-10' };
const lines = incomeStatementWindow(L, span.from, span.to);
const statement = () => {};

const near = (a, b) => expect(Math.round(a * 100)).toBe(Math.round(b * 100));
const rowsOf = (ex, skip = ['reports']) => ex.sections.filter((s) => !skip.includes(s.key)).flatMap((s) => s.rows);
const sum = (rows) => rows.reduce((t, r) => t + (r.amount || 0), 0);
/** Every section's rows add up to its total, and the sections to the result. */
const holds = (ex, figure) => {
  for (const s of ex.sections) if (s.total?.amount != null) near(sum(s.rows), s.total.amount);
  if (figure != null) {
    near(ex.result.amount, figure);
    near(sum(rowsOf(ex)), figure);
  }
};

describe('income statement figures', () => {
  it('each Performance tile is the sum of its accounts', () => {
    const tiles = perfTiles(L, span.to, span.from);
    for (const t of tiles) {
      const ex = tileExplain(ctx, { tile: t.name, lines, span, statement });
      holds(ex, t.actual);
      // An account opens its ledger lines for the same months, in the ledger's sign.
      const r = rowsOf(ex)[0];
      expect(r.open).toMatchObject({ kind: 'lines', from: '2026-08-01', to: '2026-10-31', entities: ['E1'] });
      expect(r.open.figure).toBeCloseTo(-TILE_LINES[t.name].sign * r.amount, 2);
    }
    expect(Object.keys(TILE_LINES).sort()).toEqual(tiles.map((t) => t.name).sort());
  });

  it('a tile against its budget and last year reads the figures the tile reads', () => {
    const tiles = perfTiles(L, span.to, span.from);
    const py = lastYearLinesOf(L, span);
    for (const t of tiles) {
      const { test, sign } = TILE_LINES[t.name];
      const vb = plCompareExplain(ctx, { key: t.name, title: t.name, lines, span, statement, test, sign, budget: true });
      near(vb.sections[0].rows[0].amount, t.actual);
      near(-vb.sections[0].rows[1].amount, t.budget);
      expect(vb.result.text).toBe(t.vsBudget == null ? '-' : `${t.vsBudget > 0 ? '+' : '-'}${Math.abs(t.vsBudget * 100).toFixed(1)}%`);
      holds(vb.sections[0].rows[1].open.build(), t.budget);   // the budget opens its accounts' budgets
      const vp = plCompareExplain(ctx, { key: t.name, title: t.name, lines, span, statement, test, sign, other: py, otherLabel: 'last year' });
      near(-vp.sections[0].rows[1].amount, t.prior);
      holds(vp.sections[0].rows[1].open.build(), t.prior);
    }
  });

  it('net income opens the Income Statement for the same months', () => {
    let asked = null;
    const ex = netIncomeExplain(ctx, { lines, span, statement: (s) => { asked = s; } });
    holds(ex, sumLines(lines));
    const run = ex.sections.find((s) => s.key === 'reports').rows[0];
    near(run.amount, sumLines(lines));
    run.open.run();
    expect(asked).toEqual({ from: '2026-08-01', to: '2026-10-31' });
  });

  it('a budget is never posted: it opens Trackers > Budgets', () => {
    const ex = plTotalExplain(ctx, { key: 'b', title: 'Budget', lines, field: 'budget', span });
    holds(ex, sumLines(lines, () => true, 'budget'));
    expect(rowsOf(ex).every((r) => r.open.kind === 'go' && r.open.sub === 'budget')).toBe(true);
  });

  it('the prior month is the whole month before, accounts with nothing this month included', () => {
    const one = { from: '2026-10', to: '2026-10' };
    const prior = priorLinesOf(L, one);
    expect(prior.span).toEqual({ from: '2026-09', to: '2026-09' });
    near(sumLines(prior.lines), sumLines(incomeStatement(L, '2026-09')));
    expect(prior.lines.some((l) => l.gl === '4300')).toBe(true);    // Late Fees posted only in September
    const range = priorLinesOf(L, span);
    expect(range.span).toEqual({ from: '2026-05', to: '2026-07' });
    expect(priorLinesOf(L, { from: '2025-01', to: '2025-01' })).toBeNull();
  });

  it('operating margin: operating income over revenue, each part opening its accounts', () => {
    const ex = marginExplain(ctx, { lines, span, statement });
    const rev = sumLines(lines, (l) => l.group === 'Revenue');
    const op = sumLines(lines, (l) => l.group !== 'Other');
    near(ex.sections[0].total.amount, op);
    holds({ sections: [ex.sections[0]] });
    near(ex.sections[1].rows[0].amount, rev);
    expect(ex.result.text).toBe(`${((op / rev) * 100).toFixed(1)}%`);
    for (const r of ex.sections[0].rows) holds(r.open.build(), r.amount);
  });

  it('the margin change is this period less the prior period, in points', () => {
    const prior = priorLinesOf(L, span);
    const ex = marginDeltaExplain(ctx, { lines, span, prior, statement });
    const mg = (ls) => sumLines(ls, (l) => l.group !== 'Other') / sumLines(ls, (l) => l.group === 'Revenue');
    const pts = (mg(lines) - mg(prior.lines)) * 100;
    expect(ex.result.text).toBe(`${pts >= 0 ? '+' : '-'}${Math.abs(pts).toFixed(1)} pts`);
    expect(ex.sections[1].total.text).toBe(`${(mg(prior.lines) * 100).toFixed(1)}%`);
  });
});

describe('one account', () => {
  const rows = variances(L, span.to, span.from);
  const rent = rows.find((r) => r.gl === '4000');

  it('budget month by month, variance and percent', () => {
    holds(accountBudgetExplain(ctx, rent, span));
    near(sum(accountBudgetExplain(ctx, rent, span).sections[0].rows), rent.budget);
    const v = accountVarianceExplain(ctx, rent, span);
    holds(v);
    near(v.sections[0].total.amount, rent.v);
    expect(v.result.text).toBe(`${((rent.v / Math.abs(rent.budget)) * 100).toFixed(1)}%`);
    expect(v.sections[0].rows[0].open).toMatchObject({ kind: 'lines', gls: ['4000'] });
  });

  it('against last year opens both years\' lines', () => {
    const ex = accountYoyExplain(ctx, rent, span, rent.py);
    near(ex.sections[0].total.amount, rent.actual - rent.py);
    expect(ex.sections[0].rows[1].open).toMatchObject({ kind: 'lines', from: '2025-08-01', to: '2025-10-31' });
  });

  it('What Moved: against budget and against last year', () => {
    const ex = whatMovedExplain(ctx, rent, span);
    holds(ex);
    near(ex.result.amount, rent.v);
    near(ex.sections[0].total.amount, rent.v);
    near(ex.sections[1].total.amount, rent.actual - rent.py);
  });

  it('year to date variance', () => {
    const y = ytdVariance(L, '2026-10');
    const l = y.largest[0];
    const ex = accountVarianceExplain(ctx, l, { from: '2026-01', to: '2026-10' });
    near(ex.sections[0].total.amount, l.v);
    near(sum(accountBudgetExplain(ctx, l, { from: '2026-01', to: '2026-10' }).sections[0].rows), l.budget);
  });
});

describe('a month on the charts', () => {
  it('revenue, expenses and net income are the chart\'s', () => {
    const t = monthTotals(L).find((x) => x.month === '2026-09');
    const ex = monthExplain(ctx, '2026-09', statement);
    near(ex.sections[0].total.amount, t.revenue);
    near(ex.sections[1].total.amount, t.expense);
    near(ex.result.amount, t.net);
    const b = ex.sections.find((s) => s.key === 'budget');
    near(b.total.amount, t.budgetRevenue - t.budgetExpense);
    holds({ sections: [b] });
  });
});

describe('headline cards', () => {
  const cashSplit = { onHand: 100000, nc: 0, ncOnly: false, ctlEntities: [{ code: 'E1', name: 'One', balance: 100000 }], ncEntities: [], onHandEntities: [{ code: 'E1', name: 'One', balance: 100000 }] };

  it('cash against last month', () => {
    const prev = cashAt(L, '2026-09');
    const ex = cashDeltaExplain({ ...ctx, cashSplit, reconAccounts: [] }, { prev });
    near(ex.sections[0].total.amount, 100000 - prev);
    expect(ex.result.text).toBe(pct((100000 - prev) / prev));
    expect(ex.sections[0].rows[1].open.build().sections[0].total.amount).toBe(Math.round(prev));   // the Cash Plan's cash, to the dollar
  });

  it('controllable cash last month is every entity\'s less the partner entities\'', () => {
    const Lnc = buildLedger({ accounts: [{ id: '1000', gl: '1000', name: 'Operating Bank', section: 'asset', cash: true }], rows: [], open: [{ a: '1000', b: 40000 }], from: '2025-01-01', to: '2026-10-31' });
    const prev = cashAt(L, '2026-09') - 40000;
    const ex = cashDeltaExplain({ ...ctx, cashSplit, reconAccounts: [] }, { prev, ledgerNc: Lnc, ncCodes: ['E9'] });
    const inner = ex.sections[0].rows[1].open.build();
    near(inner.result.amount, prev);
    near(sum(inner.sections[0].rows), prev);
  });

  it('investments: each holding\'s change', () => {
    const holdings = [{ account_label: 'Schwab', symbol: 'VTI', market_value: 50000, cost: 40000, prior_value: 48000 }, { account_label: 'Schwab', symbol: 'SGOV', market_value: 10000, cost: 10000, prior_value: 10100 }];
    const ex = investDeltaExplain({ ...ctx, holdings, mv: 60000 });
    near(ex.sections[0].total.amount, 1900);
    holds({ sections: [ex.sections[0]] });
    expect(ex.result.text).toBe(`+${((1900 / 58100) * 100).toFixed(1)}%`);
  });

  it('reconciliations: the count is the accounts listed as completed', () => {
    const rows = [
      { key: 'a', name: 'Operating', type: 'Bank', gl: '1000', entityCode: 'E1', status: 'Reconciled', thru: '2026-10-31', book: 5000 },
      { key: 'b', name: 'Amex', type: 'Credit Card', gl: '2100', status: 'Difference', diff: 12, thru: '2026-10-31', book: -300 },
      { key: 'c', name: 'First Bank', type: 'Mortgage', gl: '', status: 'Behind', thru: null, book: -900000 },
      { key: 'd', name: 'Savings', type: 'Bank', gl: '1010', status: 'In progress', thru: '2026-09-30', book: 10 },
    ];
    let opened = false;
    const ex = reconCountExplain(ctx, rows, { openList: () => { opened = true; } });
    expect(ex.result.text).toBe('1 of 4');
    expect(ex.sections.map((s) => s.rows.length)).toEqual([1, 2, 1]);
    expect(ex.sections[0].rows[0].open).toMatchObject({ kind: 'lines', gls: ['1000'], entities: ['E1'], figure: 5000, from: '' });
    const loan = ex.sections[1].rows.find((r) => r.key === 'c');
    expect(loan.open.kind).toBe('run');
    loan.open.run();
    expect(opened).toBe(true);
  });

  it('NOI: entity by entity, each opening its own Income Statement', () => {
    const rows = [{ code: 'E1', name: 'One', revenue: 1000, expense: 400, noi: 600 }, { code: '', name: 'No entity', revenue: 50, expense: 80, noi: -30 }];
    const asked = [];
    const ex = noiTotalExplain(ctx, { rows, month: '2026-10', statementFor: (c) => asked.push(c) });
    near(ex.sections[0].total.amount, 570);
    ex.sections[0].rows[0].open.run();
    expect(asked).toEqual(['E1']);
    expect(ex.sections[0].rows[1].open).toBeNull();
    const mg = noiMarginExplain(ctx, { row: rows[0], month: '2026-10', statementFor: () => {} });
    near(mg.sections[0].total.amount, 600);
    expect(mg.result.text).toBe('60%');
  });

  it('a comparison with nothing to compare against says so', () => {
    const ex = compareExplain(ctx, { key: 'x', title: 'X', a: { label: 'Now', amount: 5 }, b: { label: 'before', amount: 0 } });
    expect(ex.result.text).toBe('-');
    expect(ex.notes[0]).toMatch(/nothing to compare/);
  });
});
