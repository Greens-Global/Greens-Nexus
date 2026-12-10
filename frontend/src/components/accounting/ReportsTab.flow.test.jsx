import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Accounting > Reports > Flow (Neil, 12/10/2026: "a sankey report option for
// the reports that would best benefit from this"). Pins: the Table / Flow
// switch stands only on the Income Statement, the Statement of Cash Flows and
// Spend by Vendor; Flow draws the report's own figures; a node opens the same
// ledger lines its figure opens in the table; Table brings the table back.

const pnl = {
  org: 'Greens Global',
  generated_at: '2026-09-25',
  sections: [
    { key: 'revenue', label: 'Revenue', total: 1500, accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }, { account_no: '41100', title: 'Parking Income', amount: 500 }] },
    { key: 'expense', label: 'Operating Expenses', total: 400, accounts: [{ account_no: '61000', title: 'Repairs', amount: 400 }] },
  ],
  totals: { gross_profit: 1500, operating_income: 1100, net_income: 1100 },
};

// DateField as a plain box (the house date picker), so a test can type a date.
vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../../api', () => ({
  api: {
    getAccountingLocations: vi.fn(async () => ({ entities: [
      { code: '32000', name: 'Greens Capital', parent_code: null }, { code: '15000', name: 'Greens Escondido', parent_code: null },
    ] })),
    getAccountingPnl: vi.fn(async () => pnl),
    getAccountingBalanceSheet: vi.fn(async () => ({ sections: [], totals: {} })),
    getAccountingCashPosition: vi.fn(async () => ({ accounts: [], total: 0 })),
    getAccountingTrialBalance: vi.fn(async () => ({ rows: [], totals: {} })),
    getAccountingBuckets: vi.fn(async () => ({
      org: 'Greens Global', generated_at: '2026-09-25', labels: {},
      rows: [
        { account_no: '41000', title: 'Rental Income', section: 'revenue', bucket: '2026-08-01', debit: 0, credit: 600 },
        { account_no: '41000', title: 'Rental Income', section: 'revenue', bucket: '2026-09-01', debit: 0, credit: 400 },
        { account_no: '61000', title: 'Repairs', section: 'expense', bucket: '2026-09-01', debit: 250, credit: 0 },
      ],
    })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    getAccountingJournals: vi.fn(async () => ({ available: true, journals: [{ symbol: 'GJ', title: 'General Journal', kind: 'general' }] })),
    getAccountingFluxNotes: vi.fn(async () => ({ notes: [{ accountNo: '41100', note: 'New tenant in suite B.' }] })),
    getAccountingReportBudget: vi.fn(async () => ({ budget_id: 'STD', rows: [] })),
    getAccountingBudget: vi.fn(async () => ({ source: 'none', rows: [] })),
    saveAccountingFluxNote: vi.fn(async (body) => ({ accountNo: body.accountNo, note: body.note, by: 'me', at: '2026-10-02' })),
    saveAccountingFluxReview: vi.fn(async (body) => ({ accountNo: body.accountNo, note: '', closed: body.closed, closedBy: body.closed ? 'me' : '', status: body.closed ? 'closed' : 'answered' })),
    searchAccountingLedger: vi.fn(async () => ({ rows: [], total: 0, facets: {} })),
    getAccountingSavedReports: vi.fn(async () => []),
    saveAccountingReport: vi.fn(async (body) => ({ id: 'r1', ...body, mine: true })),
    updateAccountingSavedReport: vi.fn(async (id, body) => ({ id, ...body })),
    deleteAccountingSavedReport: vi.fn(async () => ({})),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async (prefs) => ({ prefs })),
    getRolesDirectory: vi.fn(async () => []),
    getPeopleDirectory: vi.fn(async () => []),
  },
  withFreshReads: vi.fn((fn) => fn()),
}));
vi.mock('./LedgerSearch', () => ({
  default: ({ drill, term, onBusy, onClose, backLabel }) => {
    onBusy?.(false);
    return (
      <>
        <div data-testid="ledger-search">{drill ? `drill:${drill.account}:${drill.from}:${drill.to}` : `search:${term}`}</div>
        <button type="button" onClick={onClose}>{backLabel || 'Back to Report'}</button>
      </>
    );
  },
}));

import ReportsTab from './ReportsTab';

describe('Reports - Flow view', () => {
  it('draws the income statement as a flow and opens the lines behind a node', async () => {
    render(<ReportsTab report="pnl" />);
    await screen.findByText('Rental Income');
    const flow = screen.getByRole('radio', { name: 'Flow' });
    expect(screen.getByRole('radio', { name: 'Table' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(flow);
    const pic = await screen.findByTestId('report-flow');
    expect(flow).toHaveAttribute('aria-checked', 'true');
    expect(pic.querySelector('svg')).toBeTruthy();
    // The table and its Collapse All step aside.
    expect(screen.queryByTestId('report-box')).toBeNull();
    expect(screen.queryByRole('button', { name: /Collapse All|Expand All/ })).toBeNull();
    // The picture names the account without its number; the number and the
    // exact amount come up on hover.
    expect(pic.textContent).toMatch(/Rental Income/);
    expect(pic.textContent).not.toMatch(/41000/);
    fireEvent.mouseEnter(screen.getByRole('button', { name: /^41000 Rental Income 1,000\.00/ }));
    expect(pic.querySelector('.acct-flow-card').textContent).toMatch(/Rental Income.*Account 41000.*1,000\.00/);
    // Each name is the report's own line and opens its lines.
    fireEvent.click(screen.getByRole('button', { name: /^41000 Rental Income 1,000\.00/ }));
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toMatch(/^drill:41000:/));
  });

  it('brings the table back, and offers no Flow on a balance sheet', async () => {
    render(<ReportsTab report="pnl" />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('radio', { name: 'Flow' }));
    await screen.findByTestId('report-flow');
    fireEvent.click(screen.getByRole('radio', { name: 'Table' }));
    expect(await screen.findByTestId('report-box')).toBeTruthy();
    expect(screen.queryByTestId('report-flow')).toBeNull();
    fireEvent.change(screen.getByLabelText('Report'), { target: { value: 'balance-sheet' } });
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Flow' })).toBeNull());
  });
});
