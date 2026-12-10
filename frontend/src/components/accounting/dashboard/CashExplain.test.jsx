import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { buildLedger, incomeStatement } from '../../../accounting/dashboard/model/ledger';
import { cashPlan, SCENARIOS } from '../../../accounting/dashboard/model/cash-plan';

// Dashboard > Cash (Neil, 12/10/2026): a figure opens how it is worked out, each
// part opens the next step down, Back returns, and an account opens its lines.

const L = buildLedger({
  accounts: [
    { id: '1000', gl: '1000', name: 'Operating Bank', section: 'asset', cash: true },
    { id: '4000', gl: '4000', name: 'Rental Income', section: 'revenue' },
    { id: '6000', gl: '6000', name: 'Payroll Expense', section: 'expense' },
  ],
  rows: ['2026-09', '2026-10'].flatMap((m) => [
    { a: '1000', m, d: 4000, c: 0 }, { a: '4000', m, d: 0, c: 10000 }, { a: '6000', m, d: 6000, c: 0 },
  ]),
  open: [{ a: '1000', b: 50000 }], from: '2026-09-01', to: '2026-10-31',
});
const loans = [{ id: 7, lender: 'First Bank', entity_code: 'E1', balance: 500000, monthly_pi: 2000, is_active: true }];
const dash = {
  ledger: L, lines: incomeStatement(L, '2026-10'), period: '2026-10', fromKey: '2026-10', scenarioId: 'base', book: 'all', scope: 'ALL',
  entities: [], ix: { rootOf: (c) => c, byCode: new Map() }, m: (v) => `$${Math.round(v).toLocaleString('en-US')}`, budgetAhead: [],
  cashSplit: { onHand: 58000, ctl: 58000, nc: 0, ncOnly: false, ctlEntities: [{ code: 'E1', name: 'Greens One', balance: 58000 }], ncEntities: [], onHandEntities: [{ code: 'E1', name: 'Greens One', balance: 58000 }] },
  reconAccounts: [{ account_id: 'a', gl_code: '1000', name: 'Operating Bank', entity: 'E1', entity_name: 'Greens One', balance: 58000, kind: 'bank' }],
};
vi.mock('./DashContext', () => ({ useDash: () => dash, useBooksDown: () => false }));
const plan = cashPlan(L, loans, '2026-10', SCENARIOS.base);
vi.mock('./hooks', () => ({ useLoans: () => ({ loans }), useHoldings: () => ({ holdings: [], mv: 0 }), useCashPlan: () => plan }));
vi.mock('../LinesPanel', () => ({ default: ({ title, figure, children, onClose }) => (
  <div data-testid="lines-panel">{children}<h3>{title}</h3><span data-testid="lines-figure">{figure}</span><button type="button" onClick={onClose}>Close Lines</button></div>
) }));

const { useExplain } = await import('./CashExplain');
const { runwayExplain } = await import('./cashExplanations');

function Harness() {
  const [explain, panel] = useExplain();
  return <><button type="button" onClick={() => explain((c) => runwayExplain(c))}>Runway</button>{panel}</>;
}
afterEach(cleanup);

describe('the Cash tab explanation panel', () => {
  it('shows the parts, steps down into one, comes back, and opens an account\'s lines', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByText('Runway'));
    expect(screen.getByRole('heading', { name: 'Liquidity Runway' })).toBeTruthy();
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('8.7 months');   // 58,000 / (6,000 payroll + 35% of the 2,000 payment)

    fireEvent.click(screen.getByRole('button', { name: /^Cash on hand: \$58,000/ }));
    expect(screen.getByRole('heading', { name: 'Cash on Hand' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Liquidity Runway/ }));          // Back names where it goes
    expect(screen.getByRole('heading', { name: 'Liquidity Runway' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^6000 Payroll Expense: \$6,000/ }));
    const lines = await screen.findByTestId('lines-panel');
    expect(lines.textContent).toContain('6000 Payroll Expense');
    expect(screen.getByTestId('lines-figure').textContent).toBe('6000');               // debit less credit
    fireEvent.click(screen.getByRole('button', { name: /Liquidity Runway/ }));
    expect(screen.getByRole('heading', { name: 'Liquidity Runway' })).toBeTruthy();
  });

  it('Escape steps back, then closes', () => {
    render(<Harness />);
    fireEvent.click(screen.getByText('Runway'));
    fireEvent.click(screen.getByRole('button', { name: /^Cash on hand: \$58,000/ }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('heading', { name: 'Liquidity Runway' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('cash-explain')).toBeNull();
  });
});
