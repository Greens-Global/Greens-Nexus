import { describe, it, expect } from 'vitest';
import { buildLedger, cashAt, incomeStatement, incomeStatementWindow } from '../../../accounting/dashboard/model/ledger';
import { CASH_CATS, cashPlan, categorize, fixedMonthly, forecastMonthly, SCENARIOS } from '../../../accounting/dashboard/model/cash-plan';
import { monthsBetween } from '../../../accounting/dashboard/model/months';
import {
  accuracyForecastExplain, accuracyNetExplain, accuracyVarianceExplain, budgetCellExplain, budgetSpanExplain, CATEGORY_LINES,
  cashAtExplain, cashOnHandExplain, categoryExplain, debtServiceExplain, forecastCellExplain, forecastTotalExplain, liquidExplain,
  minCashExplain, netDebtExplain, planCellExplain, runwayExplain, sixMonthsExplain,
} from './cashExplanations';

// Dashboard > Cash (Neil, 12/10/2026: "It's critical we can drill down everything
// and see how these numbers are calculated"): every explanation must add up to
// the figure it explains, worked out by the dashboard's own model.

const MONTHS = monthsBetween('2026-01', '2026-10');
// rows: [gl, name, section, cash?, (i) => debit - credit for month i]
const ACCTS = [
  ['1000', 'Operating Bank', 'asset', true, (i) => 9000 + 1300 * Math.sin(i)],
  ['1010', 'Petty Cash', 'asset', true, (i) => (i % 3 ? 40 : -25)],
  ['1200', 'Accounts Receivable', 'asset', false, (i) => 500 - 90 * i],
  ['1500', 'Building Improvements', 'asset', false, (i) => (i % 2 ? 4000 : -300)],
  ['3500', 'Owner Distributions', 'equity', false, (i) => (i % 4 === 1 ? 2500 : i === 6 ? -700 : 0)],
  ['4000', 'Rental Income', 'revenue', false, (i) => -(20000 + 700 * i)],
  ['4100', 'Construction Revenue', 'revenue', false, (i) => -(i % 2 ? 6000 : 0)],
  ['4200', 'Interest Income', 'other_income', false, (i) => -15 * i],
  ['5100', 'Contractor Wages', 'cogs', false, (i) => 3000 + 10 * i],
  ['6000', 'Payroll Expense', 'expense', false, (i) => 8000 + 50 * i],
  ['6100', 'Utilities', 'expense', false, (i) => 1200 + 33 * i],
  ['6200', 'Property Tax', 'expense', false, (i) => (i % 6 ? 400 : 4800)],
  ['6300', 'Insurance', 'expense', false, () => 650],
  ['6400', 'Depreciation', 'expense', false, () => 900],
  ['7000', 'Interest Expense', 'other_expense', false, () => 1100],
  ['7100', 'Bank Charges', 'other_expense', false, () => 35],
];
const L = buildLedger({
  accounts: ACCTS.map(([gl, name, section, cash]) => ({ id: gl, gl, name, section, cash })),
  rows: ACCTS.flatMap(([gl, , , , f]) => MONTHS.map((m, i) => { const v = Math.round(f(i) * 100) / 100; return { a: gl, m, d: v > 0 ? v : 0, c: v < 0 ? -v : 0 }; })),
  open: [{ a: '1000', b: 150000 }, { a: '1010', b: 300 }, { a: '1500', b: 900000 }],
  from: '2026-01-01', to: '2026-10-31',
});
const loans = [
  { id: 1, lender: 'First Bank', entity_code: 'E1', balance: 1200000, monthly_pi: 9100, is_active: true, gl_account: '2500' },
  { id: 2, lender: 'Old Line', entity_code: 'E1', balance: 0, monthly_pi: 400, is_active: false },
];
const period = '2026-10';
const scenario = SCENARIOS.down;
const plan = cashPlan(L, loans, period, scenario);
const ix = { rootOf: (c) => (c === 'E1-A' ? 'E1' : c), byCode: new Map([['E1', { name: 'Greens One' }], ['E2', { name: 'Partner Two' }]]) };
const cashSplit = {
  ctl: 100000, nc: 25000, ncOnly: false, onHand: 100000,
  ctlEntities: [{ code: 'E1', name: 'Greens One', balance: 100000 }], ncEntities: [{ code: 'E2', name: 'Partner Two', balance: 25000 }],
  onHandEntities: [{ code: 'E1', name: 'Greens One', balance: 100000 }],
};
const reconAccounts = [
  { account_id: 'a1', gl_code: '1000', name: 'Operating Bank', entity: 'E1', entity_name: 'Greens One', balance: 70000, kind: 'bank' },
  { account_id: 'a1', gl_code: '1000', name: 'Operating Bank', entity: 'E1-A', entity_name: 'Greens One A', balance: 29500, kind: 'bank' },
  { account_id: 'c1', gl_code: '2100', name: 'Amex', entity: 'E1', entity_name: 'Greens One', balance: -4000, kind: 'card' },
  { account_id: 'a2', gl_code: '1000', name: 'Operating Bank', entity: 'E2', entity_name: 'Partner Two', balance: 25000, kind: 'bank' },
];
const holdings = [{ account_label: 'Schwab', symbol: 'VTI', asset_class: 'Equity', market_value: 40000, cost: 31000 }, { account_label: 'Schwab', symbol: 'SGOV', asset_class: 'Treasury', market_value: 10000, cost: 10000 }];
const m = (v) => `$${Math.round(v)}`;
const ctxFor = (fromKey = period) => ({
  L, loans, holdings, mv: 50000, plan, scenario, cashSplit, reconAccounts, ix, m, period, fromKey,
  windowLines: incomeStatementWindow(L, fromKey, period), windowMonths: monthsBetween(fromKey, period).length, budgetAhead: [], scopeEntities: [],
});
const ctx = ctxFor();
const rowsSum = (ex, si = 0) => ex.sections[si].rows.reduce((t, r) => t + (r.amount || 0), 0);
const all = (ex) => ex.sections.flatMap((s) => s.rows);

describe('the Cash Plan categories read the same lines as the model', () => {
  it('CATEGORY_LINES matches categorize for every month', () => {
    for (const k of MONTHS) {
      const lines = incomeStatement(L, k);
      const cat = categorize(lines, loans);
      for (const [id, test] of Object.entries(CATEGORY_LINES)) {
        expect(lines.filter(test).reduce((t, l) => t + l.actual, 0)).toBeCloseTo(cat[id], 6);
      }
    }
  });

  it('every actual category adds up to its Cash Plan cell, and each account opens its month of lines', () => {
    for (const h of plan.hist) {
      for (const c of CASH_CATS) {
        const ex = categoryExplain(ctx, h.k, c.id);
        expect(ex.sections[0].total.amount).toBe(h.v[c.id]);
        if (c.id !== 'dist') expect(Math.round(rowsSum(ex)) || 0).toBe(h.v[c.id] || 0);   // a fall in distributions reads as none (below)
        for (const r of all(ex).filter((x) => x.open?.kind === 'lines')) {
          expect(r.open.from).toBe(`${h.k}-01`);
          expect(r.open.gls).toHaveLength(1);
        }
      }
    }
  });

  it('a revenue line hands the panel its figure in the ledger sign (debit less credit)', () => {
    const ex = categoryExplain(ctx, '2026-10', 'rent');
    const rent = ex.sections[0].rows.find((r) => r.label.startsWith('4000'));
    expect(rent.open.figure).toBeCloseTo(-rent.amount, 6);
  });

  it('a month the distribution accounts went down reads no distribution and says why', () => {
    const k = MONTHS[6];
    const ex = categoryExplain(ctx, k, 'dist');
    expect(ex.sections[0].total.amount).toBe(plan.hist.find((h) => h.k === k).v.dist);
    expect(ex.notes.join(' ')).toMatch(/went down/);
  });
});

describe('the Cash Plan totals', () => {
  it('opening and ending cash list the cash accounts that make them', () => {
    for (const h of plan.hist) {
      const end = cashAtExplain(ctx, h.k);
      expect(rowsSum(end)).toBeCloseTo(cashAt(L, h.k), 2);
      expect(end.sections[0].total.amount).toBe(Math.round(cashAt(L, h.k)));
      expect(all(end).every((r) => r.open.kind === 'lines' && r.open.from === '' && r.open.figure === r.amount)).toBe(true);
    }
  });

  it('timing and other, net, and the in / out totals add up to the cell', () => {
    for (const h of plan.hist.filter((x) => x.beg != null)) {
      const other = planCellExplain(ctx, h.k, 'other');
      expect(rowsSum(other)).toBe(h.v.other);
      expect(other.result.amount).toBe(h.v.other);
      const net = planCellExplain(ctx, h.k, 'net');
      expect(net.result.amount).toBe(h.end - h.beg);
      expect(rowsSum(net)).toBe(h.end - h.beg);
      for (const dir of ['in', 'out']) {
        const t = planCellExplain(ctx, h.k, dir);
        expect(t.sections[0].total.amount).toBe(CASH_CATS.filter((c) => c.dir === dir).reduce((s, c) => s + h.v[c.id], 0));
      }
    }
  });

  it('every forecast category is the three-month average times its factors', () => {
    plan.fc.forEach((f, i) => {
      for (const c of CASH_CATS) {
        const ex = forecastCellExplain(ctx, i, c.id);
        expect(ex.result.amount).toBe(f.v[c.id]);
        const avg = ex.sections[0].total.amount;
        const factors = ex.sections[1]?.rows.map((r) => r.factor) || [];
        expect(Math.abs(Math.round(factors.reduce((t, x) => t * x, avg)) - f.v[c.id])).toBeLessThanOrEqual(1);
      }
      const end = forecastTotalExplain(ctx, i, 'end');
      expect(rowsSum(end)).toBe(f.end);
      expect(forecastTotalExplain(ctx, i, 'net').result.amount).toBe(f.end - f.beg);
      expect(forecastTotalExplain(ctx, i, 'beg').result.amount).toBe(f.beg);
    });
  });

  it('total cash in six months is today plus each forecast month', () => {
    const ex = sixMonthsExplain(ctx);
    expect(rowsSum(ex)).toBe(plan.fc[5].end);
    expect(ex.result.amount).toBe(plan.fc[5].end);
  });

  it('forecast accuracy: the forecast, the variance and the net add up', () => {
    for (const c of CASH_CATS) {
      expect(accuracyForecastExplain(ctx, c.id).result.amount).toBe(plan.fcLast[c.id]);
      const v = accuracyVarianceExplain(ctx, c.id);
      expect(rowsSum(v)).toBe(plan.last.v[c.id] - plan.fcLast[c.id]);
    }
    const net = accuracyNetExplain(ctx, 'variance');
    expect(net.result.amount).toBe(CASH_CATS.reduce((t, c) => t + plan.last.v[c.id] - plan.fcLast[c.id], 0));
  });
});

describe('cash, runway and debt', () => {
  it('cash on hand: each entity\'s bank accounts, cards left out, the rest named', () => {
    const ex = cashOnHandExplain(ctx);
    expect(ex.sections).toHaveLength(1);
    const s = ex.sections[0];
    expect(s.rows.map((r) => r.amount)).toEqual([70000, 29500, 500]);   // the sub-entity rolls up; the card does not count
    expect(s.rows[2]).toMatchObject({ label: 'Other cash accounts', muted: true });
    expect(s.rows[2].open.gls).toEqual(['1010']);                       // the cash account with no bank record
    expect(rowsSum(ex)).toBe(100000);
    expect(ex.result.amount).toBe(100000);
    expect(ex.notes[0]).toMatch(/1 partner entity holds \$25000 more/);
    expect(cashOnHandExplain(ctx, null, 'nc').result.amount).toBe(25000);
    expect(cashOnHandExplain(ctx, 'E2').sections[0].rows[0].open.entities).toEqual(['E2']);
  });

  it('runway: liquid over a month of fixed costs, averaged when a range is picked', () => {
    for (const from of [period, '2026-08']) {
      const c = ctxFor(from);
      const n = monthsBetween(from, period).length;
      const ex = runwayExplain(c);
      const want = fixedMonthly(c.windowLines, []) / n + fixedMonthly([], loans);
      expect(ex.sections[1].total.amount).toBeCloseTo(want, 6);
      expect(rowsSum(ex, 1)).toBeCloseTo(want, 6);
      expect(ex.sections[0].total.amount).toBe(150000);
      expect(ex.result.text).toBe(`${(150000 / want).toFixed(1)} months`);
    }
  });

  it('net debt, liquid and debt service', () => {
    const nd = netDebtExplain(ctx);
    expect(nd.result.amount).toBe(1200000 - 100000 - 50000);
    expect(rowsSum(nd)).toBe(nd.result.amount);
    expect(liquidExplain(ctx).result.amount).toBe(150000);
    expect(rowsSum(debtServiceExplain(ctx))).toBe(-9100);                       // active loans only, as the plan counts
    expect(rowsSum(debtServiceExplain(ctx, { months: 12, every: true }))).toBe(12 * 9500); // every loan, as Maturities counts
  });
});

describe('the budget-based monthly forecast', () => {
  const ahead = [
    { month: '2026-11', account_id: '4000', amount: 27000 }, { month: '2026-11', account_id: '6000', amount: -9000 },
    { month: '2026-11', account_id: '6100', amount: -1500 }, { month: '2026-11', account_id: '6200', amount: -500 },
    { month: '2026-12', account_id: '4000', amount: 28000 }, { month: '2026-12', account_id: '6400', amount: -900 },
  ];
  const f = forecastMonthly(L, ahead, loans, period, 100000, 1200);
  const c = { ...ctx, budgetAhead: ahead };
  it('each cell, the ending cash, the minimum and the span add up', () => {
    f.months.forEach((_k, i) => {
      for (const id of ['rent', 'con', 'pay', 'vend', 'tax']) expect(Math.round(rowsSum(budgetCellExplain(c, f, i, id)))).toBe(f[id][i]);
      expect(budgetCellExplain(c, f, i, 'net').result.amount).toBe(f.receipts[i] + f.disbursements[i]);
      expect(rowsSum(budgetCellExplain(c, f, i, 'end'))).toBe(f.end[i]);
    });
    expect(rowsSum(minCashExplain(c, f))).toBe(f.minCash);
    expect(rowsSum(budgetSpanExplain(c, f))).toBe(f.end.at(-1) - f.opening);
  });
});
