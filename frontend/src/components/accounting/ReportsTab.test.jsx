import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Render-smoke for Accounting -> Reports.
//   Sep 25 morning (Neil): code and name on one line, sections fold on click,
//   every amount drills, a drill requested from another tab opens its lines.
//   Sep 25 call (Neil, Charmi): every control is a dropdown on one row, there
//   is no Refresh and no chip row, the book is Accrual / Cash / both, the
//   custom dates are not capped by each other, the search shows it is
//   working, and Memorize keeps the view.
//   Sep 29 (Visesh): the row has the accounting app's filters - the period
//   stepper, Columns, accounts, Customize, full screen - and the figures line
//   sits above the statement.
//   Sep 30 (call of 09/29): Dimensions is Filters with Department inside,
//   entities read in number order without the historical ones, the filters in
//   force are chips with an X, zero balances hide until Show is ticked, and
//   Export is one menu (Excel, CSV, PDF).

const pnl = {
  org: 'Greens Global',
  generated_at: '2026-09-25',
  sections: [
    { key: 'revenue', label: 'Revenue', total: 1500, accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }, { account_no: '41100', title: 'Parking Income', amount: 500 }] },
    { key: 'expense', label: 'Operating Expenses', total: 400, accounts: [{ account_no: '61000', title: 'Repairs', amount: 400 }] },
  ],
  totals: { gross_profit: 1500, operating_income: 1100, net_income: 1100 },
};
const cash = { ...pnl, sections: [{ ...pnl.sections[0], total: 1200, accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1200 }] }, pnl.sections[1]] };

// DateField as a plain box (the house date picker, 11/11/2026 picture 11), so a test can type a date.
vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../../api', () => ({
  api: {
    getAccountingLocations: vi.fn(async () => ({ entities: [
      { code: '32000', name: 'Greens Capital', parent_code: null }, { code: '15000', name: 'Greens Escondido', parent_code: null },
      { code: 'H15001', name: '(H) Old Escondido', parent_code: '15000' }, { code: '15020', name: 'Escondido North', parent_code: '15000' },
    ] })),
    getAccountingPnl: vi.fn(async (from, to, location, dims, book) => (book === 'cash' ? cash : pnl)),
    getAccountingBalanceSheet: vi.fn(async () => ({ sections: [], totals: {} })),
    getAccountingCashPosition: vi.fn(async () => ({ accounts: [], total: 0 })),
    getAccountingTrialBalance: vi.fn(async () => ({ rows: [], totals: {} })),
    getAccountingBuckets: vi.fn(async ({ by }) => (by === 'employee'
      ? {
        org: 'Greens Global', generated_at: '2026-09-25', labels: { E1: 'Amy Bolanos', E2: 'Ashley Vizcarra', E3: 'Someone Else' },
        rows: [
          { account_no: '61000', title: 'Repairs', section: 'expense', bucket: 'E1', debit: 100, credit: 0 },
          { account_no: '61000', title: 'Repairs', section: 'expense', bucket: 'E2', debit: 250, credit: 0 },
          { account_no: '61000', title: 'Repairs', section: 'expense', bucket: 'E3', debit: 999, credit: 0 },
        ],
      }
      : {
        org: 'Greens Global', generated_at: '2026-09-25', labels: {},
        rows: [
          { account_no: '41000', title: 'Rental Income', section: 'revenue', bucket: '2026-08-01', debit: 0, credit: 600 },
          { account_no: '41000', title: 'Rental Income', section: 'revenue', bucket: '2026-09-01', debit: 0, credit: 400 },
          { account_no: '61000', title: 'Repairs', section: 'expense', bucket: '2026-09-01', debit: 250, credit: 0 },
        ],
      })),
    getAccountingDimensionValues: vi.fn(async (kind) => (kind === 'department'
      ? { values: [{ code: '9100', name: 'Property Management' }, { code: '9500', name: 'Old Division (H)' }] }
      : kind === 'employee'
        ? { values: [{ code: 'E1', name: 'Amy Bolanos' }, { code: 'E2', name: 'Ashley Vizcarra' }] }
        : { values: [{ code: 'C-1', name: 'Valley Center' }, { code: 'C-2', name: 'Old Program (H)' }] })),
    getAccountingJournals: vi.fn(async () => ({ available: true, journals: [
      { symbol: 'GJ', title: 'General Journal', kind: 'general' }, { symbol: 'APJ', title: 'Accounts Payable', kind: 'ap' },
      { symbol: 'ARJ', title: 'Accounts Receivable', kind: 'ar' }, { symbol: 'STAT', title: 'Units', kind: 'statistical' },
    ] })),
    getAccountingFluxNotes: vi.fn(async () => ({ notes: [{ accountNo: '41100', note: 'New tenant in suite B.' }] })),
    getAccountingReportBudget: vi.fn(async () => ({ budget_id: 'STD', rows: [{ account_no: '61000', title: 'Repairs', section: 'expense', month: '2026-01', amount: 300 }] })),
    getAccountingBudget: vi.fn(async () => ({ source: 'none', rows: [] })),
    saveAccountingFluxNote: vi.fn(async (body) => ({ accountNo: body.accountNo, note: body.note, by: 'me', at: '2026-10-02' })),
    saveAccountingFluxReview: vi.fn(async (body) => ({ accountNo: body.accountNo, note: 'Roof repair last year, one-time.', closed: body.closed, closedBy: body.closed ? 'me' : '', status: body.closed ? 'closed' : 'answered' })),
    egnyteFolder: vi.fn(async (path) => ({ path, folders: [{ name: '2026', path: `${path}/2026` }, { name: 'Lenders', path: `${path}/Lenders` }], files: [] })),
    egnyteCreateFolder: vi.fn(async (path) => ({ path })),
    egnyteUpload: vi.fn(async (folder, file) => ({ path: `${folder}/${file.name}`, webUrl: 'https://greens.egnyte.com/navigate/file/abc' })),
    searchAccountingLedger: vi.fn(async () => ({ rows: [], total: 0, facets: {} })),
    getAccountingSavedReports: vi.fn(async () => []),
    saveAccountingReport: vi.fn(async (body) => ({ id: 'r1', ...body, mine: true })),
    updateAccountingSavedReport: vi.fn(async (id, body) => ({ id, ...body })),
    shareAccountingReport: vi.fn(async (body) => ({ report: { id: 'r7', name: body.name }, recipient: body.recipient })),
    emailAccountingReport: vi.fn(async () => ({ ok: true, to: ['lender@bank.com'], from: 'me@greensglobal.com' })),
    deleteAccountingSavedReport: vi.fn(async () => ({})),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async (prefs) => ({ prefs })),
    getRolesDirectory: vi.fn(async () => []),
    getPeopleDirectory: vi.fn(async () => [{ email: 'urmi.gor@greensglobal.com', name: 'Urmi Gor' }]),
  },
  withFreshReads: vi.fn((fn) => fn()),
}));
const LINES_TABLE = {
  title: 'Ledger Lines - 61000 Repairs', period: '01-01-2026 - 08-31-2026', subtitle: 'All Entities',
  columns: [{ label: 'Date', width: 96 }, { label: 'Debit', num: true, width: 118 }], rows: [['08/19/2026', 22.46]], totals: ['Totals - 1 lines', 22.46],
};
vi.mock('./LedgerSearch', async () => {
  const { useEffect } = await import('react');
  function LedgerSearchMock({ drill, term, onBusy, onExport, initialEntry, onClose, backLabel }) {
    onBusy?.(false);
    // The real grid hands the report's Export menu a builder for its lines.
    useEffect(() => { onExport?.({ build: async () => LINES_TABLE, lines: 1, name: 'Ledger Lines - 61000 Repairs', title: 'Ledger Lines - 61000 Repairs' }); return () => onExport?.(null); }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return (
      <>
        <div data-testid="ledger-search" data-from={drill?.from} data-drill-dims={JSON.stringify(drill?.dims || null)} data-party={drill?.party?.code || ''} data-entry={initialEntry?.id || ''}>{drill ? `drill:${drill.account}:${drill.to}:${drill.book}` : `search:${term}`}</div>
        <button type="button" onClick={onClose}>{backLabel || 'Back to Report'}</button>
      </>
    );
  }
  return { default: LedgerSearchMock };
});
// Save to Files browses with the Files screen's own browser; here, a stand-in that picks Lenders.
vi.mock('../../egnyte/EgnyteFolderPick', () => ({
  default: ({ startPath, showTree, onPick }) => (
    <div role="dialog" aria-label="Files Picker" data-start={startPath} data-tree={String(!!showTree)}>
      <button type="button" onClick={() => onPick('/Shared/Accounting/Reports/Lenders')}>Use This Folder</button>
    </div>
  ),
}));

import ReportsTab from './ReportsTab';
import { api, withFreshReads } from '../../api';
import { requestReportDrill, requestLedgerSearch, requestStatement } from './drill';
import { resetAccountingPrefs } from './prefs';
import { resetRefreshForTests } from '../../lib/refreshState';

beforeEach(() => { localStorage.clear(); resetAccountingPrefs(); vi.clearAllMocks(); window.scrollTo = vi.fn(); });

describe('ReportsTab statement table', () => {
  it('puts the GL code and the name on one line, folds a section, drills from an amount', async () => {
    render(<ReportsTab />);
    const cell = await screen.findByText('Rental Income');
    const label = cell.closest('td');
    expect(label.className).toContain('acct-label');
    expect(within(label).getByText('41000').className).toContain('acct-code');
    // Compact by default, dense rows; the choice sits behind Customize.
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    expect(screen.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));

    // Fold Revenue: its accounts disappear, the total stays, the count shows.
    fireEvent.click(screen.getByRole('button', { name: 'Fold Revenue' }));
    expect(screen.queryByText('Rental Income')).toBeNull();
    expect(screen.queryByText('Parking Income')).toBeNull();
    expect(screen.getAllByText('1,500.00').length).toBeGreaterThan(0);
    expect(screen.getByText('Expand All')).toBeTruthy();
    fireEvent.click(screen.getByText('Expand All'));
    expect(screen.getByText('Rental Income')).toBeTruthy();

    // Every account amount is a drill button.
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: '400.00' }));
    expect(screen.getByTestId('ledger-search').textContent).toContain('drill:61000');
  });

  it('narrows the statement with the contains boxes under the headings (Charmi, 10/02)', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Filter Account'), { target: { value: 'repa' } });
    expect(screen.getByText('Repairs')).toBeTruthy();
    expect(screen.queryByText('Rental Income')).toBeNull();
    expect(screen.getByText(/Filtered to 1 row\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear Column Filters' }));
    expect(screen.getByText('Rental Income')).toBeTruthy();
  });

  it('drills from every figure - a section total, Net Income - into the period with no account (Charmi, 10/02)', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    // The Revenue heading's total opens every line of the period.
    fireEvent.click(within(screen.getByRole('button', { name: 'Fold Revenue' }).closest('tr')).getByRole('button', { name: '1,500.00' }));
    expect(screen.getByTestId('ledger-search').textContent).toMatch(/^drill::/);
  });

  it('opens the drill a widget on another tab asked for', async () => {
    requestReportDrill({ account: '11452', accountName: 'GC Chase Chkg', from: '', to: '2026-08-31', entity: '32000' });
    render(<ReportsTab />);
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('drill:11452:2026-08-31:accrual'));
  });

  it('opens the search the dashboard\'s Find a Transaction tile handed over, with the tapped entry on top', async () => {
    // Parked before Reports mounts (the tile lives on the dashboard).
    requestLedgerSearch({ q: 'sunbelt 2840', entryId: 'e1', entryNo: 'IA-1293173' });
    render(<ReportsTab />);
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('search:sunbelt 2840'));
    expect(screen.getByTestId('ledger-search').dataset.entry).toBe('e1');
    expect(screen.getByLabelText('Search the ledger').value).toBe('sunbelt 2840');
    // Already on screen: the event alone carries the next one, words only.
    requestLedgerSearch({ q: 'amazon' });
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('search:amazon'));
    expect(screen.getByTestId('ledger-search').dataset.entry).toBe('');
  });
});

describe('Cross-tab drill with filters (Oct 7)', () => {
  it('carries a party and the report filters from another tab into the lines', async () => {
    requestReportDrill({ accountName: 'Rent', from: '2026-01-01', to: '2026-01-31', entity: '32000', party: { kind: 'customer', code: 'C1', name: 'Tenant One' }, dims: { departments: ['9500'], journals: ['ARJ'] } });
    render(<ReportsTab />);
    await waitFor(() => expect(screen.getByTestId('ledger-search').dataset.party).toBe('C1'));
    expect(JSON.parse(screen.getByTestId('ledger-search').dataset.drillDims)).toEqual({ departments: ['9500'], journals: ['ARJ'] });
  });
});

// 11/11/2026 (item 4): the dashboard's YTD totals open the Income Statement
// itself on their window and entities - not a pile of lines.
describe('A statement sent from the dashboard (11/11/2026)', () => {
  it('runs the Income Statement on the window and entities, with no lines open', async () => {
    requestStatement({ entities: ['15000'], from: '2026-01-01', to: '2026-08-31', book: 'cash' });
    render(<ReportsTab />);
    await waitFor(() => expect(api.getAccountingPnl).toHaveBeenLastCalledWith('2026-01-01', '2026-08-31', '15000', null, 'cash'));
    expect(screen.queryByTestId('ledger-search')?.textContent || '').not.toMatch(/^drill:/);
  });
});

// Call of 10/27 with Charmi, item 17: a total sent from another screen has no
// account - it used to be dropped as an empty search; several entities travel.
describe('Cross-tab drill of a total (10/27, item 17)', () => {
  it('opens every line of the window, on the entities sent', async () => {
    requestReportDrill({ account: '', accountName: 'Actual', from: '2026-01-01', to: '2026-02-28', book: 'accrual', entities: ['13000', '15000'], department: '9100' });
    render(<ReportsTab />);
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('drill::2026-02-28:accrual'));
    expect(screen.getByTestId('ledger-search').dataset.from).toBe('2026-01-01');
  });
});

// Accounting call 10/23, item 07: lines opened from a vendor's record go Back
// to Vendors & Customers, not to the Income Statement.
describe('Back to the screen the lines came from (10/23)', () => {
  it('names that screen on Back and returns to it', async () => {
    const went = [];
    const onNav = (e) => went.push(e.detail);
    window.addEventListener('nexus:navigate', onNav);
    try {
      requestReportDrill({ from: '', to: '2026-10-23', party: { kind: 'vendor', code: 'V05212', name: '104 Ave Barcelona' }, back: { label: 'Back to Vendors', sub: 'partners' } });
      render(<ReportsTab />);
      await waitFor(() => expect(screen.getByTestId('ledger-search').dataset.party).toBe('V05212'));
      went.length = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Back to Vendors' }));
      expect(went).toEqual([{ view: 'accounting', sub: 'partners' }]);
      expect(screen.queryByTestId('ledger-search')).toBeNull();
    } finally {
      window.removeEventListener('nexus:navigate', onNav);
    }
  });

  it('keeps Back to Report for a drill from the report itself', async () => {
    requestReportDrill({ account: '11452', accountName: 'GC Chase Chkg', from: '', to: '2026-08-31', entity: '32000' });
    render(<ReportsTab />);
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('drill:11452:2026-08-31:accrual'));
    expect(screen.getByRole('button', { name: 'Back to Report' })).toBeTruthy();
  });
});

describe('ReportsTab controls', () => {
  it('is one row of dropdowns: report by name, no chips, one Refresh', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const report = screen.getByLabelText('Report');
    expect(report.tagName).toBe('SELECT');
    expect([...report.options].map((o) => o.textContent)).toEqual(['Income Statement', 'Balance Sheet', 'Trial Balance', 'General Ledger', 'Credit Card Activity', 'Bank Activity', 'Cash Position', 'Flux Analysis', 'Statement of Cash Flows', 'Budget vs. Actual', 'Spend by Vendor', 'Schedule C (Draft)',
      // 11/19/2026 (Charmi): the rest of the tax forms.
      'Schedule E (Draft)', 'Form 1065 (Draft)', 'Form 1065 Schedule L (Draft)', 'Form 1120 (Draft)', 'Form 1120 Schedule L (Draft)', 'CA Form 568 (Draft)', 'Form 1040 (Draft)']);
    expect(screen.queryByText('Profit & Loss')).toBeNull();
    // 09/25: the report reloads by itself on every change, so no Refresh button stood here. 10/23 gave each table its
    // own re-read (Sync); step 2 of the 12/06/2026 plan names that one button Refresh on every screen.
    expect(screen.getAllByRole('button', { name: /refresh/i })).toHaveLength(1);
    expect(screen.queryByText(/add filter/i)).toBeNull();
    expect(screen.getByRole('heading', { name: 'Income Statement (Accrual Book)' })).toBeTruthy();
  });

  it('opens the statement picked in the Reporting menu and tells the menu when another is picked here (Oct 14)', async () => {
    const onReportChange = vi.fn();
    const { rerender } = render(<ReportsTab report="balance-sheet" onReportChange={onReportChange} />);
    expect(screen.getByLabelText('Report').value).toBe('balance-sheet');
    rerender(<ReportsTab report="general-ledger" onReportChange={onReportChange} />);
    await waitFor(() => expect(screen.getByLabelText('Report').value).toBe('general-ledger'));
    expect(onReportChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Report'), { target: { value: 'trial-balance' } });
    await waitFor(() => expect(onReportChange).toHaveBeenCalledWith('trial-balance'));
  });

  it('reads the cash book, and both books side by side', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const book = screen.getByLabelText('Book');
    expect([...book.options].map((o) => o.textContent)).toEqual(['Accrual', 'Cash', 'Accrual and Cash']);
    fireEvent.change(book, { target: { value: 'both' } });
    await screen.findByRole('columnheader', { name: 'Cash' });
    expect(screen.getByRole('columnheader', { name: 'Accrual' })).toBeTruthy();
    const row = screen.getByText('Rental Income').closest('tr');
    expect(within(row).getByText('1,000.00')).toBeTruthy();
    expect(within(row).getByText('1,200.00')).toBeTruthy();
    // Two books leave no room for more columns.
    expect(screen.queryByLabelText('Columns')).toBeNull();
    // The cash amount drills into the cash book.
    fireEvent.click(within(row).getByText('1,200.00'));
    expect(screen.getByTestId('ledger-search').textContent).toMatch(/^drill:41000:.*:cash$/);
  });

  it('lets the custom dates move freely', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'custom' } });
    const from = screen.getByLabelText('From');
    const to = screen.getByLabelText('To');
    // A calendar capped at the other date could not move to a later month.
    expect(from.getAttribute('max')).toBeNull();
    expect(to.getAttribute('min')).toBeNull();
    fireEvent.change(from, { target: { value: '2026-08-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-08-31' } });
    await waitFor(() => expect(api.getAccountingPnl).toHaveBeenLastCalledWith('2026-08-01', '2026-08-31', undefined, null, 'accrual'));
    // A start after the end takes the end with it.
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-09-10' } });
    await waitFor(() => expect(api.getAccountingPnl).toHaveBeenLastCalledWith('2026-09-10', '2026-09-10', undefined, null, 'accrual'));
  });

  it('picks several entities from a searchable dropdown', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Entities' }));
    fireEvent.change(screen.getByLabelText('Search entity by name or code'), { target: { value: 'escon' } });
    expect(screen.queryByRole('option', { name: /Greens Capital/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /Greens Escondido/ }));
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1)[2]).toBe('15000'));
    fireEvent.change(screen.getByLabelText('Search entity by name or code'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('option', { name: /Greens Capital/ }));
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1)[3]?.locations).toEqual(['15000', '32000']));
  });

  it('lists entities in number order, without the historical ones unless Customize shows them', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Entities' }));
    const names = () => within(screen.getByRole('listbox', { name: 'Entities' })).getAllByRole('option').map((o) => o.textContent);
    expect(names()).toEqual(['15000Greens Escondido', '15020Escondido North', '32000Greens Capital']);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.click(screen.getByLabelText(/Show historical entities/i));
    fireEvent.click(screen.getByRole('button', { name: 'Entities' }));
    expect(names()).toEqual(['15000Greens Escondido', '15020Escondido North', 'H15001(H) Old Escondido', '32000Greens Capital']);
  });

  it('shows the filters in force as chips that come off in one click', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Entities' }));
    fireEvent.click(screen.getByRole('option', { name: /Greens Escondido/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    const chips = await screen.findByLabelText('Active filters');
    expect(chips.textContent).toContain('Entity: Greens Escondido (15000)');
    fireEvent.click(within(chips).getByRole('button', { name: 'Remove Entity: Greens Escondido (15000)' }));
    await waitFor(() => expect(screen.queryByLabelText('Active filters')).toBeNull());
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1)[2]).toBeUndefined());
  });

  it('splits one picked entity into its sub-entities By Entity', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Entities' }));
    fireEvent.click(screen.getByRole('option', { name: /Greens Escondido/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.change(screen.getByLabelText('Columns'), { target: { value: 'entity' } });
    await waitFor(() => expect(api.getAccountingBuckets.mock.calls.at(-1)[0]).toMatchObject({ by: 'entity', dims: { locations: ['15000', '15020'] } }));
  });

  it('hides historical (H) classes in the filter lists', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: /Project-Job/ }));
    await screen.findByRole('option', { name: /Valley Center/ });
    expect(screen.queryByRole('option', { name: /Old Program/ })).toBeNull();
  });

  it('memorizes the view on screen', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Book'), { target: { value: 'cash' } });
    fireEvent.click(screen.getByRole('button', { name: /Memorize/ }));
    const name = screen.getByLabelText('What would you like to name it?');
    fireEvent.change(name, { target: { value: 'GG Cash Income Statement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAccountingReport).toHaveBeenCalled());
    const body = api.saveAccountingReport.mock.calls[0][0];
    expect(body.name).toBe('GG Cash Income Statement');
    expect(body.shared).toBe(false);
    // The controls are kept, a named period by its name - never the figures.
    expect(body.config).toMatchObject({ report: 'pnl', preset: 'ytd', book: 'cash', cols: 'total', entities: [] });
    expect(body.config.from).toBeUndefined();
  });

  it('has the periods of the accounting app, and arrows that step through them', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const period = screen.getByLabelText('Period');
    expect([...period.options].map((o) => o.textContent.split(' · ')[0])).toEqual([
      'This Month', 'Last Month', 'Month-to-Date', 'This Quarter', 'Last Quarter', 'Quarter-to-Date', 'This Year', 'Year-to-Date', 'Last Year', 'Trailing 12 Months', 'Custom Dates',
    ]);
    const year = new Date().getFullYear();
    fireEvent.change(period, { target: { value: 'last-year' } });
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1).slice(0, 2)).toEqual([`${year - 1}-01-01`, `${year - 1}-12-31`]));
    fireEvent.click(screen.getByRole('button', { name: 'Previous period' }));
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1).slice(0, 2)).toEqual([`${year - 2}-01-01`, `${year - 2}-12-31`]));
    // The stepped period shows as dates that can be edited.
    expect(screen.getByLabelText('From').value).toBe(`${year - 2}-01-01`);
  });

  it('lays the statement out by month, each amount drilling into its month', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const columns = screen.getByLabelText('Columns');
    expect([...columns.options].map((o) => o.textContent).slice(0, 6)).toEqual(['Total Only', 'By Month', 'By Quarter', 'By Year', 'By Entity', 'By Department']);
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-08-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-09-25' } });
    fireEvent.change(columns, { target: { value: 'month' } });
    await screen.findByRole('columnheader', { name: 'Sep 2026' });
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Account', 'Sep 2026', 'Aug 2026', 'Total']);
    expect(api.getAccountingBuckets.mock.calls.at(-1)[0]).toMatchObject({ from: '2026-08-01', to: '2026-09-25', by: 'month', book: 'accrual' });
    const row = screen.getByText('Rental Income').closest('tr');
    expect([...row.querySelectorAll('td.acct-num')].map((c) => c.textContent)).toEqual(['400.00', '600.00', '1,000.00']);
    fireEvent.click(within(row).getByText('600.00'));
    const lines = screen.getByTestId('ledger-search');
    expect(lines.textContent).toBe('drill:41000:2026-08-31:accrual');
    expect(lines.getAttribute('data-from')).toBe('2026-08-01');
  });

  it('offers the balance sheet its own column layouts', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Report'), { target: { value: 'balance-sheet' } });
    await waitFor(() => expect([...screen.getByLabelText('Columns').options].map((o) => o.textContent)).toEqual([
      'Total Only', 'By Entity', 'By Department', 'Last 12 Month-Ends', 'Last 4 Quarter-Ends', 'vs Prior Month-End', 'vs Same Date Last Year', 'vs Last Year-End',
    ]));
    expect(screen.getByRole('button', { name: 'Previous month-end' })).toBeTruthy();
    // A trial balance has one layout, so the dropdown is not shown.
    fireEvent.change(screen.getByLabelText('Report'), { target: { value: 'trial-balance' } });
    await waitFor(() => expect(screen.queryByLabelText('Columns')).toBeNull());
  });

  it('filters by department from Filters and by account from its own dropdown', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: /^Department/ }));
    await screen.findByRole('option', { name: /Property Management/ });
    expect(screen.queryByRole('option', { name: /Old Division/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /Property Management/ }));
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1)[3]?.departments).toEqual(['9100']));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }));
    // Every account of the statement, under its section.
    expect(within(screen.getByRole('listbox', { name: 'Accounts' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['41000Rental Income', '41100Parking Income', '61000Repairs']);
    fireEvent.click(screen.getByRole('option', { name: /Repairs/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText('Rental Income')).toBeNull());
    expect(screen.getByText('Repairs')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Accounts' }).textContent).toContain('Account 61000');
  });

  it('shows the figures above the statement, shows zero balances on request, fills the screen', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    expect(screen.getByLabelText('Summary').textContent).toBe('Revenue 1,500.00Expenses 400.00Net Income 1,100.00Net Margin 73.3%');
    expect(screen.getByText('Net Profit Margin %').closest('tr').textContent).toContain('73.3%');
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.click(screen.getByLabelText(/Show zero balances/i));
    fireEvent.click(screen.getByRole('button', { name: /Memorize/ }));
    fireEvent.change(screen.getByLabelText('What would you like to name it?'), { target: { value: 'With Zeros' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAccountingReport).toHaveBeenCalled());
    expect(api.saveAccountingReport.mock.calls[0][0].config.showZero).toBe(true);
    // One Export menu holds the three formats.
    fireEvent.click(screen.getByRole('button', { name: /^Export/ }));
    expect(within(screen.getByRole('menu', { name: 'Export' })).getAllByRole('menuitem').map((m) => m.textContent)).toEqual([
      'ExcelTotals in bold, columns fitted, live formulas', 'CSVPlain values, one row per line', 'PDFLaid out like a page of a package',
      'Email...From your own mailbox, statement attached', 'Save to Files...Into a folder in Files, named as you like', 'Share With a Teammate...Memorized for the team, with a bell notice',
    ]);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Fill the screen' }));
    expect(screen.getByRole('button', { name: 'Back to window size' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('offers to save the changes to a memorized report, and manages them on their own screen', async () => {
    const memorized = { id: 'r9', name: 'GG Cash', mine: true, shared: false, owner: 'me', updatedAt: '2026-09-29', config: { report: 'pnl', preset: 'ytd', book: 'cash', cols: 'total', entities: [], dims: {} } };
    api.getAccountingSavedReports.mockResolvedValue([memorized]);
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: /Saved Reports/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /GG Cash/ }));
    await waitFor(() => expect(screen.getByLabelText('Book').value).toBe('cash'));
    expect(screen.queryByText(/Do you want to save your changes/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Book'), { target: { value: 'accrual' } });
    await screen.findByText(/Do you want to save your changes/);
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(api.updateAccountingSavedReport).toHaveBeenCalledWith('r9', { config: expect.objectContaining({ book: 'accrual' }) }));
    await waitFor(() => expect(screen.queryByText(/Do you want to save your changes/)).toBeNull());
    // The management screen: every saved report, renamed in place.
    fireEvent.click(screen.getByRole('button', { name: /Saved Reports/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Manage Saved Reports...' }));
    const dialog = await screen.findByRole('dialog', { name: 'Saved Reports' });
    expect(within(dialog).getAllByRole('row')).toHaveLength(2);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename GG Cash' }));
    fireEvent.change(within(dialog).getByLabelText('New name'), { target: { value: 'GG Cash Income' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(api.updateAccountingSavedReport).toHaveBeenCalledWith('r9', { name: 'GG Cash Income' }));
  });

  it('shares the view on screen with a teammate from the Export menu', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: /^Export/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Share With a Teammate/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Share With a Teammate' });
    // Share With is the Tasks people picker: open, type, pick.
    fireEvent.click(within(dialog).getByLabelText('Share With'));
    fireEvent.change(screen.getByPlaceholderText('Search people…'), { target: { value: 'urm' } });
    fireEvent.click(await within(screen.getByRole('listbox')).findByText('Urmi Gor'));
    fireEvent.change(within(dialog).getByLabelText('Saved As'), { target: { value: 'September P&L' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(api.shareAccountingReport).toHaveBeenCalled());
    expect(api.shareAccountingReport.mock.calls[0][0]).toMatchObject({ recipient: 'urmi.gor@greensglobal.com', name: 'September P&L', config: { report: 'pnl' } });
    await screen.findByText(/Shared "September P&L"/);
  });

  it('shows the search is working from the first keystroke', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Search the ledger'), { target: { value: '500' } });
    expect(screen.getByLabelText('Searching')).toBeTruthy();
    // A short word waits a little longer for the rest of it before the ledger is asked.
    expect(screen.queryByTestId('ledger-search')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('search:500'), { timeout: 2500 });
  });

  // ── 10/02 batch (Charmi, Neil) ─────────────────────────────────────────────
  it('reads Entities, Filters, then Accounts last on the toolbar (R3)', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const order = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));
    const at = (name) => order.indexOf(name);
    expect(at('Entities')).toBeGreaterThan(-1);
    expect(at('Entities')).toBeLessThan(at('Filters'));
    expect(at('Filters')).toBeLessThan(at('Accounts'));
  });

  it('turns two picked employees into one column each plus a Total, and says so on Columns (R1)', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: /^Employee/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Amy Bolanos/ }));
    // One pick stays combined.
    expect(screen.getByLabelText('Columns').value).toBe('total');
    fireEvent.click(screen.getByRole('option', { name: /Ashley Vizcarra/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    const columns = screen.getByLabelText('Columns');
    expect(columns.value).toBe('employee');
    expect(columns.selectedOptions[0].textContent).toBe('By Employee (2 picked)');
    await screen.findByRole('columnheader', { name: 'Amy Bolanos' });
    expect(api.getAccountingBuckets.mock.calls.at(-1)[0]).toMatchObject({ by: 'employee', dims: { employee: ['E1', 'E2'] } });
    // A column per PICKED employee; a stray third bucket never adds into the Total.
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Account', 'Amy Bolanos', 'Ashley Vizcarra', 'Total']);
    const row = screen.getByText('Repairs').closest('tr');
    expect([...row.querySelectorAll('td.acct-num')].map((c) => c.textContent)).toEqual(['100.00', '250.00', '350.00']);
    // "Total Only" picked on purpose still combines them.
    fireEvent.change(columns, { target: { value: 'total' } });
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1)[3]?.employee).toEqual(['E1', 'E2']));
    expect(screen.getByLabelText('Columns').value).toBe('total');
  });

  it('keeps historical (H) accounts off the Accounts list until Customize shows them, and never prints "hidden" (R4)', async () => {
    api.getAccountingPnl.mockResolvedValue({ ...pnl, sections: [{ ...pnl.sections[0], accounts: [...pnl.sections[0].accounts, { account_no: '49000', title: 'Old Income (H)', amount: 5 }] }, pnl.sections[1]] });
    render(<ReportsTab />);
    await screen.findByText('Old Income (H)');
    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }));
    const names = () => within(screen.getByRole('listbox', { name: 'Accounts' })).getAllByRole('option').map((o) => o.textContent);
    expect(names()).toEqual(['41000Rental Income', '41100Parking Income', '61000Repairs']);
    expect(within(screen.getByRole('listbox', { name: 'Accounts' })).queryByText(/hidden/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.click(screen.getByLabelText(/Show historical accounts/i));
    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }));
    expect(names()).toEqual(['41000Rental Income', '41100Parking Income', '49000Old Income (H)', '61000Repairs']);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    // The Filters lists follow the same switch.
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: /Project-Job/ }));
    await screen.findByRole('option', { name: /Old Program/ });
    expect(within(screen.getByRole('dialog', { name: 'Filters' })).queryByText(/hidden/i)).toBeNull();
  });

  it('says where the file goes in Files, renames it, and browses with the Files browser (R2; Charmi 10/02)', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: /^Export/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Save to Files/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Save to Files' });
    const d = new Date();
    const today = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${d.getFullYear()}`;
    const line = within(dialog).getByLabelText('Where the file will be saved');
    expect(line.textContent).toBe(`Will be saved as /Shared/Accounting/Reports/Income Statement - All Entities - 01-01-${d.getFullYear()} to ${today}.pdf`);
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Excel' }));
    expect(line.textContent).toMatch(/\.xlsx$/);
    // Browse opens the Files browser, tree and all, at the folder in the box; picking fills the box.
    fireEvent.click(within(dialog).getByRole('button', { name: /Browse/ }));
    const picker = screen.getByRole('dialog', { name: 'Files Picker' });
    expect(picker.dataset.start).toBe('/Shared/Accounting/Reports');
    expect(picker.dataset.tree).toBe('true');
    fireEvent.click(within(picker).getByRole('button', { name: 'Use This Folder' }));
    expect(screen.queryByRole('dialog', { name: 'Files Picker' })).toBeNull();
    expect(within(dialog).getByLabelText('Folder').value).toBe('/Shared/Accounting/Reports/Lenders');
    expect(line.textContent).toMatch(/^Will be saved as \/Shared\/Accounting\/Reports\/Lenders\/Income Statement/);
    // Rename: the name box sets the file's name; the extension follows the format.
    fireEvent.change(within(dialog).getByLabelText('File Name'), { target: { value: 'September Lender Pack' } });
    expect(line.textContent).toBe('Will be saved as /Shared/Accounting/Reports/Lenders/September Lender Pack.xlsx');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save to Files' }));
    await waitFor(() => expect(api.egnyteUpload).toHaveBeenCalled());
    const [folder, file] = api.egnyteUpload.mock.calls.at(-1);
    expect(folder).toBe('/Shared/Accounting/Reports/Lenders');
    expect(file.name).toBe('September Lender Pack.xlsx');
  });

  it('exports a drill-down from the one Export menu at the top, every format (Charmi, 10/02)', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: '400.00' }));
    await screen.findByTestId('ledger-search');
    const exportBtn = screen.getByRole('button', { name: /^Export/ });
    await waitFor(() => expect(exportBtn.disabled).toBe(false));
    fireEvent.click(exportBtn);
    const items = screen.getAllByRole('menuitem').map((m) => m.textContent);
    expect(items.some((t) => /^Excel/.test(t))).toBe(true);
    expect(items.some((t) => /^CSV/.test(t))).toBe(true);
    expect(items.some((t) => /^PDF/.test(t))).toBe(true);
    expect(items.some((t) => /Save to Files/.test(t))).toBe(true);
    expect(items.some((t) => /Share With a Teammate/.test(t))).toBe(false);
    fireEvent.click(screen.getByRole('menuitem', { name: /Save to Files/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Save to Files' });
    expect(within(dialog).getByLabelText('File Name').value).toBe('Ledger Lines - 61000 Repairs');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'CSV' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save to Files' }));
    await waitFor(() => expect(api.egnyteUpload).toHaveBeenCalled());
    const file = api.egnyteUpload.mock.calls.at(-1)[1];
    expect(file.name).toBe('Ledger Lines - 61000 Repairs.csv');
    const text = await new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(fr.result); fr.readAsText(file); });
    expect(text).toContain('08/19/2026,22.46');
  });

  it('offers Journals under Filters, grouped by kind, and says Not available yet when the accounting app has none (R7)', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: /^Journals/ }));
    await screen.findByRole('option', { name: /Accounts Payable/ });
    const list = screen.getByRole('dialog', { name: 'Filters' });
    expect(within(list).getByText('Payables (AP)')).toBeTruthy();
    expect(within(list).getByText('Statistical')).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: /Accounts Payable/ }));
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.at(-1)[3]?.journals).toEqual(['APJ']));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect((await screen.findByLabelText('Active filters')).textContent).toContain('Journal: Accounts Payable (APJ)');
  });

  it('hides Journals until the accounting app lists them (R7; item 35, 10/07)', async () => {
    api.getAccountingJournals.mockResolvedValue({ available: false, journals: [] });
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Journals/ })).toBeNull());
    // Everything else still works.
    fireEvent.click(screen.getByRole('button', { name: /^Department/ }));
    await screen.findByRole('option', { name: /Property Management/ });
  });

  it('runs a Flux Analysis: this period against the prior one, flags over the thresholds, keeps an explanation (R8)', async () => {
    const year = new Date().getFullYear();
    const prior = { ...pnl, sections: [
      { key: 'revenue', label: 'Revenue', accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }, { account_no: '41100', title: 'Parking Income', amount: 500 }] },
      { key: 'expense', label: 'Operating Expenses', accounts: [{ account_no: '61000', title: 'Repairs', amount: 6000 }] },
    ] };
    api.getAccountingPnl.mockImplementation(async (from) => (from < `${year}-01-01` ? prior : pnl));
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Report'), { target: { value: 'flux' } });
    await screen.findByRole('columnheader', { name: 'Variance $' });
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent).slice(3)).toEqual(['Variance $', 'Variance %', 'Review', 'Explanation']);
    const repairs = screen.getByText('Repairs').closest('tr');
    expect(repairs.className).toContain('acct-flag');
    expect([...repairs.querySelectorAll('td.acct-num')].map((c) => c.textContent)).toEqual(['400.00', '6,000.00', '(5,600.00)', '(93.3%)']);
    expect(within(repairs).getByText('Open')).toBeTruthy();
    // Rental Income moved by nothing: no flag.
    expect(screen.getByText('Rental Income').closest('tr').className).not.toContain('acct-flag');
    // Parking Income is not flagged but has an explanation: Answered.
    await screen.findByText('New tenant in suite B.');
    // Oct 22 (Charmi: "what is the Open / Closed column for?"): the header says.
    expect(screen.getByRole('columnheader', { name: 'Review' }).getAttribute('title')).toMatch(/Mark a line Reviewed once its variance is explained/);
    expect(screen.getByLabelText('Summary').textContent).toContain('Review 1 Open · 1 Answered · 0 Reviewed');
    // The kept explanation shows; a new one is written in the cell itself (item 26a), no dialog.
    await screen.findByText('New tenant in suite B.');
    fireEvent.click(within(repairs).getByRole('button', { name: /Add explanation for 61000/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const box = within(screen.getByText('Repairs').closest('tr')).getByLabelText('Explanation for 61000 Repairs');
    fireEvent.change(box, { target: { value: 'Roof repair last year, one-time.' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(api.saveAccountingFluxNote).toHaveBeenCalled());
    expect(api.saveAccountingFluxNote.mock.calls[0][0]).toMatchObject({ entity: 'all', accountNo: '61000', note: 'Roof repair last year, one-time.' });
    expect(api.saveAccountingFluxNote.mock.calls[0][0].period).toMatch(/^\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}$/);
    await screen.findByText('Roof repair last year, one-time.');
    // A comment answers the review (Charmi, 10/15), still a flagged line.
    const done = screen.getByText('Repairs').closest('tr');
    expect(within(done).getByText('Answered')).toBeTruthy();
    expect(within(done).queryByText('Open')).toBeNull();
    expect(done.className).toContain('acct-flag');
    expect(screen.getByLabelText('Summary').textContent).toContain('Review 0 Open · 2 Answered · 0 Reviewed');
    // The reviewer closes it; the Review Status filter shows one state at a time.
    fireEvent.click(within(done).getByRole('button', { name: /Mark 61000 Repairs Reviewed/ }));
    await waitFor(() => expect(within(screen.getByText('Repairs').closest('tr')).getByText('Reviewed')).toBeTruthy());
    expect(api.saveAccountingFluxReview.mock.calls[0][0]).toMatchObject({ entity: 'all', accountNo: '61000', closed: true });
    const status = screen.getByLabelText('Review Status');
    expect([...status.options].map((o) => o.textContent)).toEqual(['Review: All Lines', 'Flagged (1)', 'Open (0)', 'Answered (1)', 'Reviewed (1)']);
    const pnlReads = api.getAccountingPnl.mock.calls.length;
    fireEvent.change(status, { target: { value: 'closed' } });
    await waitFor(() => expect(screen.queryByText('Parking Income')).toBeNull());
    expect(screen.getByText('Repairs')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Review: Reviewed' })).toBeTruthy();
    fireEvent.change(status, { target: { value: 'answered' } });
    await waitFor(() => expect(screen.queryByText('Repairs')).toBeNull());
    expect(screen.getByText('Parking Income')).toBeTruthy();
    // A view filter: the ledger is not read again.
    await new Promise((r) => setTimeout(r, 300));
    expect(api.getAccountingPnl.mock.calls.length).toBe(pnlReads);
    fireEvent.change(status, { target: { value: 'all' } });
    await screen.findByText('Repairs');
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: /Reopen the review of 61000/ }));
    await waitFor(() => expect(within(screen.getByText('Repairs').closest('tr')).getByText('Answered')).toBeTruthy());
    // Esc leaves an edit without saving; the trash asks Remove / Keep in place.
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: /Edit explanation for 61000/ }));
    const again = within(screen.getByText('Repairs').closest('tr')).getByLabelText('Explanation for 61000 Repairs');
    fireEvent.change(again, { target: { value: 'Changed my mind' } });
    fireEvent.keyDown(again, { key: 'Escape' });
    expect(api.saveAccountingFluxNote).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: /Remove explanation for 61000/ }));
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: 'Keep' }));
    expect(api.saveAccountingFluxNote).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: /Remove explanation for 61000/ }));
    fireEvent.click(within(screen.getByText('Repairs').closest('tr')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.saveAccountingFluxNote).toHaveBeenCalledTimes(2));
    expect(api.saveAccountingFluxNote.mock.calls[1][0]).toMatchObject({ accountNo: '61000', note: '' });
    await waitFor(() => expect(within(screen.getByText('Repairs').closest('tr')).getByText('Open')).toBeTruthy());
    // Customize carries the thresholds; a looser one takes the flag off.
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.change(screen.getByLabelText('Flux variance amount threshold'), { target: { value: '6000' } });
    await waitFor(() => expect(screen.getByText('Repairs').closest('tr').className).not.toContain('acct-flag'));
  });

  it('filters a Flux by amount with an operator, on the figure picked, without reading the ledger again (Charmi, 10/15)', async () => {
    const year = new Date().getFullYear();
    const prior = { ...pnl, sections: [
      { key: 'revenue', label: 'Revenue', accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }, { account_no: '41100', title: 'Parking Income', amount: 500 }] },
      { key: 'expense', label: 'Operating Expenses', accounts: [{ account_no: '61000', title: 'Repairs', amount: 6000 }] },
    ] };
    api.getAccountingPnl.mockImplementation(async (from) => (from < `${year}-01-01` ? prior : pnl));
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Report'), { target: { value: 'flux' } });
    await screen.findByRole('columnheader', { name: 'Variance $' });
    const reads = api.getAccountingPnl.mock.calls.length;
    const target = screen.getByLabelText('Amount to Filter');
    expect([...target.options].map((o) => o.textContent)).toEqual(['Variance $ (Either Way)', 'Variance $', 'Variance %', 'Current Period', 'Prior Period']);
    expect([...screen.getByLabelText('Operator for Amount').options].map((o) => o.textContent)).toEqual(['=', '>', '<', '>=', '<=', 'Between']);
    // Repairs fell by 5,600: a move of 5,000 or more either way.
    fireEvent.change(screen.getByLabelText('Filter Amount'), { target: { value: '5000' } });
    await waitFor(() => expect(screen.queryByText('Rental Income')).toBeNull());
    expect(screen.getByText('Repairs')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Variance $ (Either Way) >= 5000' })).toBeTruthy();
    // The signed variance: a fall is below zero.
    fireEvent.change(target, { target: { value: 'var' } });
    await waitFor(() => expect(screen.queryByText('Repairs')).toBeNull());
    fireEvent.change(screen.getByLabelText('Operator for Amount'), { target: { value: '<' } });
    fireEvent.change(screen.getByLabelText('Filter Amount'), { target: { value: '0' } });
    await screen.findByText('Repairs');
    // Between takes a second value; the current period's amount.
    fireEvent.change(target, { target: { value: 'cur' } });
    fireEvent.change(screen.getByLabelText('Operator for Amount'), { target: { value: 'between' } });
    fireEvent.change(screen.getByLabelText('Filter Amount'), { target: { value: '450' } });
    fireEvent.change(screen.getByLabelText('Filter Amount up to'), { target: { value: '1000' } });
    await screen.findByText('Rental Income');
    expect(screen.getByText('Parking Income')).toBeTruthy();
    expect(screen.queryByText('Repairs')).toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(api.getAccountingPnl.mock.calls.length).toBe(reads);
    // The chip takes it off.
    fireEvent.click(screen.getByRole('button', { name: /^Remove Current Period Between/ }));
    await screen.findByText('Repairs');
  });

  it('opens Actual vs Budget as its own report: Actual, Budget, Variance $ and Variance % (Charmi, 10/15)', async () => {
    render(<ReportsTab report="budget" />);
    await screen.findByRole('columnheader', { name: 'Variance $' });
    expect(screen.getByRole('heading', { level: 3 }).textContent).toContain('Budget vs. Actual');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent).slice(1)).toEqual(['Actual', 'Budget', 'Variance $', 'Variance %']);
    const repairs = screen.getByText('Repairs').closest('tr');
    expect([...repairs.querySelectorAll('td.acct-num')].map((c) => c.textContent)).toEqual(['400.00', '300.00', '100.00', '33.3%']);
    expect(screen.getByText(/Budget: Intacct budget STD/)).toBeTruthy();
    // A budget is per entity and account: no department or vendor filters here.
    expect(screen.queryByRole('button', { name: /^Filters/ })).toBeNull();
  });

  it('asks the ledger once when two controls change one after the other', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const before = api.getAccountingPnl.mock.calls.length;
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'last-year' } });
    fireEvent.change(screen.getByLabelText('Book'), { target: { value: 'cash' } });
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.length).toBeGreaterThan(before), { timeout: 2500 });
    await new Promise((r) => setTimeout(r, 400));
    expect(api.getAccountingPnl.mock.calls.length).toBe(before + 1);
    expect(api.getAccountingPnl.mock.calls.at(-1)[4]).toBe('cash');
  });
});

// Oct 22 (Neil, item 07): Reports > Banking & Credit Cards.
describe('Credit Card Activity and Bank Activity', () => {
  const TB = { org: 'Greens Global', generated_at: '2026-10-22', totals: {}, rows: [
    { account_no: '11310', title: 'Chase Checking 6532', type: 'cash_bank', section: 'asset', opening: 1000, debit: 400, credit: 200, closing: 1200 },
    { account_no: '21500', title: 'Amex Credit Card 1001', type: 'liability', section: 'liability', opening: -400, debit: 0, credit: 50, closing: -450 },
    { account_no: '20000', title: 'Accounts Payable', type: 'liability', section: 'liability', opening: -5000, debit: 0, credit: 0, closing: -5000 },
  ] };

  it('offers only credit cards to pick', async () => {
    api.getAccountingTrialBalance.mockResolvedValue(TB);
    render(<ReportsTab report="card-activity" />);
    const picker = await screen.findByRole('combobox', { name: 'Credit Card' });
    await waitFor(() => expect([...picker.options].map((o) => o.textContent)).toEqual(['Pick a Credit Card...', '21500 Amex Credit Card 1001']));
    expect(await screen.findByText(/Pick a credit card under Credit Card/)).toBeTruthy();
  });

  it('opens a dashboard link on its account with a running balance', async () => {
    api.getAccountingTrialBalance.mockResolvedValue(TB);
    api.searchAccountingLedger.mockResolvedValue({ total: 2, rows: [
      { entry_id: 'e2', entry_no: 'GJ-2', entry_date: '2026-09-20', description: 'Rent', vendor_name: 'Sunbelt Realty', debit: 0, credit: 200 },
      { entry_id: 'e1', entry_no: 'GJ-1', entry_date: '2026-09-02', description: 'Deposit', debit: 400, credit: 0 },
    ] });
    // The entity list answers after the lines are on screen: that must not
    // read the ledger again (and blank the table while it does).
    let listEntities;
    api.getAccountingLocations.mockImplementationOnce(() => new Promise((r) => { listEntities = r; }));
    const link = { report: 'bank-activity', account: '11310', entity: '32000', from: '2026-09-01', to: '2026-09-30', book: '' };
    render(<ReportsTab report="bank-activity" link={link} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Bank Account' }).value).toBe('11310'));
    expect(await screen.findByText('Sunbelt Realty')).toBeTruthy();
    await act(async () => { listEntities({ entities: [{ code: '32000', name: 'Greens Capital', parent_code: null }] }); });
    await new Promise((r) => setTimeout(r, 300));
    expect(api.searchAccountingLedger).toHaveBeenCalledTimes(1);
    expect(api.searchAccountingLedger).toHaveBeenCalledWith(expect.objectContaining({ account: '11310', location: '32000', from: '2026-09-01', to: '2026-09-30' }));
    const heads = [...document.querySelectorAll('thead tr:first-child th')].map((th) => th.getAttribute('aria-label'));
    expect(heads).toEqual(['Date', 'Description', 'Vendor', 'Amount', 'Running Balance', 'Entity', 'Entry']);
    // The last running balance is the closing balance (1,000 + 400 - 200).
    const rows = [...document.querySelectorAll('tbody tr')];
    expect(rows.at(-2).textContent).toContain('1,200.00');
    expect(rows.at(-1).textContent).toMatch(/^Closing Balance.*1,200\.00/);
  });
});

// Oct 23 (Viral, Charmi - items 10 and 18): the column headings and the filter
// boxes under them stay at the top of the report's box while it scrolls, and
// the box is sized to the window so the page above it does not move.
describe('ReportsTab pinned headings (items 10 and 18)', () => {
  it('pins every heading, not only the first, with the filter boxes as one block', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const box = screen.getByTestId('report-box');
    expect(box.className).toContain('acct-scroll-box');
    const table = box.querySelector('table');
    expect(table.className).toContain('acct-sticky-head');
    // Before: every heading but the first carried an inline position: relative
    // and scrolled away with the rows (change-19-a).
    table.querySelectorAll('thead th').forEach((th) => expect(th.style.position).toBe(''));
    expect(table.querySelector('thead .acct-filter-row')).toBeTruthy();
  });

  it('keeps the rules in style.css: the heading block pins, the box takes the window height', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'style.css'), 'utf8');
    expect(css).toMatch(/\.acct-sticky-head\.acct-sticky-head thead \{ position: sticky; top: 0; z-index: 3; \}/);
    expect(css).toMatch(/\.acct-sticky-head\.acct-sticky-head thead td \{ position: relative; top: auto; \}/);
    expect(css).toMatch(/\.acct-report-wrap\.acct-scroll-box \{ max-height: max\(300px, calc\(100vh - 340px\)\); \}/);
    // The ledger lines box takes the height LedgerSearch measures (UI test 10/23).
    expect(css).toMatch(/\.acct-lines-wrap\.acct-scroll-box \{ max-height: var\(--acct-lines-h, /);
  });

  it('keeps the pinned first column solid on hover and on the Total row (UI test 10/23)', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    const at = css.indexOf('.acct-report tbody tr:not(.acct-section):not(.acct-subtotal):not(.acct-grand):hover td.acct-label,\n.acct-report.acct-gl');
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf('}', at));
    // Flagged rows are not left out: on hover the pinned cell takes the solid tint too.
    expect(rule).not.toContain('acct-flag');
    expect(rule).toContain('.acct-report tbody tr.acct-grand td.acct-label');
    expect(rule).toContain('linear-gradient(var(--wk-brand-tint, #e8ecfd), var(--wk-brand-tint, #e8ecfd)), var(--bg-card)');
  });
});

// Oct 23 (Charmi, item 17): "When you do refresh it should take you back to the
// same screen" - the report, the period, the filters and the narrowed lines.
describe('ReportsTab after a reload (item 17)', () => {
  const KEY = 'nexus.refresh.acct.report.||';
  beforeEach(() => { sessionStorage.clear(); resetRefreshForTests(); });

  it('reopens on the period, book and entity that were set', async () => {
    sessionStorage.setItem(KEY, JSON.stringify({ config: { report: 'pnl', preset: 'custom', from: '2026-08-01', to: '2026-08-31', book: 'cash', cols: 'total', entities: ['32000'] }, drill: null }));
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    expect(screen.getByLabelText('Period').value).toBe('custom');
    expect(screen.getByLabelText('From').value).toBe('2026-08-01');
    expect(screen.getByLabelText('To').value).toBe('2026-08-31');
    expect(screen.getByLabelText('Book').value).toBe('cash');
    const [from, to, location] = api.getAccountingPnl.mock.calls.at(-1);
    expect([from, to, location]).toEqual(['2026-08-01', '2026-08-31', '32000']);
  });

  it('reopens the narrowed lines (Back to Report) that were on screen', async () => {
    sessionStorage.setItem(KEY, JSON.stringify({ config: { report: 'pnl' }, drill: { account: '11261', accountName: 'Gr FLP- CNB - 6766', from: '2026-01-01', to: '2026-10-22', book: 'accrual' } }));
    render(<ReportsTab />);
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('drill:11261:2026-10-22:accrual'));
  });

  it('closes the lines when another statement is picked from the menu (UI test 10/23)', async () => {
    sessionStorage.setItem('nexus.refresh.acct.report.general-ledger||', JSON.stringify({ config: { report: 'general-ledger' }, drill: { account: '11261', accountName: 'Gr FLP- CNB - 6766', from: '2026-01-01', to: '2026-10-22', book: 'accrual' } }));
    const { rerender } = render(<ReportsTab report="general-ledger" />);
    await waitFor(() => expect(screen.getByTestId('ledger-search').textContent).toBe('drill:11261:2026-10-22:accrual'));
    rerender(<ReportsTab report="pnl" view="pnl-t12" />);
    await waitFor(() => expect(screen.getByLabelText('Report').value).toBe('pnl'));
    expect(screen.queryByTestId('ledger-search')).toBeNull();
  });

  it('keeps each change for the next reload, per screen', async () => {
    render(<ReportsTab report="balance-sheet" />);
    await waitFor(() => expect(screen.getByLabelText('Report').value).toBe('balance-sheet'));
    fireEvent.change(screen.getByLabelText('Book'), { target: { value: 'cash' } });
    await waitFor(() => expect(JSON.parse(sessionStorage.getItem('nexus.refresh.acct.report.balance-sheet||')).config).toMatchObject({ report: 'balance-sheet', book: 'cash' }));
  });

  it('opens fresh when you come back inside Nexus - only a reload restores', async () => {
    const { unmount } = render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Book'), { target: { value: 'cash' } });
    unmount();
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    expect(screen.getByLabelText('Book').value).toBe('accrual');
  });

  it('a memorized report opened from the Report Center still wins over what was kept', async () => {
    sessionStorage.setItem(KEY, JSON.stringify({ config: { report: 'pnl', book: 'cash' }, drill: null }));
    const { parkSavedReport } = await import('./drill');
    parkSavedReport({ id: 'r9', name: 'Lender', mine: true, config: { report: 'pnl', book: 'accrual' } });
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    expect(screen.getByLabelText('Book').value).toBe('accrual');
  });
});

// 10/23 Accounting meeting: the control bar is the shared one-line ControlBar
// (item 02), and its Refresh (Sync until 12/2026) reads this statement again - fresh, past the
// server's cache - and nothing else, with the figures left on screen (item 13).
describe('ReportsTab control bar and Sync (10/23 items 02, 13)', () => {
  it('draws the controls in one ControlBar, the actions grouped at its end', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const bar = document.querySelector('.acct-controlbar');
    expect(bar).toBeTruthy();
    const end = bar.querySelector('.acct-bar-end');
    expect(within(end).getByRole('button', { name: 'Refresh' })).toBeTruthy();
    expect(within(end).getByRole('button', { name: 'Customize' })).toBeTruthy();
    // Export is the bar's last control, after More (Neil, 12/02/2026; on Reports
    // since the readability pass, 12/09/2026) - no longer one of the end group.
    expect(within(end).queryByRole('button', { name: 'Export' })).toBeNull();
    const exportBtn = within(bar).getByRole('button', { name: 'Export' });
    expect(end.compareDocumentPosition(exportBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The period list is as wide as the period picked, not its longest option.
    expect(screen.getByLabelText('Period').style.width).toMatch(/^clamp\(/);
  });

  it('Refresh reads the statement again, fresh, and keeps it on screen while it does', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const before = api.getAccountingPnl.mock.calls.length;
    const locations = api.getAccountingLocations.mock.calls.length;
    let release;
    api.getAccountingPnl.mockImplementationOnce(() => new Promise((r) => { release = () => r(pnl); }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getAccountingPnl.mock.calls.length).toBe(before + 1));
    expect(withFreshReads).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Rental Income')).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'Loading the report' })).toBeNull();
    await act(async () => { release(); });
    expect(screen.getByText('Rental Income')).toBeTruthy();
    expect(api.getAccountingLocations.mock.calls.length).toBe(locations);
  });
});
