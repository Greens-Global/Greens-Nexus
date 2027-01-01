import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { buildLedger } from '../../../accounting/dashboard/model/ledger';
import { partnerSummary, valuation } from '../../../accounting/dashboard/model/capital';

// Debt & Capital and the Cash Trend (Neil, 12/10/2026: "It's critical we can
// drill down everything and see how these numbers are calculated"): a figure
// opens how it is worked out on the right.

const L = buildLedger({
  accounts: [{ id: '1000', gl: '1000', name: 'Operating Bank', section: 'asset', cash: true }],
  rows: ['2026-08', '2026-09', '2026-10'].map((m) => ({ a: '1000', m, d: 1000, c: 0 })),
  open: [{ a: '1000', b: 5000 }], from: '2026-08-01', to: '2026-10-31',
});
const loans = [{ id: 1, lender: 'First Bank', entity_code: 'E1', balance: 800000, rate_pct: 6.5, maturity: '2027-03-31', monthly_pi: 5000, is_active: true }];
const noiT12Rows = [{ code: 'E1', name: 'Greens One', assetType: 'Self Storage', revenue: 900000, expense: 400000, noi: 500000 }];
const dash = {
  period: '2026-10', fromKey: '2026-10', book: 'accrual', scope: 'ALL', loading: false, ledger: L, ledgerNc: null, entities: [], noiT12Rows,
  ix: { byCode: new Map([['E1', { name: 'Greens One' }]]), isPartner: () => false, rootOf: (c) => c },
  m: (v) => `$${Math.round(v).toLocaleString('en-US')}`, cashSplit: { onHand: 0 },
};
vi.mock('./DashContext', () => ({ useBooksDown: () => false, useDash: () => dash }));
const summary = partnerSummary([{ id: 1, entity_code: 'E1', class_name: 'Class A', capital: 1000000, ownership: 1, distribution: 6000, frequency: 'M' }], '2026-10');
const v = valuation(new Map([['Self Storage', 500000]]), [{ asset_type: 'Self Storage', cap_rate: 0.06 }], 800000);
vi.mock('./hooks', () => ({
  useLoans: () => ({ loans, isLoading: false, failed: false }),
  usePartners: () => ({ summary, isLoading: false, failed: false }),
  useValuation: () => ({ v, isLoading: false, failed: false }),
  useHoldings: () => ({ holdings: [], mv: 0 }),
  useCashPlan: () => null,
  useTrend: () => [{ month: '2026-09', cash: 7000, ctlCash: 7000, ncCash: 0 }, { month: '2026-10', cash: 8000, ctlCash: 8000, ncCash: 0 }],
  useFeed: () => ({}), useForecastMonthly: () => null,
}));
vi.mock('./Charts', () => ({
  Bars: () => null,
  ColoredBars: () => null, Lines: () => null,
  AreaTrend: ({ onPick }) => <button type="button" onClick={() => onPick(1)}>Pick October</button>,
}));
vi.mock('../drill', () => ({ requestStatement: vi.fn() }));

const { MaturityWidget, PartnersWidget, ValuationWidget } = await import('./CapitalWidgets');
const { CashTrendWidget } = await import('./CashWidgets');
const { requestStatement } = await import('../drill');
afterEach(cleanup);
const panel = () => screen.getByTestId('cash-explain');

describe('PartnersWidget', () => {
  it('says the distributions are scheduled, and opens how', () => {
    render(<PartnersWidget />);
    expect(screen.queryByText('Distributions YTD')).toBeNull();
    expect(screen.getByText('Scheduled Distributions YTD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Scheduled distributions year to date/ }));
    expect(panel().textContent).toMatch(/Worked out, not paid/);
    expect(panel().textContent).toMatch(/\$6,000 a month × 10 months/);
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('$60,000');
  });

  it('the yield opens its formula', () => {
    render(<PartnersWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Annualized yield/ }));
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('7.2%');
  });
});

describe('ValuationWidget', () => {
  it('opens the implied value, then a class, then its NOI, then the Income Statement', () => {
    render(<ValuationWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Self Storage T12 NOI/ }));
    expect(panel().textContent).toMatch(/Greens One/);
    fireEvent.click(screen.getByRole('button', { name: /Greens One: \$500,000/ }));
    expect(requestStatement).toHaveBeenCalledWith({ entities: ['E1'], from: '2025-11-01', to: '2026-10-31', book: 'accrual' });
  });

  it('equity is value less debt', () => {
    render(<ValuationWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Equity/ }));
    expect(screen.getByTestId('cash-explain-result').textContent).toBe(`$${Math.round(v.value - v.debt).toLocaleString('en-US')}`);
  });
});

describe('MaturityWidget', () => {
  it('the weighted rate and the loans maturing soon open', () => {
    render(<MaturityWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Weighted rate/ }));
    expect(screen.getByTestId('cash-explain-result').textContent).toBe('6.50%');
    cleanup();
    render(<MaturityWidget />);
    fireEvent.click(screen.getByRole('button', { name: /^Maturing within 18 months/ }));
    expect(panel().textContent).toMatch(/First Bank/);
    expect(panel().textContent).toMatch(/Matures 03\/31\/2027/);
  });
});

describe('CashTrendWidget', () => {
  it('a month on the chart opens the cash behind it', () => {
    render(<CashTrendWidget />);
    fireEvent.click(screen.getByRole('button', { name: 'Pick October' }));
    expect(screen.getByText('Cash at 10/31/2026')).toBeTruthy();
    expect(panel().textContent).toMatch(/1000 Operating Bank/);
  });
});
