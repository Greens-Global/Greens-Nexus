import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// The dashboards' code review of 01/01/2027: the real provider and hooks over
// a made-up accounting app - what a failed read, a narrowed scope, a viewer
// and a second visit look like.
const state = vi.hoisted(() => ({ can: true, budget: null, fail: {}, tables: {}, coverage: [], pairs: [] }));
vi.mock('../../../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: () => state.can, can: () => state.can }) }));
vi.mock('../../../ui/dialog', () => ({ dialog: { alert: vi.fn(), confirm: vi.fn(), undo: vi.fn() } }));
const or = (key, answer) => async (...a) => { if (state.fail[key]) throw new Error('down'); return answer(...a); };
vi.mock('../../../api', () => ({ api: {
  getAccountingDashEntities: vi.fn(async () => ({ rows: [{ code: '12000', name: 'Greens Test', is_partner: false, currency: 'USD' }] })),
  getAccountingDashLedger: vi.fn(async (_s, from, to) => ({
    from, to, rows: [{ a: 'pay', m: to.slice(0, 7), d: 1000, c: 0 }], open: [{ a: 'ar', b: 0 }],
    accounts: [{ id: 'pay', gl: '6010', name: 'Payroll', type: 'expense', section: 'expense', cash: false }, { id: 'ar', gl: '1200', name: 'Receivable', type: 'asset', section: 'asset', cash: false }],
  })),
  getAccountingDashBudget: vi.fn((...a) => or('budget', () => state.budget || { rows: [] })(...a)),
  getAccountingDashCashEntities: vi.fn((...a) => or('cash', () => ({ rows: [{ code: '12000', name: 'Greens Test', balance: -500 }] }))(...a)),
  getAccountingDashReconAccounts: vi.fn((...a) => or('recon', () => ({ rows: [] }))(...a)),
  getAccountingDashNoi: vi.fn(async () => ({ rows: [] })),
  getAccountingDashTables: vi.fn((...a) => or('tables', () => state.tables)(...a)),
  getAccountingIntercompany: vi.fn((...a) => or('ic', () => ({ pairs: state.pairs }))(...a)),
  getLiabilityRecons: vi.fn(async () => ({ loans: {} })),
  getLoansReviewSlow: vi.fn((...a) => or('coverage', () => ({ loans: state.coverage }))(...a)),
  accountingDashAction: vi.fn(async () => ({ ok: true })),
} }));

import { api } from '../../../api';
import { lastClosedKey, shiftKey } from '../../../accounting/dashboard/model/months';
import { pacificDate } from '../../../lib/pacificToday';
import { _setIdentity } from '../../../lib/offline/identity';
import { DashProvider, openingRange, useDash } from './DashContext';
import { useAttention, useLoans, usePeriodDraft } from './hooks';
import { CloseWidget } from './CloseWidgets';
import { breakdownRows } from './foldSmall';
import { KpiRunwayWidget } from './Kpis';
import { VarianceWidget } from './PerfWidgets';

const wrapper = (props = {}) => function Wrap({ children }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}><DashProvider {...props}>{children}</DashProvider></QueryClientProvider>;
};
const loan = { id: 'L1', lender: 'First Bank', entity_code: '12000', kind: 'external', balance: 100, rate_pct: 5, monthly_pi: 1, dscr: null, covenant_min: 1.25, is_active: true };
const task = { id: 't1', phase: 'Close', title: 'Bank Recs', owner: 'Controller', day_offset: 1, sort: 1, is_active: true };

beforeEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
  Object.assign(state, { can: true, budget: null, fail: {}, tables: { closeTasks: [task], views: [{ id: 'principal' }] }, coverage: [], pairs: [] });
});

describe('which months it opens on', () => {
  it('follows the last closed month unless an older one was picked', () => {
    expect(openingRange({}, '2026-12')).toEqual({ from: '2026-12', to: '2026-12' });
    // What every visit used to save: the month it was on that day.
    expect(openingRange({ period: '2026-10', from: '2026-10' }, '2026-12')).toEqual({ from: '2026-12', to: '2026-12' });
    expect(openingRange({ picked: { from: '2026-11', to: '2026-11', newest: true } }, '2026-12')).toEqual({ from: '2026-12', to: '2026-12' });
    expect(openingRange({ picked: { from: '2026-01', to: '2026-12', newest: true } }, '2026-12')).toEqual({ from: '2026-01', to: '2026-12' });
    expect(openingRange({ picked: { from: '2026-06', to: '2026-06', newest: false } }, '2026-12')).toEqual({ from: '2026-06', to: '2026-06' });
  });
  it('reads the day in Pacific time', () => {
    const d = pacificDate(new Date('2027-01-01T03:00:00Z'));      // 7 PM on 12/31 in California
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate()]).toEqual([2026, 12, 31]);
    expect(lastClosedKey(d)).toBe('2026-11');
  });
});

describe('a budget is the same entities as the figures beside it', () => {
  const rows = (k) => [{ account_id: 'pay', month: k, amount: 900 }];
  const read = async () => { const { result } = renderHook(() => useDash(), { wrapper: wrapper() }); await waitFor(() => expect(result.current.ledger).toBeTruthy()); await act(async () => {}); return result.current; };
  const k = lastClosedKey(pacificDate());
  it('asks for the scope, and shows the answer for it', async () => {
    localStorage.setItem('nexus-accounting-dashboard', JSON.stringify({ scope: '12000' }));
    state.budget = { scope: '12000', rows: rows(k) };
    const d = await read();
    expect(api.getAccountingDashBudget.mock.calls.every((c) => c[0] === '12000')).toBe(true);
    await waitFor(() => expect(d.lines.find((l) => l.id === 'pay').budget).toBe(-900));
  });
  it('an answer that does not say its scope is not shown under one entity', async () => {
    localStorage.setItem('nexus-accounting-dashboard', JSON.stringify({ scope: '12000' }));
    state.budget = { rows: rows(k) };
    expect((await read()).lines.find((l) => l.id === 'pay').budget).toBe(0);
  });
});

describe('a read that failed is said, never a zero', () => {
  it('a budget that could not be read is not "no budget"', async () => {
    state.fail.budget = true;
    render(<VarianceWidget />, { wrapper: wrapper() });
    expect(await screen.findByText('Could not load')).toBeTruthy();
    expect(screen.queryByText(/No budget/)).toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/Some figures could not be loaded/);
  });
  it('the runway waits for the loans and holdings', async () => {
    state.fail.tables = true;
    render(<KpiRunwayWidget />, { wrapper: wrapper() });
    expect(await screen.findByText('Could not load')).toBeTruthy();
  });
  it('Needs Attention names the checks that could not run, and no cash left', async () => {
    state.fail.ic = true;
    state.fail.coverage = true;
    state.tables = { ...state.tables, loans: [loan] };
    const { result } = renderHook(() => useAttention(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.map((i) => i.text)).toEqual(expect.arrayContaining([
      'Intercompany balances could not be checked', 'Loan covenants could not be checked', 'No cash or investments left to cover fixed costs'])));
  });
  it('"Updated" is stamped only when everything was read', async () => {
    const { result } = renderHook(() => useDash(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.ledger).toBeTruthy());
    state.fail.recon = true;
    await act(async () => { await result.current.refetchAll(); });
    expect(result.current.updatedAt).toBeNull();
    state.fail.recon = false;
    await act(async () => { await result.current.refetchAll(); });
    expect(result.current.updatedAt).not.toBeNull();
  });
});

describe('a covenant is judged on the coverage Loans works out', () => {
  it('uses it, and a loan just under its minimum is under', async () => {
    state.tables = { ...state.tables, loans: [loan, { ...loan, id: 'L2' }] };
    state.coverage = [{ id: 'L1', dscr: 1.1, belowCovenant: true }, { id: 'L2', dscr: 1.25, belowCovenant: true }];
    const { result } = renderHook(() => ({ loans: useLoans().loans, items: useAttention() }), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.loans[0].dscr).toBe(1.1));
    expect(result.current.loans[1].dscr).toBeLessThan(1.25);
    expect(result.current.items.some((i) => /covenant/i.test(i.text))).toBe(true);
  });
  it('is not asked for when no loan has a minimum', async () => {
    state.tables = { ...state.tables, loans: [{ ...loan, covenant_min: null }] };
    const { result } = renderHook(() => useLoans(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.loans).toHaveLength(1));
    expect(api.getLoansReviewSlow).not.toHaveBeenCalled();
  });
});

describe('a viewer reads', () => {
  it('cannot tick a close task, and nothing is seeded for them', async () => {
    state.can = false;
    state.tables = { closeTasks: [task], views: [] };
    render(<CloseWidget />, { wrapper: wrapper() });
    const box = await screen.findByRole('checkbox', { name: 'Complete Bank Recs' });
    expect(box.disabled).toBe(true);
    expect(api.accountingDashAction).not.toHaveBeenCalled();
  });
  it('an editor still does both', async () => {
    state.tables = { closeTasks: [task], views: [] };
    render(<CloseWidget />, { wrapper: wrapper({ canEdit: true }) });
    await waitFor(() => expect(api.accountingDashAction).toHaveBeenCalledWith('seed'));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Complete Bank Recs' }));
    await waitFor(() => expect(api.accountingDashAction).toHaveBeenCalledWith('close-task', expect.objectContaining({ task_id: 't1', done: true })));
  });
});

describe('what was typed survives leaving the tab', () => {
  it('for the same person only', () => {
    _setIdentity({ email: 'a@example.com', actAs: '', key: 'a@example.com|' });
    const first = renderHook(() => usePeriodDraft('2026-11', '', null));
    act(() => first.result.current.set('Rent is late'));
    first.unmount();
    expect(renderHook(() => usePeriodDraft('2026-11', '', null)).result.current.value).toBe('Rent is late');
    _setIdentity({ email: 'a@example.com', actAs: 's1', key: 'a@example.com|s1' });
    expect(renderHook(() => usePeriodDraft('2026-11', '', null)).result.current.value).toBe('');
    _setIdentity(undefined);
  });
});

it('a prior run only partly loaded is not compared with', () => {
  const L = { months: ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'], accounts: new Map(), pl: new Map(), budget: new Map() };
  expect(breakdownRows(L, '2026-07', '2026-09', 'income').hasPrev).toBe(true);
  expect(breakdownRows({ ...L, months: L.months.slice(1) }, '2026-07', '2026-09', 'income').hasPrev).toBe(false);
  expect(shiftKey('2026-07', 3)).toBe('2026-04');
});
