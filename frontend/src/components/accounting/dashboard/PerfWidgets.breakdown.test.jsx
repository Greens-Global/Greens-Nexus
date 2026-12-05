import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildLedger } from '../../../accounting/dashboard/model/ledger';

// Income / Expenses widgets (Neil, 12/05/2026): forty expense accounts read as
// the few that matter, Ask My Accountant on its own line, and an Other row
// that opens in place - with the total unchanged.

const EXP = [['61905', 'Wages', 300000], ['63000', 'Interest Expense', 250000], ['64000', 'Depreciation', 180000],
  ['62500', 'Property Taxes', 120000], ['62100', 'Utilities', 50000],
  ...Array.from({ length: 34 }, (_, i) => [String(65000 + i), `Small Cost ${i + 1}`, 1000 + i * 50]),
  ['63501', '? Ask My Accountant', 900]];
const accounts = EXP.map(([gl, name]) => ({ id: gl, gl, name, section: 'expense' }));
const rows = EXP.flatMap(([gl, , amt]) => ['2026-10', '2026-11'].map((m) => ({ a: gl, m, d: amt, c: 0 })));
const ledger = buildLedger({ accounts, rows, open: [], from: '2026-10-01', to: '2026-11-30' });
const TOTAL = EXP.reduce((t, [, , a]) => t + a, 0);

const dash = { ledger, period: '2026-11', fromKey: '2026-11', periodLabel: 'November 2026', noiRows: [], ix: {}, entities: [], scope: 'ALL', book: 'all',
  m: (v) => Number(v).toFixed(2) };
vi.mock('./DashContext', () => ({ useBooksDown: () => false, useDash: () => dash }));
const nav = vi.fn();
vi.mock('./nav', () => ({ useDashNav: () => nav }));
vi.mock('./Charts', () => ({ Donut: () => null, Bars: () => null }));
vi.mock('../../../api', () => ({ api: { getAskSettings: () => Promise.resolve({ accounts: [{ code: '63501' }] }) } }));

const { ExpensesWidget } = await import('./PerfWidgets');
const show = () => render(<QueryClientProvider client={new QueryClient()}><ExpensesWidget /></QueryClientProvider>);
afterEach(cleanup);

describe('ExpensesWidget', () => {
  it('folds the small accounts into Other and keeps Ask My Accountant on its own line', () => {
    show();
    const table = screen.getByRole('table');
    expect(within(table).getByText('Wages')).toBeTruthy();
    expect(within(table).getByText('? Ask My Accountant')).toBeTruthy();
    expect(within(table).queryByText('Small Cost 1')).toBeNull();
    expect(within(table).getByText('Other Expenses')).toBeTruthy();
    // The same figures both months: the total and the prior total, unchanged by the folding.
    expect(within(table).getAllByText(TOTAL.toFixed(2))).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /Open AMA/ }));
    expect(nav).toHaveBeenCalledWith('ama');
  });

  it('opens Other in place and closes it again', () => {
    show();
    const toggle = screen.getByRole('button', { name: /^Show the \d+ accounts in Other Expenses$/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(screen.getByText('Small Cost 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Hide the \d+ accounts in Other Expenses$/ }));
    expect(screen.queryByText('Small Cost 1')).toBeNull();
  });
});
