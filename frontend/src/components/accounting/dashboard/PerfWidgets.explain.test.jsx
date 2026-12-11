import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildLedger, incomeStatementWindow } from '../../../accounting/dashboard/model/ledger';
import { variances } from '../../../accounting/dashboard/model/perf';

// Performance widgets (Neil, 12/10/2026: "It's critical we can drill down
// everything and see how these numbers are calculated"): the worked-out figures
// open how they are made, and Income by Entity's shares are of one span.

const L = buildLedger({
  accounts: [{ id: '4000', gl: '4000', name: 'Rental Income', section: 'revenue' }, { id: '6000', gl: '6000', name: 'Payroll Expense', section: 'expense' }],
  rows: ['2026-08', '2026-09', '2026-10'].flatMap((m) => [{ a: '4000', m, d: 0, c: 10000 }, { a: '6000', m, d: 6000, c: 0 }]),
  open: [], from: '2026-08-01', to: '2026-10-31',
}, ['2026-08', '2026-09', '2026-10'].flatMap((month) => [{ account_id: '4000', month, amount: 9000 }, { account_id: '6000', month, amount: 5000 }]));

let dash;
vi.mock('./DashContext', () => ({ useBooksDown: () => false, useDash: () => dash }));
vi.mock('./nav', () => ({ useDashNav: () => () => {} }));
vi.mock('./Charts', () => ({ Donut: () => null, Bars: () => null }));
vi.mock('./hooks', () => ({
  usePerf: () => ({ variances: variances(L, dash.period, dash.fromKey) }),
  useTrend: () => [],
  useLoans: () => ({ loans: [] }),
  useHoldings: () => ({ holdings: [], mv: 0 }),
  useCashPlan: () => null,
}));
vi.mock('../../../api', () => ({ api: { getAskSettings: () => Promise.resolve({ accounts: [] }) } }));
const asked = [];
vi.mock('../drill', () => ({ requestStatement: (s) => asked.push(s) }));

const { IncomeWidget, NoiPropWidget, VarianceWidget } = await import('./PerfWidgets');
const m = (v) => `$${Math.round(v).toLocaleString('en-US')}`;
const base = (over = {}) => ({
  m, loading: false, ledger: L, period: '2026-10', fromKey: '2026-10', isRange: false, periodLabel: 'October 2026', book: 'all', scope: 'ALL',
  entities: [], ix: { rootOf: (c) => c, byCode: new Map() }, cashSplit: { onHand: 0, ctlEntities: [], ncEntities: [], onHandEntities: [] },
  noiRows: [{ code: 'E1', name: 'Greens One', revenue: 6000, expense: 2000, noi: 4000 }, { code: 'E2', name: 'Greens Two', revenue: 2000, expense: 1500, noi: 500 }],
  ...over,
});
afterEach(() => { cleanup(); asked.length = 0; });

describe('Performance widgets open how their figures are made', () => {
  it('Total NOI lists every entity, each opening its own Income Statement', () => {
    dash = base();
    render(<NoiPropWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Total NOI/ }));
    expect(screen.getByRole('heading', { name: 'Total NOI' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Greens One: \$4,000/ }));
    expect(asked).toEqual([{ entities: ['E1'], from: '2026-10-01', to: '2026-10-31', book: '' }]);
  });

  it('a budget and a variance open the budget month by month and the variance worked out', () => {
    dash = base({ fromKey: '2026-08', isRange: true });
    render(<VarianceWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Rental Income variance/ }));
    expect(screen.getByRole('heading', { name: '4000 Rental Income - Budget vs Actual' })).toBeTruthy();
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('11.1%');   // 3,000 over a 27,000 budget
    fireEvent.click(screen.getByRole('button', { name: /^Less budget/ }));
    expect(screen.getByRole('heading', { name: '4000 Rental Income - Budget' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^(August|September|October) 2026: \$9,000/ })).toHaveLength(3);
  });

  it('Income by Entity shares are of the entities\' own month, even with a range picked', () => {
    dash = base({ fromKey: '2026-08', isRange: true, periodLabel: 'Aug 2026 - Oct 2026' });
    expect(incomeStatementWindow(L, '2026-08', '2026-10').find((l) => l.gl === '4000').actual).toBe(30000);
    const { container } = render(<QueryClientProvider client={new QueryClient()}><IncomeWidget /></QueryClientProvider>);
    expect(screen.getByText('Income by Entity - October 2026')).toBeTruthy();
    // 6,000 and 2,000 of the month's 8,000 - not of the range's 30,000 income.
    expect(container.querySelector('[title="Greens One: $6,000"]').style.width).toBe('75%');
    expect(container.querySelector('[title="Greens Two: $2,000"]').style.width).toBe('25%');
  });
});
