import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// Render-smoke for the Accounting view (first one; CLAUDE.md asks for one on
// high-risk views). The tabs themselves are stubbed - what is pinned here is
// the view's own logic: which tabs a person gets, where a visit with no tab
// lands (Overview, or Reports for an entity-limited reader - the phone menu
// now relies on this, Oct 1), and the header search handing its words to
// Reports.

const apiMock = vi.hoisted(() => ({ getMyAccountingAccess: vi.fn(), markAccountingOpened: vi.fn(() => Promise.resolve()), getAccountingPrefs: vi.fn(async () => ({ prefs: {} })), saveAccountingPrefs: vi.fn(async () => ({})) }));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com', canAccessModule: (m) => m === 'accounting' }) }));
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => () => 'Neil Kadakia' }));
vi.mock('../components/accounting/ReportsTab', () => ({ default: ({ search }) => <div data-testid="reports">{`reports:${search?.text || ''}`}</div> }));
const center = vi.hoisted(() => ({ groups: null }));
vi.mock('../components/accounting/ReportCenter', () => ({ default: ({ groups }) => { center.groups = groups; return <div data-testid="report-center">report-center</div>; } }));
vi.mock('../components/accounting/PackagesTab', () => ({ default: () => <div>packages-tab</div> }));
vi.mock('../components/accounting/AccessTab', () => ({ default: () => <div>access-tab</div> }));
vi.mock('../components/accounting/PfsTab', () => ({ default: () => <div>pfs-tab</div> }));
vi.mock('../components/accounting/MriTab', () => ({ default: () => <div>mri-tab</div> }));
vi.mock('../components/accounting/dashboard/DashContext', () => ({ DashProvider: ({ children }) => <div data-testid="dash-provider">{children}</div> }));
vi.mock('../components/accounting/dashboard/nav', () => ({ DashNav: { Provider: ({ children }) => children } }));
vi.mock('../components/accounting/dashboard/OverviewTab', () => ({ default: () => <div>overview-tab</div> }));
vi.mock('../components/accounting/dashboard/CashTab', () => ({ default: () => <div>cash-tab</div> }));
vi.mock('../components/accounting/dashboard/PerformanceTab', () => ({ default: () => <div>performance-tab</div> }));
vi.mock('../components/accounting/dashboard/CloseTab', () => ({ default: () => <div>close-tab</div> }));
vi.mock('../components/accounting/dashboard/DataTab', () => ({ default: () => <div>data-tab</div> }));

import Accounting from './Accounting';

// A tab's own name: the lit dropdown also names the page picked (12/09/2026), which is not part of it.
const tabNames = () => screen.getAllByRole('button').map((b) => {
  const c = b.cloneNode(true);
  c.querySelector('.tab-group-current')?.remove();
  return c.textContent.trim();
}).filter((t) => t && !/Clear search/.test(t));

beforeEach(() => { vi.clearAllMocks(); });

describe('Accounting view', () => {

  // 11/11/2026 (Neil approved picture 2): two levels with every name spelled
  // out, a Trackers menu for the working tools, and the catalogue keeps
  // listing what moved out of Reports. Keys never change.
  it('draws Reports two levels deep (the Income Statement three), adds Trackers, and keeps the moved tools in All Reports', async () => {
    apiMock.getMyAccountingAccess.mockResolvedValue({ limited: false });
    render(<Accounting activeSub="reports" onSubChange={() => {}} />);
    expect(await screen.findByTestId('report-center')).toBeTruthy();
    expect(tabNames()).toEqual(expect.arrayContaining(['Reports', 'Trackers']));
    const keys = (g) => g.items.map((i) => i.key);
    const byKey = Object.fromEntries(center.groups.map((g) => [g.key, g]));
    expect(center.groups.map((g) => g.key)).toEqual(['grp-center', 'grp-financial', 'grp-banking', 'grp-budget', 'grp-audit', 'grp-payroll', 'trackers']);
    expect(keys(byKey['grp-center'])).toEqual(['reports', 'report-builder', 'packages', 'tax-returns']);
    // One flyout inside a flyout, and only one: the Income Statement's views
    // (Neil, 12/10/2026 - "it's all related to the income statement").
    const nested = center.groups.flatMap((g) => g.items.filter((i) => i.items).map((i) => i.key));
    expect(nested).toEqual(['grp-income']);
    expect(byKey['grp-financial'].label).toBe('Financial Statements');
    expect(keys(byKey['grp-financial']).slice(0, 3)).toEqual(['grp-income', 'rpt-balance-sheet', 'rpt-trial-balance']);
    const income = byKey['grp-financial'].items.find((i) => i.key === 'grp-income');
    expect(keys(income)).toEqual(['rpt-pnl', 'rpt-pnl-t12', 'rpt-pnl-ytd-py', 'rpt-pnl-mom', 'rpt-pnl-customer', 'rpt-pnl-job', 'rpt-pnl-department']);
    expect(income.items.find((i) => i.key === 'rpt-pnl-t12')).toMatchObject({ label: 'Last 12 Months', pageLabel: 'Income Statement - Last 12 Months' });
    expect(keys(byKey['grp-banking'])).toEqual(['rpt-general-ledger', 'rpt-vendor-spend', 'rpt-bank-activity', 'rpt-card-activity', 'manual-je']);
    expect(keys(byKey['grp-audit'])).toEqual(['rpt-flux', 'profitability']);
    expect(byKey.trackers.items.map((i) => [i.key, i.label])).toEqual([
      ['recurring', 'Recurring Overview'], ['mri', 'Income Roll'], ['mre', 'Expense Roll'],
      ['mgmt-fees', 'Management Fees'], ['ama', 'Ask My Accountant'], ['budget', 'Budgets'],
    ]);
  });
  it('lands on Overview with every tab when the reader is not limited', async () => {
    apiMock.getMyAccountingAccess.mockResolvedValue({ limited: false });
    const onSubChange = vi.fn();
    render(<Accounting activeSub={undefined} onSubChange={onSubChange} />);
    expect(await screen.findByText('overview-tab')).toBeTruthy();
    // The strip is grouped now (Oct 7): the Dashboard group leads (since
    // 12/09/2026 it names the page picked beside its own name), and the
    // Reports group is there for everyone.
    expect(tabNames()[0]).toBe('Dashboard');
    expect(tabNames()).toContain('Reports');
    await waitFor(() => expect(onSubChange).toHaveBeenCalledWith('overview'));
  });

  it('gives an entity-limited reader Reports, Packages and MRI, and lands on Reports', async () => {
    apiMock.getMyAccountingAccess.mockResolvedValue({ limited: true });
    const onSubChange = vi.fn();
    render(<Accounting activeSub={undefined} onSubChange={onSubChange} />);
    // Oct 23: `reports` is the Report Center, the catalogue of every report.
    expect(await screen.findByTestId('report-center')).toBeTruthy();
    // No Dashboard group for an entity-limited reader: Reports leads, on the Report Center.
    expect(tabNames()[0]).toBe('Reports');
    expect(tabNames().some((t) => /^Dashboard/.test(t))).toBe(false);
    await waitFor(() => expect(onSubChange).toHaveBeenCalledWith('reports'));
    // Links made before the rename still land.
    render(<Accounting activeSub="leasing" onSubChange={() => {}} />);
    expect(await screen.findByText('mri-tab')).toBeTruthy();
  });

  // 11/11/2026 (speed pass): the dashboard provider fires ten ledger reads the
  // moment it mounts, so only the screens that read it get it.
  it('loads the dashboard figures only on the dashboard and its data grids', async () => {
    apiMock.getMyAccountingAccess.mockResolvedValue({ limited: false });
    const { unmount } = render(<Accounting activeSub="rpt-balance-sheet" onSubChange={() => {}} />);
    expect(await screen.findByTestId('reports')).toBeTruthy();
    expect(screen.queryByTestId('dash-provider')).toBeNull();
    unmount();
    render(<Accounting activeSub="cash" onSubChange={() => {}} />);
    expect(await screen.findByText('cash-tab')).toBeTruthy();
    expect(screen.getByTestId('dash-provider')).toBeTruthy();
  });

  it('shows a skeleton, never nothing, while access is being asked', () => {
    apiMock.getMyAccountingAccess.mockReturnValue(new Promise(() => {}));
    const { container } = render(<Accounting activeSub="overview" onSubChange={() => {}} />);
    // No page title any more (Neil, 11/06/2026): the module bar names the tab.
    expect(container.querySelector('.nx-skel')).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Overview' })).toBeNull();
  });

  it('hands the words typed in the header search to Reports', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.getMyAccountingAccess.mockResolvedValue({ limited: false });
    const onSubChange = vi.fn();
    render(<Accounting activeSub="cash" onSubChange={onSubChange} />);
    await screen.findByText('cash-tab');
    fireEvent.click(screen.getByRole('button', { name: 'Search the Ledger' }));   // an icon since chat 10/26, item 13
    fireEvent.change(screen.getByLabelText('Search the ledger'), { target: { value: 'sunbelt' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    // Oct 23: the statements screen, on the Income Statement (`reports` is the Report Center now).
    expect(onSubChange).toHaveBeenCalledWith('rpt-pnl');
    vi.useRealTimers();
  });

  // 12/06/2026 (Accounting UI pass, step 1 - One Page Frame): a screen with no
  // toolbar of its own keeps the search out of a row of its own (it sits in the
  // page's top padding until a screen's first row offers a slot). 12/09/2026:
  // no page line under the header - the lit tab names the page.
  it('keeps the ledger search off a row of its own when the screen has no toolbar', async () => {
    apiMock.getMyAccountingAccess.mockResolvedValue({ limited: false });
    const { container } = render(<Accounting activeSub="cash" onSubChange={() => {}} />);
    await screen.findByText('cash-tab');
    expect(screen.getByRole('button', { name: 'Search the Ledger' }).closest('.acct-line-search')).toBeTruthy();
    expect(container.querySelector('.acct-page-line')).toBeNull();
  });

  // Oct 24 (bundle budget): every screen is fetched the first time it is
  // opened. A screen imported up front again would put it back in the
  // Accounting file, which had grown past its 1,000 KB budget.
  it('carries only the header, bar and dashboard helpers - every screen loads on first open', async () => {
    const src = (await import('./Accounting.jsx?raw')).default;
    const upFront = [...src.matchAll(/^import .* from '\.\.\/components\/accounting\/([^']+)';\r?$/gm)].map((m) => m[1]).sort();
    // ModuleSearch (the header search, chat 10/26 item 13) brings reportControls' `control` with it, as before;
    // LedgerSyncNote (12/29/2026) is one line of text, on whichever screen is open.
    // the search's toolbar slot (BarSearchSlotContext, 11/06/2026) comes from the same module - nothing new loads.
    expect(upFront).toEqual(['LedgerSyncNote', 'ModuleSearch', 'assumptions', 'dashboard/DashContext', 'dashboard/nav', 'drill', 'fullScreen', 'prefs', 'reportControls', 'reportModel']);
    expect(src).toMatch(/const OverviewTab = screen\(/);
  });
});
