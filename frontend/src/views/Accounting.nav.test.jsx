import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { useState } from 'react';

// The Accounting bar (Oct 22, Neil's spec with Charmi; Reports and Trackers
// redrawn 11/11/2026, picture 2): Dashboard (Overview / Cash / Performance /
// Close), Reports (Report Center, Report Builder, Packages, then one flyout per
// group - Financial Statements, Ledger & Banking, Budget vs. Actual, Review,
// Payroll, Tax Returns - and since 12/10/2026 the Income Statement's views in one
// flyout inside Financial Statements), Trackers (the working
// tools), Financing, Records and Tools. The picked page never widens the bar.
// The sub keys did not change, so old links land; the ledger search sits in
// the header on every tab.

const role = vi.hoisted(() => ({ canPfs: true, limited: false, full: true }));
vi.mock('../api', () => ({
  api: {
    markAccountingOpened: vi.fn(async () => ({})),
    getMyAccountingAccess: vi.fn(async () => ({ limited: role.limited })),
    getAccountingLocations: vi.fn(async () => ({ entities: [] })),
    launchAccounting: vi.fn(async () => ({ url: 'https://example.test' })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async (p) => ({ prefs: p })),
    // Import Hub (opened by one test below) reads its rules and pickers on open.
    getStatementRules: vi.fn(async () => ({ rules: [] })),
    getAccountingAccounts: vi.fn(async () => ({ accounts: [] })),
    getAccountingPartners: vi.fn(async () => ({ partners: [] })),
  },
}));
vi.mock('../contexts/RoleContext', () => ({
  useRole: () => ({
    myEmail: 'me@greensglobal.com',
    canAccessModule: (mod, _tier, level) => (mod === 'pfs' ? role.canPfs : level !== 'full' || role.full),
  }),
}));
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => () => '' }));
// The screens themselves have their own tests; here they only say who they are.
const stub = vi.hoisted(() => (name) => ({ default: () => <div data-testid={`tab-${name}`} /> }));
vi.mock('../components/accounting/ReportsTab', () => ({ default: ({ searchText, report, view, link }) => <div data-testid="tab-reports" data-report={report || ''} data-view={view || ''} data-link={link ? JSON.stringify(link) : ''}>{`search:${searchText}`}</div> }));
vi.mock('../components/accounting/ReportCenter', () => ({ default: ({ groups, onOpen }) => (
  <div data-testid="tab-report-center" data-groups={groups.map((g) => g.label).join('|')}>
    <button type="button" onClick={() => onOpen('rpt-balance-sheet')}>Open Memorized</button>
  </div>
) }));
vi.mock('../components/accounting/ReportBuilder', () => ({ default: ({ canPublish }) => <div data-testid="tab-report-builder" data-edit={canPublish ? 'yes' : 'no'} /> }));
vi.mock('../components/accounting/PackagesTab', () => stub('packages'));
vi.mock('../components/accounting/AccessTab', () => stub('access'));
vi.mock('../components/accounting/PfsTab', () => stub('pfs'));
vi.mock('../components/accounting/MriTab', () => stub('mri'));
vi.mock('../components/accounting/tax/TaxReturns', () => ({ default: ({ sub }) => <div data-testid="tab-tax" data-sub={sub} /> }));
vi.mock('../components/accounting/MreTab', () => stub('mre'));
vi.mock('../components/accounting/LoansTab', () => stub('loans'));
vi.mock('../components/accounting/BudgetTab', () => stub('budget'));
vi.mock('../components/accounting/PartnersTab', () => ({ default: ({ initialKind }) => <div data-testid="tab-partners" data-kind={initialKind || ''} /> }));
vi.mock('../components/accounting/AllocationsTab', () => stub('allocations'));
vi.mock('../components/accounting/ReclassifyTab', () => stub('reclassify'));
vi.mock('../components/accounting/AskAccountantTab', () => ({ default: ({ limited }) => <div data-testid="tab-ama" data-limited={limited ? 'yes' : 'no'} /> }));
vi.mock('../components/accounting/ManagementFeesTab', () => stub('mgmt-fees'));
vi.mock('../components/accounting/CompensationReport', () => stub('compensation'));
vi.mock('../components/accounting/RecordsLists', () => ({ GlAccountsTab: () => <div data-testid="tab-gl-accounts" /> }));
// Entities (Neil, 12/14/2026): under Records, and one entity is `entity-<code>`.
vi.mock('../components/accounting/entities/EntitiesTab', () => ({ default: ({ onOpen }) => <button type="button" data-testid="tab-entities" onClick={() => onOpen('67000')}>open 67000</button> }));
vi.mock('../components/accounting/entities/EntityPage', () => ({ default: ({ code }) => <div data-testid="entity-page" data-code={code} /> }));
vi.mock('../components/accounting/ManualJournalEntries', () => stub('manual-je'));
vi.mock('../components/accounting/PayrollSummary', () => stub('payroll-summary'));
vi.mock('../components/accounting/JournalTab', () => ({ default: ({ symbol }) => <div data-testid="tab-journal" data-symbol={symbol} /> }));
vi.mock('../components/accounting/IntercompanyTab', () => stub('intercompany'));
vi.mock('../components/accounting/dashboard/OverviewTab', () => stub('overview'));
vi.mock('../components/accounting/dashboard/CashTab', () => stub('cash'));
vi.mock('../components/accounting/dashboard/PerformanceTab', () => stub('performance'));
vi.mock('../components/accounting/dashboard/CloseTab', () => stub('close'));
vi.mock('../components/accounting/dashboard/DataTab', () => ({ default: ({ only, exclude }) => <div data-testid="tab-data" data-only={(only || []).join(',')} data-exclude={(exclude || []).join(',')} /> }));
vi.mock('../components/accounting/dashboard/DashContext', () => ({ DashProvider: ({ children }) => children }));

import Accounting from './Accounting';
import { resetAccountingPrefs } from '../components/accounting/prefs';

function Harness({ start }) {
  const [sub, setSub] = useState(start);
  return <><div data-testid="sub">{sub}</div><Accounting activeSub={sub} onSubChange={setSub} /></>;
}

/** Click a bar button, walk its flyouts, pick the last item. */
async function choose(bar, ...path) {
  fireEvent.click(await screen.findByRole('button', { name: bar }));
  let menu = screen.getAllByRole('menu').at(-1);
  for (const label of path.slice(0, -1)) {
    fireEvent.mouseEnter(within(menu).getByRole('menuitem', { name: label }));
    menu = screen.getByRole('menu', { name: label });
  }
  fireEvent.click(within(menu).getByRole('menuitem', { name: path[path.length - 1] }));
}
const menuLabels = (name) => [...screen.getByRole('menu', { name }).children].map((el) => el.textContent);

beforeEach(() => { role.canPfs = true; role.limited = false; role.full = true; resetAccountingPrefs(); });

describe('Accounting navigation', () => {
  it('draws exactly Dashboard, Reports, Trackers, Financing, Records and Tools', async () => {
    render(<Harness start="overview" />);
    await screen.findByTestId('tab-overview');
    const bar = [...document.querySelectorAll('.module-tabs-inline > button')].map((b) => b.textContent.trim());
    // The lit Dashboard names the page picked (12/09/2026).
    expect(bar).toEqual(['DashboardOverview', 'Reports', 'Trackers', 'Financing', 'Records', 'Tools']);
    for (const name of [/^Dashboard/, /^Reports/, /^Trackers/, /^Financing/, /^Records/, /^Tools/]) expect(screen.getByRole('button', { name }).getAttribute('aria-haspopup')).toBe('menu');
    expect(screen.queryByRole('button', { name: /^Budget/ })).toBeNull();
  });

  it('makes Records a menu of Vendors and Customers, each opening its list (Oct 22, item 12)', async () => {
    render(<Harness start="overview" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Records/ }));
    expect(menuLabels('Records')).toEqual(['Entities', 'General Ledger Accounts', 'Vendors', 'Customers', 'Journals']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Customers' }));
    expect(screen.getByTestId('sub').textContent).toBe('customers');
    expect((await screen.findByTestId('tab-partners')).getAttribute('data-kind')).toBe('customer');
    await choose(/^Records/, 'Vendors');
    expect(screen.getByTestId('sub').textContent).toBe('partners');
    await waitFor(() => expect(screen.getByTestId('tab-partners').getAttribute('data-kind')).toBe('vendor'));
  });

  it('lands the old partners link on Vendors and the Records group key on Entities (12/14/2026)', async () => {
    const { unmount } = render(<Harness start="partners" />);
    expect((await screen.findByTestId('tab-partners')).getAttribute('data-kind')).toBe('vendor');
    expect(screen.getByTestId('sub').textContent).toBe('partners');
    unmount();
    render(<Harness start="records" />);
    await waitFor(() => expect(screen.getByTestId('sub').textContent).toBe('entities'));
  });

  it('gives a limited person Vendors and Customers, as before', async () => {
    role.limited = true;
    render(<Harness start="customers" />);
    expect((await screen.findByTestId('tab-partners')).getAttribute('data-kind')).toBe('customer');
    fireEvent.click(screen.getByRole('button', { name: /^Records/ }));
    expect(menuLabels('Records')).toEqual(['Entities', 'General Ledger Accounts', 'Vendors', 'Customers', 'Journals']);
  });

  it('opens Manual Journal Entries from Ledger & Banking, for a limited person too (CR-10)', async () => {
    role.limited = true;
    render(<Harness start="overview" />);
    await choose(/^Reports/, 'Ledger & Banking', 'Manual Journal Entries');
    expect(screen.getByTestId('sub').textContent).toBe('manual-je');
    expect(await screen.findByTestId('tab-manual-je')).toBeTruthy();
  });

  it('opens Entities from Records and one entity as entity-<code> (12/14/2026)', async () => {
    render(<Harness start="overview" />);
    await choose(/^Records/, 'Entities');
    expect(screen.getByTestId('sub').textContent).toBe('entities');
    fireEvent.click(await screen.findByTestId('tab-entities'));
    expect(screen.getByTestId('sub').textContent).toBe('entity-67000');
    expect((await screen.findByTestId('entity-page')).getAttribute('data-code')).toBe('67000');
  });

  it('lands an entity link for a limited person too', async () => {
    role.limited = true;
    render(<Harness start="entity-67000" />);
    expect((await screen.findByTestId('entity-page')).getAttribute('data-code')).toBe('67000');
  });

  it('opens General Ledger Accounts and every configured journal from Records (CR-12)', async () => {
    render(<Harness start="overview" />);
    await choose(/^Records/, 'General Ledger Accounts');
    expect(await screen.findByTestId('tab-gl-accounts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Records/ }));
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Journals' }));
    // Picture 3 (11/11/2026): Intacct's name, then the code in grey.
    expect(menuLabels('Journals')).toEqual([
      'Accounts PayableAPJ', 'General Journal, Cash and AccrualGJCA', 'General Journal, CashGJC', 'PayrollPYRJ',
      'Prepaid ExpensesPEJ', 'Prepaid IncomePIJ', 'Storage Journal ImportSJI', 'General Journal, AccrualGJ', 'Historical, Cash and AccrualHJCA',
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Payroll' }));
    expect(screen.getByTestId('sub').textContent).toBe('journal-PYRJ');
    expect((await screen.findByTestId('tab-journal')).getAttribute('data-symbol')).toBe('PYRJ');
    expect(document.querySelectorAll('.module-tabs-inline > button')).toHaveLength(6);
  });

  // 12/09/2026 (Neil): the lit dropdown tab names the page picked, as
  // Operations' does ("Reports · Balance Sheet") - there is no page line.
  it('names the picked page in the lit tab', async () => {
    render(<Harness start="overview" />);
    await screen.findByTestId('tab-overview');
    await choose(/^Reports/, 'Financial Statements', 'Balance Sheet');
    expect(screen.getByTestId('sub').textContent).toBe('rpt-balance-sheet');
    expect(screen.getByRole('button', { name: /^Reports/ }).textContent).toBe('ReportsBalance Sheet');
    expect(screen.queryByRole('navigation', { name: 'This page' })).toBeNull();
  });

  it('lands on Overview when Dashboard is clicked, and lists the dashboard pages', async () => {
    render(<Harness start="loans" />);
    await screen.findByTestId('tab-loans');
    fireEvent.click(screen.getByRole('button', { name: /^Dashboard/ }));
    expect(screen.getByTestId('sub').textContent).toBe('overview');
    expect(await screen.findByTestId('tab-overview')).toBeTruthy();
    for (const item of ['Overview', 'Cash', 'Performance', 'Close']) expect(screen.getByRole('menuitem', { name: item })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cash' }));
    expect(await screen.findByTestId('tab-cash')).toBeTruthy();
  });

  it('draws Reports two levels deep, the lead pages first, and the working tools under Trackers (11/11/2026)', async () => {
    render(<Harness start="overview" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Reports/ }));
    expect(menuLabels('Reports')).toEqual(['Report Center', 'Report Builder', 'Packages', 'Financial Statements', 'Ledger & Banking', 'Budget vs. Actual', 'Review', 'Payroll', 'Tax Returns']);
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Financial Statements' }));
    expect(menuLabels('Financial Statements')).toEqual([
      'Income Statement', 'Balance Sheet', 'Trial Balance', 'Statement of Cash Flows', 'Cash Position', 'Personal Financial Statements',
    ]);
    // 12/10/2026 (Neil): every Income Statement view is one flyout under Income Statement.
    fireEvent.mouseEnter(within(screen.getByRole('menu', { name: 'Financial Statements' })).getByRole('menuitem', { name: 'Income Statement' }));
    expect(menuLabels('Income Statement')).toEqual([
      'Income Statement', 'Last 12 Months', 'Year to Date vs. Prior Year', 'This Month vs. Last Month', 'By Customer', 'By Job', 'By Department',
    ]);
    // Pointing at a plain row closes it again, after the short grace that lets
    // the pointer cross the rows under it on its way into the flyout.
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Balance Sheet' }));
    expect(screen.getByRole('menu', { name: 'Income Statement' })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('menu', { name: 'Income Statement' })).toBeNull());
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Ledger & Banking' }));
    // 12/31/2026: a row with a flyout waits for the same short grace before it takes over.
    await screen.findByRole('menu', { name: 'Ledger & Banking' });
    expect(screen.queryByRole('menu', { name: 'Financial Statements' })).toBeNull();
    expect(menuLabels('Ledger & Banking')).toEqual(['General Ledger', 'Spend by Vendor', 'Bank Activity', 'Credit Card Activity', 'Manual Journal Entries']);
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Budget vs. Actual' }));
    await screen.findByRole('menu', { name: 'Budget vs. Actual' });
    expect(menuLabels('Budget vs. Actual')).toEqual(['Year to Date', 'Month to Date']);
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Review' }));
    await screen.findByRole('menu', { name: 'Review' });
    expect(menuLabels('Review')).toEqual(['Flux Analysis', 'Profitability']);
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Payroll' }));
    await screen.findByRole('menu', { name: 'Payroll' });
    expect(menuLabels('Payroll')).toEqual(['Compensation', 'Payroll Summary']);
    fireEvent.click(screen.getByRole('button', { name: /^Trackers/ }));
    expect(menuLabels('Trackers')).toEqual(['Recurring Overview', 'Income Roll', 'Expense Roll', 'Management Fees', 'Ask My Accountant', 'Budgets']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Expense Roll' }));
    expect(await screen.findByTestId('tab-mre')).toBeTruthy();
  });

  it('opens the Trial Balance and the Income Statement quick views (Oct 22)', async () => {
    render(<Harness start="overview" />);
    await choose(/^Reports/, 'Financial Statements', 'Trial Balance');
    expect((await screen.findByTestId('tab-reports')).getAttribute('data-report')).toBe('trial-balance');
    await choose(/^Reports/, 'Financial Statements', 'Income Statement', 'Year to Date vs. Prior Year');
    expect(screen.getByTestId('sub').textContent).toBe('rpt-pnl-ytd-py');
    const tab = screen.getByTestId('tab-reports');
    expect(tab.getAttribute('data-report')).toBe('pnl');
    expect(tab.getAttribute('data-view')).toBe('pnl-ytd-py');
    // The lit Reports tab names the page in full, not the flyout's short name.
    expect(screen.getByRole('button', { name: /^Reports/ }).textContent).toContain('Income Statement - Year to Date vs. Prior Year');
    await choose(/^Reports/, 'Financial Statements', 'Income Statement', 'Income Statement');
    expect(screen.getByTestId('sub').textContent).toBe('rpt-pnl');
  });

  it('opens Credit Card Activity and Bank Activity, and lands a link carrying an account (Oct 22, item 07)', async () => {
    const { unmount } = render(<Harness start="overview" />);
    await choose(/^Reports/, 'Ledger & Banking', 'Credit Card Activity');
    expect(screen.getByTestId('sub').textContent).toBe('rpt-card-activity');
    expect((await screen.findByTestId('tab-reports')).getAttribute('data-report')).toBe('card-activity');
    await choose(/^Reports/, 'Ledger & Banking', 'Bank Activity');
    await waitFor(() => expect(screen.getByTestId('tab-reports').getAttribute('data-report')).toBe('bank-activity'));
    unmount();
    // The dashboard's link: the account rides after the report key, and the sub stays as linked.
    render(<Harness start="rpt-bank-activity:11310:32000:2026-09-01:2026-09-30" />);
    const tab = await screen.findByTestId('tab-reports');
    expect(tab.getAttribute('data-report')).toBe('bank-activity');
    expect(JSON.parse(tab.getAttribute('data-link'))).toEqual({ report: 'bank-activity', account: '11310', entity: '32000', from: '2026-09-01', to: '2026-09-30', book: '' });
    expect(screen.getByTestId('sub').textContent).toBe('rpt-bank-activity:11310:32000:2026-09-01:2026-09-30');
  });

  it('gives a limited person the Ledger & Banking reports too', async () => {
    role.limited = true;
    render(<Harness start="rpt-card-activity:21500" />);
    expect((await screen.findByTestId('tab-reports')).getAttribute('data-report')).toBe('card-activity');
    expect(screen.getByTestId('sub').textContent).toBe('rpt-card-activity:21500');
    fireEvent.click(screen.getByRole('button', { name: /^Reports/ }));
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Ledger & Banking' }));
    expect(menuLabels('Ledger & Banking')).toEqual(['General Ledger', 'Spend by Vendor', 'Bank Activity', 'Credit Card Activity', 'Manual Journal Entries']);
  });

  it('opens Budgets from Trackers and Budget vs. Actual from Reports (11/11/2026)', async () => {
    render(<Harness start="overview" />);
    await choose(/^Trackers/, 'Budgets');
    expect(screen.getByTestId('sub').textContent).toBe('budget');
    expect(await screen.findByTestId('tab-budget')).toBeTruthy();
    await choose(/^Reports/, 'Budget vs. Actual', 'Month to Date');
    const tab = await screen.findByTestId('tab-reports');
    expect(tab.getAttribute('data-report')).toBe('budget');
    expect(tab.getAttribute('data-view')).toBe('budget-mtd');
  });

  it('keeps old deep links and group keys working', async () => {
    const { unmount } = render(<Harness start="leasing" />);
    await waitFor(() => expect(screen.getByTestId('sub').textContent).toBe('mri'));
    unmount();
    const second = render(<Harness start="tools" />);
    // A group's key opens its first page: Reclassify Transactions since 12/24/2026.
    await waitFor(() => expect(screen.getByTestId('sub').textContent).toBe('reclassify'));
    expect(await screen.findByTestId('tab-reclassify')).toBeTruthy();
    second.unmount();
    // Statements that left the menu still open from an old link.
    const third = render(<Harness start="rpt-pnl" />);
    expect((await screen.findByTestId('tab-reports')).getAttribute('data-report')).toBe('pnl');
    expect(screen.getByTestId('sub').textContent).toBe('rpt-pnl');
    third.unmount();
    render(<Harness start="reporting" />);
    await waitFor(() => expect(screen.getByTestId('sub').textContent).toBe('reports'));
  });

  it('hides PFS without the grant and gives a limited person only their screens', async () => {
    role.canPfs = false;
    role.limited = true;
    render(<Harness start="overview" />);
    await waitFor(() => expect(screen.getByTestId('sub').textContent).toBe('reports'));
    expect(screen.queryByRole('button', { name: /^Dashboard/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Reports/ }));
    expect(screen.queryByRole('menuitem', { name: 'Payroll' })).toBeNull();
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Financial Statements' }));
    expect(screen.queryByRole('menuitem', { name: 'Personal Financial Statements' })).toBeNull();
    fireEvent.mouseEnter(within(screen.getByRole('menu', { name: 'Financial Statements' })).getByRole('menuitem', { name: 'Income Statement' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Last 12 Months' }));
    expect(screen.getByTestId('sub').textContent).toBe('rpt-pnl-t12');
    fireEvent.click(screen.getByRole('button', { name: /^Trackers/ }));
    expect(screen.getByRole('menuitem', { name: 'Expense Roll' })).toBeTruthy();
  });

  it('draws the Dashboard in the density saved to the profile', async () => {
    const { api } = await import('../api');
    api.getAccountingPrefs.mockResolvedValueOnce({ prefs: { dashDensity: 'condensed' } });
    render(<Harness start="overview" />);
    const tab = await screen.findByTestId('tab-overview');
    await waitFor(() => expect(tab.parentElement.className).toContain('acct-dash--condensed'));
  });

  it('drops Open Nexus Accounting everywhere and the search on PFS (Oct 7)', async () => {
    const { unmount } = render(<Harness start="budget" />);
    await screen.findByTestId('tab-budget');
    expect(screen.queryByRole('button', { name: /Open Nexus Accounting/ })).toBeNull();
    // Chat 10/26, item 13: the search is an icon that opens into the box.
    fireEvent.click(screen.getByRole('button', { name: 'Search the Ledger' }));
    expect(screen.getByRole('textbox', { name: 'Search the ledger' })).toBeTruthy();
    unmount();
    render(<Harness start="pfs" />);
    await screen.findByTestId('tab-pfs');
    expect(screen.queryByRole('button', { name: 'Search the Ledger' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Search the ledger' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Open Nexus Accounting/ })).toBeNull();
  });

  it('opens the Import Hub statement converter, without the old ledger setup cards (Oct 14)', async () => {
    render(<Harness start="imports" />);
    expect(await screen.findByText('Upload a Statement')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Scan the Ledger/ })).toBeNull();
    expect(screen.queryByText(/MRI - Income Roll/)).toBeNull();
  });

  it('opens a statement straight from the Reports menu (Oct 14, Urmi)', async () => {
    render(<Harness start="overview" />);
    await choose(/^Reports/, 'Financial Statements', 'Balance Sheet');
    expect(screen.getByTestId('sub').textContent).toBe('rpt-balance-sheet');
    expect((await screen.findByTestId('tab-reports')).getAttribute('data-report')).toBe('balance-sheet');
  });

  it('keeps Intercompany and Investments under Financing and out of Tools (Oct 14, Charmi)', async () => {
    render(<Harness start="loans" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Financing/ }));
    for (const item of ['Loans', 'Intercompany', 'Investments']) expect(screen.getByRole('menuitem', { name: item })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Intercompany' }));
    expect(await screen.findByTestId('tab-intercompany')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Tools/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reference Data' }));
    await waitFor(() => expect(screen.getByTestId('tab-data').getAttribute('data-exclude')).toBe('loans,holdings'));
  });

  it('has Reclassify Transactions first under Tools and not under Trackers (Neil, 12/24/2026)', async () => {
    render(<Harness start="overview" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Trackers/ }));
    expect(menuLabels('Trackers')).not.toContain('Reclassify Transactions');
    fireEvent.click(screen.getByRole('button', { name: /^Tools/ }));
    expect(menuLabels('Tools')).toEqual(['Reclassify Transactions', 'Reference Data', 'Access', 'Allocations', 'Import Hub']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reclassify Transactions' }));
    expect(screen.getByTestId('sub').textContent).toBe('reclassify');
    expect(await screen.findByTestId('tab-reclassify')).toBeTruthy();
  });

  it('keeps Reclassify Transactions for Accounting at Full only', async () => {
    role.full = false;
    render(<Harness start="reclassify" />);
    await waitFor(() => expect(screen.getByTestId('sub').textContent).toBe('overview'));
    expect(screen.queryByTestId('tab-reclassify')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Tools/ }));
    expect(menuLabels('Tools')).toEqual(['Reference Data', 'Allocations', 'Import Hub']);
  });

  it('has Ask My Accountant and Management Fees under Trackers, Personal Financial Statements under Financial Statements', async () => {
    render(<Harness start="overview" />);
    await choose(/^Trackers/, 'Ask My Accountant');
    expect(screen.getByTestId('sub').textContent).toBe('ama');
    expect((await screen.findByTestId('tab-ama')).getAttribute('data-limited')).toBe('no');
    await choose(/^Trackers/, 'Management Fees');
    expect(await screen.findByTestId('tab-mgmt-fees')).toBeTruthy();
    expect(screen.queryByTestId('tab-ama')).toBeNull();
    await choose(/^Reports/, 'Financial Statements', 'Personal Financial Statements');
    expect(await screen.findByTestId('tab-pfs')).toBeTruthy();
  });

  it('gives a limited person Ask My Accountant and Management Fees too', async () => {
    role.limited = true;
    render(<Harness start="ama" />);
    expect((await screen.findByTestId('tab-ama')).getAttribute('data-limited')).toBe('yes');
    fireEvent.click(screen.getByRole('button', { name: /^Trackers/ }));
    expect(menuLabels('Trackers')).toEqual(['Recurring Overview', 'Income Roll', 'Expense Roll', 'Management Fees', 'Ask My Accountant', 'Budgets']);
  });

  it('sends header search words to Reports, and the same box drives Reports there', async () => {
    vi.useFakeTimers();
    try {
      render(<Harness start="budget" />);
      await act(async () => { await Promise.resolve(); });
      fireEvent.click(screen.getByRole('button', { name: 'Search the Ledger' }));
      const box = screen.getByRole('textbox', { name: 'Search the ledger' });
      fireEvent.change(box, { target: { value: 'chase' } });
      await act(async () => { vi.advanceTimersByTime(700); });
      // Oct 23: `reports` is the Report Center; the words land on the statements (Income Statement).
      expect(screen.getByTestId('sub').textContent).toBe('rpt-pnl');
      expect(screen.getByTestId('tab-reports').textContent).toBe('search:chase');
      expect(screen.getByRole('textbox', { name: 'Search the ledger' }).value).toBe('chase');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends header search words from the Report Center to the statements too (Oct 23)', async () => {
    vi.useFakeTimers();
    try {
      render(<Harness start="reports" />);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('tab-report-center')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Search the Ledger' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Search the ledger' }), { target: { value: 'sunbelt' } });
      await act(async () => { vi.advanceTimersByTime(700); });
      expect(screen.getByTestId('sub').textContent).toBe('rpt-pnl');
      expect(screen.getByTestId('tab-reports').textContent).toBe('search:sunbelt');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the Report Center and the Report Builder from the top of Reports (Oct 23, item 05)', async () => {
    render(<Harness start="overview" />);
    await choose(/^Reports/, 'Report Center');
    expect(screen.getByTestId('sub').textContent).toBe('reports');
    const center = await screen.findByTestId('tab-report-center');
    expect(screen.queryByTestId('tab-reports')).toBeNull();
    expect(center.getAttribute('data-groups')).toBe('Report Center|Financial Statements|Ledger & Banking|Budget vs. Actual|Review|Payroll|Trackers');
    // A memorized report opened from the catalogue lands on its statement.
    fireEvent.click(screen.getByRole('button', { name: 'Open Memorized' }));
    expect(screen.getByTestId('sub').textContent).toBe('rpt-balance-sheet');
    expect((await screen.findByTestId('tab-reports')).getAttribute('data-report')).toBe('balance-sheet');
    await choose(/^Reports/, 'Report Builder');
    expect(screen.getByTestId('sub').textContent).toBe('report-builder');
    expect((await screen.findByTestId('tab-report-builder')).getAttribute('data-edit')).toBe('yes');
  });

  it('gives a limited person the Report Center and the Report Builder', async () => {
    role.limited = true;
    render(<Harness start="report-builder" />);
    expect(await screen.findByTestId('tab-report-builder')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Reports/ }));
    expect(menuLabels('Reports')).toEqual(['Report Center', 'Report Builder', 'Packages', 'Financial Statements', 'Ledger & Banking', 'Budget vs. Actual', 'Review', 'Tax Returns']);
  });

  // 12/09/2026 (Neil): no page line under the header - the lit tab names the
  // page in the menu's words.
  it('names the page in the lit tab, not in a line of its own', async () => {
    const { unmount } = render(<Harness start="mre" />);
    await screen.findByTestId('tab-mre');
    expect(screen.queryByRole('navigation', { name: 'This page' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Trackers/ }).textContent).toBe('TrackersExpense Roll');
    unmount();
    render(<Harness start="rpt-bank-activity:11310:32000:2026-09-01:2026-09-30" />);
    await screen.findByTestId('tab-reports');
    expect(screen.getByRole('button', { name: /^Reports/ }).textContent).toBe('ReportsBank Activity');
  });

  it('opens Tax Returns, keeps a return\'s own address, and lands the retired draft reports there (Neil, 12/22/2026)', async () => {
    const { unmount } = render(<Harness start="tax-returns:2025:90000" />);
    expect((await screen.findByTestId('tab-tax')).getAttribute('data-sub')).toBe('tax-returns:2025:90000');
    expect(screen.getByRole('button', { name: /^Reports/ }).textContent).toBe('ReportsTax Returns');
    unmount();
    render(<Harness start="rpt-tax-1065-l" />);
    expect((await screen.findByTestId('tab-tax')).getAttribute('data-sub')).toBe('tax-returns');
  });

  it('names nothing for a link that no menu holds', async () => {
    render(<Harness start="rpt-budget" />);   // the plain Income Statement (rpt-pnl) is in the menu since 11/12/2026
    await screen.findByTestId('tab-reports');
    expect(screen.queryByRole('navigation', { name: 'This page' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Reports/ }).textContent).toBe('Reports');
  });
});
