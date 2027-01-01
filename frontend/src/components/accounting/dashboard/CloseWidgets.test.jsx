import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

// Account Reconciliations (Oct 7, Neil comment 5): reconciling is an Intacct
// function only - no "Mark reconciled" column or form in Nexus; a mark made
// here before still shows, read-only.

const dash = {
  period: '2026-09', fromKey: '2026-09', book: 'accrual', scope: 'ALL', reconAccounts: [{ gl_code: '11800', kind: 'bank' }],
  m: (v) => `$${Number(v).toFixed(2)}`, ix: { byCode: new Map([['12000', { name: 'Greens Global, Inc.' }]]) }, act: vi.fn(), invalidate: vi.fn(),
};
vi.mock('./DashContext', () => ({ useBooksDown: () => false, useDash: () => dash }));
const RECON = {
  rows: [
    { key: 'gl:1@12000', type: 'Bank', name: 'Operating Checking', ref: 'Greens Global', entityCode: '12000', gl: '1010', thru: null, book: 1200, stmt: 1200, diff: 0, status: 'Behind', source: null, mark: null, nc: false },
    { key: 'gl:2@12000', type: 'Bank', name: 'Payroll Account', ref: 'Greens Global', entityCode: '12000', gl: '1020', thru: '2026-09-30', book: 500, stmt: 500, diff: 0, status: 'Reconciled', source: 'mark', mark: { marked_by: 'Charmi Desai', marked_at: '2026-10-01T15:00:00Z' }, nc: false },
    { key: 'gl:3@12000', type: 'Credit Card', name: 'Amex 1001', ref: 'Greens Global', entityCode: '12000', gl: '21500', thru: null, book: -350, stmt: -350, diff: 0, status: 'Behind', source: null, mark: null, nc: false },
    { key: 'loan:1', type: 'Mortgage', name: 'Wells Fargo Mortgage', ref: 'Greens Global', entityCode: '12000', gl: '', thru: null, book: -90000, stmt: -90000, diff: 0, status: 'Behind', source: null, mark: null, nc: false },
    { key: 'holding:Schwab', type: 'Investment', name: 'Schwab Brokerage', ref: 'SWVXX', entityCode: '12000', gl: '11800', thru: null, book: 2500, stmt: 2500, diff: 0, status: 'Behind', source: null, mark: null, nc: false },
    { key: 'holding:Fidelity', type: 'Investment', name: 'Fidelity Holdings', ref: 'FXAIX', entityCode: '12000', gl: '14000', thru: null, book: 800, stmt: 800, diff: 0, status: 'Behind', source: null, mark: null, nc: false },
  ],
  reconciled: 1, remaining: 1, isLoading: false,
};
vi.mock('./hooks', () => ({
  // The figures' "how is this worked out" panel (CashExplain.jsx) reads these.
  useLoans: () => ({ loans: [] }), useHoldings: () => ({ holdings: [], mv: 0 }), useCashPlan: () => null,
  useRecon: () => RECON,
  useActivity: () => ({ rows: [], isLoading: false }),
  useCloseState: () => ({ state: null, isLoading: true }),
  useDeadlines: () => ({ items: [], isLoading: false }),
  useFlux: () => FLUX,
  useIntercompany: () => ({ rows: IC, isLoading: false }),
}));
let IC = [];
let FLUX = { rows: [], hasPrior: false };
vi.mock('./closeViews', () => ({ TaskViewSwitch: () => null, useCloseViews: () => ({}) }));
vi.mock('../drill', () => ({ requestReportDrill: vi.fn() }));
vi.mock('../../../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: (_m, _role, lvl) => lvl === 'editor' }) }));
// The panel has its own tests (ReconPanel.test.jsx); here, what it is opened with.
vi.mock('./ReconPanel', () => ({ default: (p) => <div data-testid="recon-panel">{p.row.name}|{p.fullLink || 'no-link'}|{p.entityName}|{String(p.canEdit)}|{String(p.canManage)}</div> }));

import { ActivityWidget, FluxWidget, IcWidget, LastReconciled, ReconWidget, activityLink, reconColumns } from './CloseWidgets';
import { requestReportDrill } from '../drill';

describe('ReconWidget', () => {
  it('has no Mark Reconciled column or button', () => {
    const { container } = render(<ReconWidget />);
    expect(screen.queryByRole('button', { name: /mark reconciled/i })).toBeNull();
    expect(screen.queryByText(/mark reconciled/i)).toBeNull();
    const heads = [...container.querySelectorAll('thead th')].map((th) => th.textContent);
    expect(heads).toEqual(['Account', 'Entity', 'Last Reconciled', 'Reconciled Balance', 'Current Balance', 'Difference', 'Status']);
    // The group heading row spans every column.
    const group = container.querySelector('tbody td[colspan]');
    expect(group?.getAttribute('colspan')).toBe('7');
    expect(container.querySelector('form')).toBeNull();
  });

  it('spans one column fewer when compact (no Entity column)', () => {
    const { container } = render(<ReconWidget compact />);
    expect(container.querySelectorAll('thead th')).toHaveLength(6);
    expect(container.querySelector('tbody td[colspan]')?.getAttribute('colspan')).toBe('6');
  });

  it('still shows an earlier Nexus mark, read-only', () => {
    render(<ReconWidget />);
    expect(screen.getByText(/Charmi Desai/)).toBeTruthy();
  });

  // Oct 27 (Charmi, item 08): every account name opens the right-side panel; the
  // panel's full-page link is the account's activity report, already filtered
  // (Oct 22, item 07) - none for a mortgage or a holding on a non-bank account.
  it('opens every account in the side panel, with its activity report as the full page', () => {
    const nav = vi.fn();
    render(<ReconWidget onNavigate={nav} />);
    const panel = () => screen.getByTestId('recon-panel').textContent;
    fireEvent.click(screen.getByRole('button', { name: 'Operating Checking' }));
    expect(panel()).toBe('Operating Checking|rpt-bank-activity:1010:12000:2026-09-01:2026-09-30|Greens Global, Inc.|true|false');
    fireEvent.click(screen.getByRole('button', { name: 'Amex 1001' }));
    expect(panel()).toBe('Amex 1001|rpt-card-activity:21500:12000:2026-09-01:2026-09-30|Greens Global, Inc.|true|false');
    fireEvent.click(screen.getByRole('button', { name: 'Schwab Brokerage' }));
    expect(panel()).toContain('rpt-bank-activity:11800:12000:2026-09-01:2026-09-30');
    fireEvent.click(screen.getByRole('button', { name: 'Wells Fargo Mortgage' }));
    expect(panel()).toContain('Wells Fargo Mortgage|no-link');
    fireEvent.click(screen.getByRole('button', { name: 'Fidelity Holdings' }));
    expect(panel()).toContain('|no-link|');
    expect(nav).not.toHaveBeenCalled();
  });

  it('opens the panel on the Close tab too (no navigator)', () => {
    render(<ReconWidget />);
    fireEvent.click(screen.getByRole('button', { name: 'Payroll Account' }));
    expect(screen.getByTestId('recon-panel').textContent).toContain('Payroll Account|no-link');
  });

  // Oct 27 (Charmi, item 10): dates MM/DD/YYYY; no Intacct record is said, not "Never".
  it('reads dates as MM/DD/YYYY and says when there is no Intacct bank record', () => {
    const { container } = render(<ReconWidget />);
    expect(container.textContent).toContain('through 09/30/2026');
    expect(screen.getByText('09/30/2026')).toBeTruthy();
    expect(container.textContent).not.toMatch(/Sep 30, 2026/);
    // Operating Checking: a ledger cash account with no Intacct record and no mark.
    expect(screen.getAllByText('No Intacct bank record').length).toBeGreaterThanOrEqual(2);
    // A mortgage with nothing yet still reads "Never".
    expect(screen.getAllByText('Never').length).toBeGreaterThanOrEqual(1);
  });

  // Neil, 12/21/2026: the record exists, under another entity - named with its
  // date, still not reconciled here, and the same words in the filter and export.
  it('names the entity that keeps the Intacct record', () => {
    const row = { key: 'gl:9@65000', type: 'Bank', name: 'GG 7546', thru: null, source: null, mark: null, status: 'Behind',
      intacctOther: 'GG Inc Exp Chkg 7546', intacctOtherEntity: 'Greens Global, Inc.', intacctOtherThru: '2026-11-30' };
    const { container } = render(<LastReconciled r={row} />);
    expect(container.textContent).toBe('Kept Under Greens Global, Inc.Reconciled 11/30/2026 · GG Inc Exp Chkg 7546');
    const last = reconColumns(() => '').find((c) => c.key === 'last');
    expect(last.text(row)).toBe('Kept Under Greens Global, Inc.');
    expect(last.text({ ...row, intacctOther: '' })).toBe('No Intacct bank record');
  });

  it('carries the dashboard months, the Cash book and a one-entity scope', () => {
    expect(activityLink({ type: 'Bank', gl: '1010', entityCode: '' }, { period: '2026-09', fromKey: '2026-07', book: 'cash', scope: '32000' }))
      .toBe('rpt-bank-activity:1010:32000:2026-07-01:2026-09-30:cash');
    expect(activityLink({ type: 'Bank', gl: '1010', entityCode: '' }, { period: '2026-09', fromKey: '2026-09', book: 'all', scope: 'CTL' }))
      .toBe('rpt-bank-activity:1010::2026-09-01:2026-09-30');
  });

  it('activity empty state no longer mentions marking an account', () => {
    render(<ActivityWidget />);
    expect(screen.queryByText(/mark an account/i)).toBeNull();
  });
});

// 12/08/2026 (Neil): every column sorts and filters like the other Accounting
// tables, the entity is never cut off, a group folds, Export takes what is shown.
describe('ReconWidget - sort, filter, entity, groups', () => {
  const accountNames = (container) => [...container.querySelectorAll('tbody tr:not(.acct-recon-group) td:first-child button')].map((b) => b.textContent);

  it('has a search box under every heading', () => {
    const { container } = render(<ReconWidget />);
    const boxes = container.querySelectorAll('thead tr.acct-filter-row td');
    expect(boxes).toHaveLength(7);
    // Text columns take words; amount columns an operator and a figure.
    expect(screen.getByLabelText('Filter Account')).toBeTruthy();
    expect(screen.getByLabelText('Filter Entity')).toBeTruthy();
    expect(screen.getByLabelText('Filter Last Reconciled')).toBeTruthy();
    expect(screen.getByLabelText('Filter Status')).toBeTruthy();
    for (const td of [...boxes].slice(3, 6)) expect(td.querySelector('select')).toBeTruthy();
  });

  it('filters within a column, says how many show, and clears', () => {
    const { container } = render(<ReconWidget />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Status' }), { target: { value: 'reconciled' } });
    expect(accountNames(container)).toEqual(['Payroll Account']);
    expect(container.textContent).toContain('showing 1 of 6');
    // The GL number is searched too.
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Status' }), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Filter Account'), { target: { value: '21500' } });
    expect(accountNames(container)).toEqual(['Amex 1001']);
    // Nothing matches: the words and a way back.
    fireEvent.change(screen.getByLabelText('Filter Account'), { target: { value: 'zzz' } });
    expect(screen.getByText(/No accounts match these filters/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Clear/ })[0]);
    expect(accountNames(container)).toHaveLength(6);
  });

  it('hides a group the filters leave empty', () => {
    const { container } = render(<ReconWidget />);
    fireEvent.change(screen.getByLabelText('Filter Account'), { target: { value: 'amex' } });
    const groups = [...container.querySelectorAll('tr.acct-recon-group')].map((tr) => tr.textContent);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatch(/Credit Card Accounts/);
  });

  it('sorts Status by how urgent it is, not by its letters', () => {
    const cols = reconColumns(() => '');
    const status = cols.find((c) => c.key === 'status');
    const order = ['Reconciled', 'In progress', 'Behind', 'Difference'].sort((a, b) => status.sortBy({ status: a }) - status.sortBy({ status: b }));
    expect(order).toEqual(['Difference', 'Behind', 'In progress', 'Reconciled']);
  });

  it('every heading opens the column menu (sort and filter)', () => {
    const { container } = render(<ReconWidget />);
    const menus = container.querySelectorAll('thead th button.acct-vh-label');
    expect(menus).toHaveLength(7);
    expect(container.querySelectorAll('thead th button.acct-vh-drop')).toHaveLength(7);
  });

  it('shows the state as words, never a pill', () => {
    const { container } = render(<ReconWidget />);
    expect(screen.getAllByText('Behind').length).toBeGreaterThan(0);
    expect(container.querySelector('tbody .nx-chip, tbody [class*="chip"]')).toBeNull();
  });

  it('puts the entity under the account name when there is no Entity column', () => {
    const { container } = render(<ReconWidget compact />);
    const first = container.querySelector('tbody tr:not(.acct-recon-group) td:first-child');
    expect(first.textContent).toContain('Greens Global, Inc.');
    // The Account box finds the entity there.
    fireEvent.change(screen.getByLabelText('Filter Account'), { target: { value: 'greens global inc' } });
    expect(accountNames(container)).toHaveLength(6);
  });

  it('wraps the entity rather than cutting it off', () => {
    const { container } = render(<ReconWidget />);
    const td = container.querySelector('tbody tr:not(.acct-recon-group) td:nth-child(2)');
    expect(td.textContent).toBe('Greens Global, Inc.');
    expect(td.style.whiteSpace).toBe('normal');
    expect(td.style.textOverflow).toBe('');
    expect(td.style.overflow).toBe('');
  });

  it('folds a group away and back', () => {
    const { container } = render(<ReconWidget />);
    fireEvent.click(screen.getByRole('button', { name: /Bank Accounts/ }));
    expect(accountNames(container)).not.toContain('Operating Checking');
    fireEvent.click(screen.getByRole('button', { name: /Bank Accounts/ }));
    expect(accountNames(container)).toContain('Operating Checking');
  });

  it('exports the type, account and GL as their own columns', () => {
    const cols = reconColumns((r) => r.ref);
    const acct = cols.find((c) => c.key === 'account');
    expect(acct.exportAs.map((x) => x.label)).toEqual(['Type', 'Account', 'GL / Reference']);
    expect(acct.exportAs.map((x) => x.get(RECON.rows[0]))).toEqual(['Bank', 'Operating Checking', '1010']);
  });
});

// 12/10/2026 (Neil: "It's critical we can drill down everything and see how
// these numbers are calculated").
describe('Close tab drill-downs', () => {
  it('a Current Balance opens Reports on the dashboard\'s book', () => {
    dash.book = 'all';
    render(<ReconWidget />);
    fireEvent.click(screen.getByRole('button', { name: '$1200.00' }));
    expect(requestReportDrill).toHaveBeenCalledWith(expect.objectContaining({ account: '1010', from: '', to: '2026-09-30', entity: '12000', book: 'both' }));
    dash.book = 'accrual';
  });

  it('a Reconciled Balance opens where it came from', () => {
    render(<ReconWidget />);
    fireEvent.click(screen.getByRole('button', { name: /Payroll Account reconciled balance/ }));
    expect(screen.getByTestId('cash-explain').textContent).toMatch(/marked reconciled in Nexus by Charmi Desai/);
  });

  it('an intercompany pair and its gap open both sides', () => {
    IC = [{ id: 1, from_code: '12000', to_code: '99', to_name: 'Ninety', from_lines: [], to_lines: [], due_from: 5000, due_to: 4200, matched: false, difference: 800 },
      { id: 2, from_code: '12000', to_code: '98', from_lines: [], to_lines: [], due_from: 10, due_to: 10, matched: true, difference: 0 }];
    render(<IcWidget />);
    expect(screen.getByText(/^Off/)).toBeTruthy();
    expect(screen.getByText('1 of 2 out of balance')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'See All 2 Balances' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /difference: see how/ }));
    expect(screen.getByTestId('cash-explain').textContent).toMatch(/Due from 99, on Greens Global, Inc\.'s books/);
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('$800.00');
    IC = [];
  });

  it('a flux percent opens the change over the prior balance', () => {
    FLUX = { hasPrior: true, rows: [{ id: 'a', gl: '1200', name: 'Receivables', section: 'asset', balance: 160000, prior: 100000, change: 60000, changePct: 0.6 }] };
    render(<FluxWidget />);
    fireEvent.click(screen.getByRole('button', { name: /1200 Receivables change/ }));
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('60%');
    FLUX = { rows: [], hasPrior: false };
  });
});
