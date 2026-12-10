import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';

// Accounting > Reporting > Profitability (Oct 15): renders the sheet, opens a
// figure into its accounts, and an account drills into Reports.

const fig = (o) => ({ revenue: 1050, opex: 300, noi: 750, noiMargin: 71.43, interest: 100, da: 150, netIncome: 500, netMargin: 47.62, debtService: 180, cashFlowAfterDebt: 570, ...o });
const sheet = {
  from: '2026-01-01', to: '2026-12-31', priorFrom: '2025-01-01', priorTo: '2025-12-31', book: 'accrual', months: 12, expand: false, notes: [],
  rows: [{
    code: '15000', name: 'Sunset Plaza', parent: null,
    current: { ...fig(), accounts: { revenue: [{ account: '40100', title: 'Rental Income', amount: 1050 }], opex: [{ account: '60100', title: 'Repairs', amount: 300 }], interest: [], da: [] } },
    prior: fig({ netIncome: 600 }), change: { netIncome: { amount: -100, pct: -16.67 }, noi: { amount: 0, pct: 0 }, revenue: { amount: 0, pct: 0 }, cashFlowAfterDebt: { amount: 0, pct: 0 } },
  }],
  totals: { current: fig(), prior: fig({ netIncome: 600 }), change: { netIncome: { amount: -100, pct: -16.67 } } },
};

vi.mock('../../api', () => ({
  api: {
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Sunset Plaza' }] })),
    getProfitability: vi.fn(async () => sheet),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
    searchAccountingLedger: vi.fn(async () => ({ rows: [{ line_id: 'l1', entry_id: 'e1', entry_no: 'AR-7', entry_date: '2026-03-01', gl_code: '40100', account_name: 'Rental Income', description: 'March rent', debit: 0, credit: 1050 }], total: 1 })),
  },
}));
vi.mock('./drill', () => ({ requestReportDrill: vi.fn() }));

import ProfitabilityReport from './ProfitabilityReport';
import { api } from '../../api';
import { requestReportDrill } from './drill';
import { changeExplain, changePctExplain, sideExplain, groupExplain } from './profitabilityExplain';
import { addsUp } from './explainModel';
import { TOTAL_CODE } from './profitabilityModel';

beforeEach(() => { vi.clearAllMocks(); });

describe('ProfitabilityReport', () => {
  it('renders the sheet with the prior-year comparison', async () => {
    render(<ProfitabilityReport />);
    expect(await screen.findByText('Sunset Plaza')).toBeTruthy();
    expect(screen.getByText('Profitability Sheet')).toBeTruthy();
    expect(screen.getByText('Prior Year Net Income')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: /^Cash Flow After Debt Service/ })).toBeTruthy();
    expect(screen.getAllByText('(16.7%)').length).toBeGreaterThan(0);
    expect(api.getProfitability).toHaveBeenCalledWith(expect.stringMatching(/^\d{4}-01-01$/), expect.stringMatching(/^\d{4}-12-31$/), { locations: [], book: 'accrual', expand: false });
  });

  it('opens NOI into its accounts and an account into the ledger', async () => {
    render(<ProfitabilityReport />);
    fireEvent.click(await screen.findByRole('button', { name: 'NOI for Sunset Plaza' }));
    const panel = screen.getByRole('region', { name: 'Accounts Behind the Figure' });
    expect(within(panel).getByText('Repairs')).toBeTruthy();
    expect(within(panel).getByText('(300.00)')).toBeTruthy();
    // The account number opens the same side panel as its amount, never a jump to Reports.
    fireEvent.click(within(panel).getByRole('button', { name: '40100' }));
    expect(await screen.findByRole('dialog', { name: '40100 Rental Income, Sunset Plaza' })).toBeTruthy();
    expect(requestReportDrill).not.toHaveBeenCalled();
  });

  it('the Total row opens into the accounts of every entity on the sheet', async () => {
    render(<ProfitabilityReport />);
    fireEvent.click(await screen.findByRole('button', { name: 'NOI for Total' }));
    const panel = screen.getByRole('region', { name: 'Accounts Behind the Figure' });
    expect(within(panel).getByText('Repairs')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Lines behind 40100 Rental Income' }));
    await screen.findByRole('dialog', { name: '40100 Rental Income, All Entities' });
    expect(api.searchAccountingLedger).toHaveBeenCalledWith({ account: '40100', locations: '15000', from: '2026-01-01', to: '2026-12-31', book: 'accrual', offset: 0, limit: 500 });
  });

  // Call of 10/27 with Charmi, item 17: an account amount opens its lines on the right; the columns resize.
  it('an account amount opens its ledger lines in the side panel, and every column resizes', async () => {
    render(<ProfitabilityReport />);
    await screen.findByText('Sunset Plaza');
    for (const c of ['Entity', 'Revenue', 'NOI', 'Debt Service', 'Prior Year', 'Change %']) expect(screen.getByRole('separator', { name: `Resize the ${c} column` })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Revenue for Sunset Plaza' }));
    const region = screen.getByRole('region', { name: 'Accounts Behind the Figure' });
    fireEvent.click(within(region).getByRole('button', { name: 'Lines behind 40100 Rental Income' }));
    const panel = await screen.findByRole('dialog', { name: '40100 Rental Income, Sunset Plaza' });
    expect(await within(panel).findByRole('button', { name: 'AR-7' })).toBeTruthy();
    expect(api.searchAccountingLedger).toHaveBeenCalledWith({ account: '40100', location: '15000', from: '2026-01-01', to: '2026-12-31', book: 'accrual', offset: 0, limit: 500 });
    fireEvent.click(within(panel).getByRole('button', { name: /Open in Reports/ }));
    expect(requestReportDrill).toHaveBeenCalledWith({ account: '40100', accountName: 'Rental Income', from: '2026-01-01', to: '2026-12-31', entity: '15000', book: 'accrual' });
  });

  it('asks again with sub-entities', async () => {
    render(<ProfitabilityReport />);
    await screen.findByText('Sunset Plaza');
    fireEvent.click(screen.getByLabelText('Show Sub-Entities'));
    expect(api.getProfitability).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), { locations: [], book: 'accrual', expand: true });
  });

  // Charmi 10/28, round 4: the date boxes read MM/DD/YYYY whatever the PC's region, and send the same ISO dates.
  it('shows the dates as MM/DD/YYYY and sends a picked day as the same ISO date', async () => {
    const y = new Date().getFullYear();
    const { container } = render(<ProfitabilityReport />);
    await screen.findByText('Sunset Plaza');
    expect(container.querySelector('input[type="date"]')).toBeNull();
    expect(screen.getByTitle('From').textContent).toBe(`01/01/${y}`);
    expect(screen.getByTitle('To').textContent).toBe(`12/31/${y}`);
    fireEvent.click(screen.getByTitle('From'));
    fireEvent.click(screen.getByRole('button', { name: /^\d{2}\/15\/\d{4}$/ }));
    expect(screen.getByTitle('From').textContent).toBe(`01/15/${y}`);
    expect(screen.getByLabelText('Period').value).toBe('custom');
    expect(api.getProfitability).toHaveBeenLastCalledWith(`${y}-01-15`, `${y}-12-31`, { locations: [], book: 'accrual', expand: false });
  });

  // Neil, 12/10/2026: Change $ and % are worked out - they open how, and each side opens its accounts and lines.
  it('opens how Change $ is worked out, down to the ledger lines of one side', async () => {
    render(<ProfitabilityReport />);
    fireEvent.click(await screen.findByRole('button', { name: /^Change \$ for Sunset Plaza/ }));
    let ex = await screen.findByTestId('acct-explain');
    expect(within(ex).getByText('This period Net Income')).toBeTruthy();
    expect(within(ex).getByText('Less prior year Net Income')).toBeTruthy();
    fireEvent.click(within(ex).getByRole('button', { name: /^This period Net Income:/ }));
    ex = await screen.findByTestId('acct-explain');
    expect(within(ex).getByText('Less Operating Expenses')).toBeTruthy();
    fireEvent.click(within(ex).getByRole('button', { name: /^Revenue:/ }));
    ex = await screen.findByTestId('acct-explain');
    fireEvent.click(within(ex).getByRole('button', { name: /^40100 Rental Income:/ }));
    await waitFor(() => expect(api.searchAccountingLedger).toHaveBeenCalled());
    expect(api.searchAccountingLedger.mock.calls[0][0]).toMatchObject({ account: '40100', location: '15000', from: '2026-01-01', to: '2026-12-31', book: 'accrual' });
  });

  it('opens how Change % is worked out, on an entity and on the Total', async () => {
    render(<ProfitabilityReport />);
    fireEvent.click(await screen.findByRole('button', { name: /^Change % for Total/ }));
    const ex = await screen.findByTestId('acct-explain');
    expect(within(ex).getByTestId('acct-explain-result').textContent).toContain('(16.7%)');
  });

  it('says what went wrong', async () => {
    api.getProfitability.mockRejectedValueOnce(new Error('Accounting service: down'));
    render(<ProfitabilityReport />);
    expect(await screen.findByText('Accounting service: down')).toBeTruthy();
  });
});

describe('profitabilityExplain', () => {
  const consistent = (o) => {
    const noi = (o.revenue ?? 1050) - (o.opex ?? 300);
    return { ...fig(o), noi, netIncome: noi - 100 - 150, cashFlowAfterDebt: noi - 180 };
  };
  const row = {
    code: '15000', name: 'Sunset Plaza', parent: null,
    current: { ...fig(), accounts: { revenue: [{ account: '40100', title: 'Rental Income', amount: 1000 }, { account: '40200', title: 'Fees', amount: 50 }], opex: [{ account: '60100', title: 'Repairs', amount: 300 }], interest: [{ account: '80100', title: 'Interest', amount: 100 }], da: [{ account: '85000', title: 'Depreciation', amount: 150 }] } },
    prior: { ...consistent({ revenue: 1150 }), accounts: { revenue: [{ account: '40100', title: 'Rental Income', amount: 1150 }], opex: [{ account: '60100', title: 'Repairs', amount: 300 }], interest: [{ account: '80100', title: 'Interest', amount: 100 }], da: [{ account: '85000', title: 'Depreciation', amount: 150 }] } },
    change: { netIncome: { amount: -100, pct: -16.67 }, noi: { amount: -100, pct: -11.76 }, revenue: { amount: -100, pct: -8.7 }, cashFlowAfterDebt: { amount: -100, pct: -14.93 } },
  };
  const ctx = { rows: [row], totals: { current: row.current, prior: row.prior, change: row.change }, from: '2026-01-01', to: '2026-12-31', priorFrom: '2025-01-01', priorTo: '2025-12-31', book: 'accrual', entityLabel: 'All Entities' };

  it('adds up at every step, for every Compare On figure, on a row and on the Total', () => {
    for (const r of [row, { code: TOTAL_CODE, name: 'Total' }]) {
      for (const key of ['netIncome', 'noi', 'revenue', 'cashFlowAfterDebt']) {
        expect(addsUp(changeExplain(r, ctx, key).sections[0])).toBe(true);
        for (const period of ['current', 'prior']) expect(addsUp(sideExplain(r, ctx, period, key).sections[0])).toBe(true);
      }
      for (const period of ['current', 'prior']) for (const g of ['revenue', 'opex', 'interest', 'da']) expect(addsUp(groupExplain(r, ctx, period, g).sections[0])).toBe(true);
    }
    expect(changePctExplain(row, ctx, 'netIncome').result.text).toBe('(16.7%)');
  });

  it('opens the Total\'s account lines across every entity', () => {
    const g = groupExplain({ code: TOTAL_CODE, name: 'Total' }, ctx, 'prior', 'revenue');
    expect(g.sections[0].rows[0].open.queries[0]).toMatchObject({ account: '40100', locations: '15000', from: '2025-01-01', to: '2025-12-31' });
  });
});
