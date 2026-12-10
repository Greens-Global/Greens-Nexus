import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { buildLedger, incomeStatement } from '../../../accounting/dashboard/model/ledger';

// Cash on Hand KPI (Oct 7, Neil comment 7): under "Partner Entities Only
// (Non-Controllable)" it showed $0 / "0 entities" because it only ever read
// the controllable cash. It now shows the partner entities' own cash.

let dash;
vi.mock('./DashContext', () => ({ useBooksDown: () => false, useDash: () => dash, RUNWAY_TARGET_MONTHS: 6 }));
vi.mock('./Charts', () => ({ Sparkline: () => null }));
let trend = [];
let recon = { rows: [], isLoading: false };
vi.mock('./hooks', () => ({
  useTrend: () => trend,
  useHoldings: () => ({ holdings: [], mv: 0, isLoading: false }),
  useLoans: () => ({ loans: [] }),
  useCashPlan: () => null,
  usePerf: () => null,
  useRecon: () => recon,
  useRunway: () => ({ fixed: 0, liquid: 0, months: 0 }),
}));
const nav = vi.fn();
vi.mock('./nav', () => ({ useDashNav: () => nav }));
vi.mock('../LinesPanel', () => ({ default: ({ title }) => <div data-testid="lines-panel">{title}</div> }));

import { KpiCashWidget, KpiNiWidget, KpiReconWidget } from './Kpis';
import { peekReconFocus, takeReconFocus } from './reconFocus';

const m = (v) => `$${Math.round(v).toLocaleString('en-US')}`;
const split = (ctlEntities, ncEntities, ncOnly) => {
  const ctl = ctlEntities.reduce((t, e) => t + e.balance, 0);
  const nc = ncEntities.reduce((t, e) => t + e.balance, 0);
  return { ctl, nc, total: ctl + nc, ctlEntities, ncEntities, ncOnly, onHand: ncOnly ? nc : ctl, onHandEntities: ncOnly ? ncEntities : ctlEntities };
};

beforeEach(() => { trend = []; });
afterEach(() => { cleanup(); takeReconFocus(); nav.mockReset(); });

describe('KpiCashWidget', () => {
  it('shows the partner entities\' cash under the non-controllable scope', () => {
    const nc = [{ code: '70000', balance: 250000, is_partner: true }, { code: '71000', balance: 50000, is_partner: true }];
    dash = { m, loading: false, cashSplit: split([], nc, true) };
    trend = [{ ctlCash: 0, ncCash: 200000 }, { ctlCash: 0, ncCash: 300000 }];
    render(<KpiCashWidget />);
    expect(screen.getByText('$300,000')).toBeTruthy();
    expect(screen.getByText(/2 partner entities/)).toBeTruthy();
    expect(screen.queryByText('$0')).toBeNull();
    expect(screen.queryByText(/0 entities/)).toBeNull();
  });

  it('keeps the controllable figure for the consolidated scope', () => {
    dash = { m, loading: false, cashSplit: split([{ code: '12000', balance: 900000 }], [{ code: '70000', balance: 100000, is_partner: true }], false) };
    render(<KpiCashWidget />);
    expect(screen.getByText('$900,000')).toBeTruthy();
    expect(screen.getByText(/\+ \$100,000 non-controllable/)).toBeTruthy();
  });
});

// Neil, 12/10/2026: "It's critical we can drill down everything and see how these
// numbers are calculated" - every headline figure opens how it is worked out.
const L = buildLedger({
  accounts: [{ id: '4000', gl: '4000', name: 'Rental Income', section: 'revenue' }, { id: '6000', gl: '6000', name: 'Payroll Expense', section: 'expense' }, { id: '4300', gl: '4300', name: 'Late Fees', section: 'revenue' }],
  rows: [
    { a: '4000', m: '2026-09', d: 0, c: 9000 }, { a: '4300', m: '2026-09', d: 0, c: 500 }, { a: '6000', m: '2026-09', d: 6000, c: 0 },
    { a: '4000', m: '2026-10', d: 0, c: 10000 }, { a: '6000', m: '2026-10', d: 6000, c: 0 },
  ],
  open: [], from: '2026-09-01', to: '2026-10-31',
});
const base = () => ({
  m, loading: false, isRange: false, ledger: L, lines: incomeStatement(L, '2026-10'), period: '2026-10', fromKey: '2026-10', book: 'all', scope: 'ALL',
  entities: [], ix: { rootOf: (c) => c, byCode: new Map(), isPartner: () => false }, reconAccounts: [], budgetAhead: [],
  cashSplit: split([{ code: 'E1', name: 'Greens One', balance: 900000 }], [], false),
});

describe('headline figures open how they are worked out', () => {
  it('Net Income MTD lists every account and adds up to the figure; its change is against the whole month before', () => {
    dash = base();
    render(<KpiNiWidget />);
    // 4,000 this month against 3,500 in September (Late Fees posted only then): +14.3%.
    expect(screen.getByText('+14.3%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Net income this month/ }));
    expect(screen.getByRole('heading', { name: 'Net Income - Month to Date' })).toBeTruthy();
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('$4,000');
    fireEvent.click(screen.getByRole('button', { name: /^6000 Payroll Expense: \$-6,000/ }));
    return screen.findByTestId('lines-panel').then((p) => expect(p.textContent).toContain('6000 Payroll Expense'));
  });

  it('the change opens this month, last month and the difference', () => {
    dash = base();
    render(<KpiNiWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Net income vs prior month/ }));
    expect(screen.getByRole('heading', { name: 'Net Income vs Prior Month' })).toBeTruthy();
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('+14.3%');
  });

  it('Cash on Hand opens the entities and bank accounts', () => {
    dash = base();
    render(<KpiCashWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Cash on hand/ }));
    expect(screen.getByRole('heading', { name: 'Cash on Hand' })).toBeTruthy();
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('$900,000');
  });

  it('Reconciliations lists the accounts behind the count, and "behind" opens them in Close', () => {
    dash = base();
    recon = {
      rows: [
        { key: 'a', name: 'Operating', type: 'Bank', gl: '1000', status: 'Reconciled', thru: '2026-10-31', book: 5000 },
        { key: 'b', name: 'First Bank', type: 'Mortgage', gl: '', status: 'Behind', thru: null, book: -90000 },
      ],
      reconciled: 1, remaining: 1, behind: 1, isLoading: false,
    };
    render(<KpiReconWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Reconciliations completed/ }));
    expect(screen.getByRole('heading', { name: 'Reconciliations' })).toBeTruthy();
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('1 of 2');
    fireEvent.click(screen.getByRole('button', { name: '1 behind' }));
    expect(peekReconFocus()).toBe('behind');
    expect(nav).toHaveBeenCalledWith('close');
  });
});
