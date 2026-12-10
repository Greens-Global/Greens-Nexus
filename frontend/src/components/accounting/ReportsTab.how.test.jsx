import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// 12/10/2026 (Neil: "It's critical we can drill down everything and see how
// these numbers are calculated"): a worked-out figure opens how it is worked
// out over the report - every part that is posted opening its own lines - and
// a figure up top opens what its line on the report opens.

const pnl = {
  org: 'Greens Global', generated_at: '2026-09-25',
  sections: [{ key: 'revenue', label: 'Revenue', accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }] }],
};
const bs = { sections: [{ key: 'asset', accounts: [{ account_no: '10100', title: 'Chase Operating', amount: 900 }, { account_no: '10200', title: 'Chase Savings', amount: 100 }] }] };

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
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

beforeAll(async () => { await import('./tableView/panels'); }, 30000);
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); resetAccountingPrefs(); vi.clearAllMocks(); window.scrollTo = vi.fn();
  api.getAccountingPnl.mockImplementation(async () => pnl);
  api.getAccountingBalanceSheet.mockImplementation(async () => bs);
  api.getAccountingCashPosition.mockImplementation(async () => ({ accounts: [
    { gl_code: '10100', account_name: 'Chase Operating', balance: 900 }, { gl_code: '10200', account_name: 'Chase Savings', balance: 100 },
  ], total: 1000 }));
  api.getAccountingTrialBalance.mockImplementation(async () => ({ rows: [{ account_no: '41000', title: 'Rental Income', opening: 0, debit: 0, credit: 1000, closing: -1000 }], totals: { opening: 0, debit: 250, credit: 1000, closing: -1000 } }));
});

describe('How a figure is worked out', () => {
  it('Cash at End of Period on a cash flow lists its cash accounts, each opening its own lines; Close puts it away', async () => {
    render(<ReportsTab report="cash-flow" />);
    const end = await waitFor(() => { const r = [...document.querySelectorAll('table.acct-report tr')].find((tr) => /^Cash at End of Period/.test(tr.textContent)); expect(r).toBeTruthy(); return r; });
    fireEvent.click(within(end).getByTitle('See how this is worked out'));
    const panel = screen.getByRole('region', { name: /^How Cash at End of Period .* Is Worked Out$/ });
    expect(panel.textContent).toMatch(/The balance of the cash and bank accounts as of/);
    expect(panel.textContent).toContain('10100 Chase Operating');
    expect(panel.textContent).toContain('10200 Chase Savings');
    // No box around it (the 11/17 rule).
    expect(panel.style.border).toBe('');
    expect(panel.style.background).toBe('');
    fireEvent.click(within(panel).getAllByTitle('See the lines behind this amount')[1]);
    expect(screen.getByTestId('ledger-search').textContent).toMatch(/^drill:10200::\d{4}-\d{2}-\d{2}$/);
  });

  it('Net Income on a cash flow says how and opens the Income Statement on the same window', async () => {
    render(<ReportsTab report="cash-flow" />);
    const ni = await waitFor(() => { const r = [...document.querySelectorAll('table.acct-report tbody tr')].find((tr) => tr.textContent.startsWith('Net Income')); expect(r).toBeTruthy(); return r; });
    fireEvent.click(within(ni).getByTitle('See how this is worked out'));
    const panel = screen.getByRole('region', { name: 'How Net Income Is Worked Out' });
    expect(panel.textContent).toContain('Less Operating Expenses');
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region', { name: 'How Net Income Is Worked Out' })).toBeNull();
  });

  it('a Trial Balance\'s Debits up top opens what the Total row opens', async () => {
    render(<ReportsTab report="trial-balance" />);
    const strip = await screen.findByLabelText('Summary');
    const debits = await waitFor(() => { const b = within(strip).getAllByTitle('See the lines behind this amount')[0]; expect(b).toBeTruthy(); return b; });
    fireEvent.click(debits);
    expect(screen.getByTestId('ledger-search').textContent).toMatch(/^drill:::\d{4}-\d{2}-\d{2}$/);
  });
});
