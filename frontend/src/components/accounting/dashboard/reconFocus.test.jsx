import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

// Neil, 12/10/2026: "92 accounts behind on reconciliation" opened the Close
// checklist, and Reconciliations then said "100 remaining". The link now
// lands on the accounts behind, and the line says how the remaining split.

const dash = {
  period: '2026-11', fromKey: '2026-11', book: 'accrual', scope: 'ALL', reconAccounts: [],
  m: (v) => `$${Number(v).toFixed(2)}`, ix: { byCode: new Map() }, act: vi.fn(), invalidate: vi.fn(),
};
vi.mock('./DashContext', () => ({ useBooksDown: () => false, useDash: () => dash }));
const row = (i, status) => ({ key: `gl:${i}@1`, type: 'Bank', name: `Account ${i}`, ref: '', entityCode: '', gl: String(1000 + i), thru: null, book: 1, stmt: 1, diff: 0, status, source: null, mark: null, nc: false });
const ROWS = [row(1, 'Behind'), row(2, 'Difference'), row(3, 'In progress'), row(4, 'Reconciled'), row(5, 'Behind')];
vi.mock('./hooks', () => ({
  // The figures' "how is this worked out" panel (CashExplain.jsx) reads these.
  useLoans: () => ({ loans: [] }), useHoldings: () => ({ holdings: [], mv: 0 }), useCashPlan: () => null,
  useRecon: () => ({ rows: ROWS, reconciled: 1, remaining: 4, isLoading: false }),
  useActivity: () => ({ rows: [], isLoading: false }),
  useCloseState: () => ({ state: null, isLoading: true }),
  useDeadlines: () => ({ items: [], isLoading: false }),
  useFlux: () => ({ rows: [], hasPrior: false }),
  useIntercompany: () => ({ rows: [], isLoading: false }),
}));
vi.mock('./closeViews', () => ({ TaskViewSwitch: () => null, useCloseViews: () => ({}) }));
vi.mock('../drill', () => ({ requestReportDrill: vi.fn() }));
vi.mock('../../../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: () => false }) }));
vi.mock('./ReconPanel', () => ({ default: () => null }));

import { ReconWidget } from './CloseWidgets';
import { peekReconFocus, remainingParts, requestReconFocus, takeReconFocus } from './reconFocus';

afterEach(() => { cleanup(); takeReconFocus(); });

const names = () => ROWS.map((r) => r.name).filter((n) => screen.queryByText(n));

describe('reconciliations behind', () => {
  it('splits what remains the way the Overview counts behind', () => {
    expect(remainingParts(ROWS)).toEqual({ remaining: 4, behind: 3, inProgress: 1 });
  });

  it('lands showing only the accounts behind, once', () => {
    requestReconFocus('behind');
    expect(peekReconFocus()).toBe('behind');
    render(<ReconWidget />);
    expect(names()).toEqual(['Account 1', 'Account 2', 'Account 5']);
    expect(screen.getByTestId('recon-behind-only').textContent).toMatch(/showing the 3 accounts behind/);
    expect(peekReconFocus()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show All' }));
    expect(names()).toHaveLength(5);
  });

  it('opens on every account otherwise, and "N behind" narrows to them', () => {
    render(<ReconWidget />);
    expect(names()).toHaveLength(5);
    expect(screen.getByText(/4 remaining/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '3 behind' }));
    expect(names()).toEqual(['Account 1', 'Account 2', 'Account 5']);
  });
});
