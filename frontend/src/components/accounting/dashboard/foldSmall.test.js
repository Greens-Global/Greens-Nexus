import { describe, it, expect } from 'vitest';
import { buildLedger } from '../../../accounting/dashboard/model/ledger';
import { breakdownRows, foldSmall, isAmaRow } from './foldSmall';

// Income / Expenses widgets (Neil, 12/05/2026): accounts placed by TYPE as the
// Income Statement places them, and the small ones folded into Other with
// Ask My Accountant always on its own line.

// rows: [gl, name, section, { 'YYYY-MM': debit - credit }]
const ledgerOf = (accts) => buildLedger({
  accounts: accts.map(([gl, name, section]) => ({ id: gl, gl, name, section })),
  rows: accts.flatMap(([gl, , , byMonth]) => Object.entries(byMonth).map(([m, net]) => ({ a: gl, m, d: net > 0 ? net : 0, c: net < 0 ? -net : 0 }))),
  open: [], from: '2026-10-01', to: '2026-11-30',
});
const row = (gl, amt, prev = 0, name = `Account ${gl}`) => ({ id: gl, gl, name, amt, prev });

describe('breakdownRows - placed by account type', () => {
  const L = ledgerOf([
    ['41101', 'Rental Income', 'revenue', { '2026-10': -1000, '2026-11': -1200 }],
    ['41150', 'Rent Concessions', 'revenue', { '2026-11': 50 }],             // a debit on revenue
    ['42500', 'Interest Income', 'other_income', { '2026-11': -20 }],
    ['41300', 'Late Fees', 'revenue', { '2026-10': -40 }],                   // stopped this month
    ['61000', 'Repairs', 'expense', { '2026-10': 300, '2026-11': -80 }],     // refund puts it in credit
    ['61905', 'Wages', 'expense', { '2026-10': 500, '2026-11': 520 }],
    ['51000', 'Construction Costs', 'cogs', { '2026-11': 100 }],
    ['63000', 'Interest Expense', 'other_expense', { '2026-11': 60 }],
  ]);

  it('puts a refunded expense account under Expenses as a negative, never under Income', () => {
    const inc = breakdownRows(L, '2026-11', '2026-11', 'income').rows;
    const exp = breakdownRows(L, '2026-11', '2026-11', 'expenses').rows;
    expect(inc.map((r) => r.gl)).not.toContain('61000');
    expect(exp.find((r) => r.gl === '61000')).toMatchObject({ amt: -80, prev: 300 });
  });

  it('reads a contra entry on a revenue account as lower income', () => {
    const inc = breakdownRows(L, '2026-11', '2026-11', 'income').rows;
    expect(inc.find((r) => r.gl === '41150').amt).toBe(-50);
    expect(inc.find((r) => r.gl === '42500').amt).toBe(20);
  });

  it('ties both totals to the Income Statement sides, the prior period included', () => {
    const sum = (rs, k) => rs.reduce((t, r) => t + r[k], 0);
    const inc = breakdownRows(L, '2026-11', '2026-11', 'income');
    const exp = breakdownRows(L, '2026-11', '2026-11', 'expenses');
    expect(sum(inc.rows, 'amt')).toBe(1200 - 50 + 20);
    expect(sum(inc.rows, 'prev')).toBe(1000 + 40);
    expect(sum(exp.rows, 'amt')).toBe(-80 + 520 + 100 + 60);
    expect(sum(exp.rows, 'prev')).toBe(300 + 500);
    expect(inc.hasPrev).toBe(true);
  });

  it('keeps a source that stopped this period, with its prior figure', () => {
    const inc = breakdownRows(L, '2026-11', '2026-11', 'income').rows;
    expect(inc.find((r) => r.gl === '41300')).toMatchObject({ amt: 0, prev: 40 });
  });

  it('orders by size, so a large credit is not buried at the bottom', () => {
    const exp = breakdownRows(L, '2026-11', '2026-11', 'expenses').rows;
    expect(exp.map((r) => r.gl)).toEqual(['61905', '51000', '61000', '63000']);
  });
});

describe('foldSmall', () => {
  // 980 of income: three big accounts and a tail of small ones (each under 2%).
  const rows = [row('A', 600, 600), row('B', 250, 250), row('C', 60, 60),
    row('D', 19, 19), row('E', 15, 15), row('F', 12, 12), row('G', 10, 10), row('H', 8, 8), row('I', 6, 6)];

  it('folds the small tail into Other and keeps the total', () => {
    const f = foldSmall(rows);
    expect(f.shown.map((r) => r.gl)).toEqual(['A', 'B', 'C']);
    expect(f.other.rows.map((r) => r.gl)).toEqual(['D', 'E', 'F', 'G', 'H', 'I']);
    expect(f.other.amt).toBe(70);
    expect(f.shown.reduce((t, r) => t + r.amt, 0) + f.other.amt).toBe(rows.reduce((t, r) => t + r.amt, 0));
  });

  it('never lets Other pass 10% of the total - the larger small accounts stay out', () => {
    const many = [row('A', 700), ...Array.from({ length: 20 }, (_, i) => row(`S${i}`, 15))];   // 20 x 1.5%
    const f = foldSmall(many);
    expect(f.other.amt).toBeLessThanOrEqual(0.1 * 1000);
    expect(f.other.rows).toHaveLength(6);
    expect(f.shown).toHaveLength(15);
  });

  it('never folds Ask My Accountant, however small', () => {
    const withAma = [...rows, row('63501', 1, 1, '? Ask My Accountant')];
    const f = foldSmall(withAma, { isPinned: (r) => isAmaRow(r, null) });
    expect(f.pinned.map((r) => r.gl)).toEqual(['63501']);
    expect(f.other.rows.map((r) => r.gl)).not.toContain('63501');
    expect(f.shown.map((r) => r.gl)).not.toContain('63501');
  });

  it('keeps an account that was big last period, however small now', () => {
    const f = foldSmall([row('A', 900, 500), row('B', 5, 400), row('C', 4, 4), row('D', 3, 3)]);
    expect(f.shown.map((r) => r.gl)).toContain('B');
    expect(f.other.rows.map((r) => r.gl)).toEqual(['C', 'D']);
  });

  it('judges a credit by its size: a large refund stays in sight', () => {
    const f = foldSmall([row('A', 900), row('R', -150), row('C', 4), row('D', 3)]);
    expect(f.shown.map((r) => r.gl)).toEqual(['A', 'R']);
    expect(f.other.amt).toBe(7);
  });

  it('makes no Other of a single account', () => {
    const f = foldSmall([row('A', 900), row('B', 95), row('C', 5)]);
    expect(f.other).toBeNull();
    expect(f.shown.map((r) => r.gl)).toEqual(['A', 'B', 'C']);
  });
});

describe('isAmaRow', () => {
  it('reads the AMA settings first, then the title the AMA tab detects by', () => {
    expect(isAmaRow({ gl: '63501', name: 'Clearing' }, new Set(['63501']))).toBe(true);
    expect(isAmaRow({ gl: '63502', name: '? Ask My Accountant' }, new Set(['63501']))).toBe(false);
    expect(isAmaRow({ gl: '63502', name: '? Ask My Accountant' }, new Set())).toBe(true);
    expect(isAmaRow({ gl: '19000', name: 'Suspense' }, null)).toBe(true);
    expect(isAmaRow({ gl: '61000', name: 'Repairs' }, null)).toBe(false);
  });
});
