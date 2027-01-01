import { beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// The Investor Relations dashboard after the code review of 01/01/2027.
vi.mock('../api', () => ({ api: { getIrDashboard: vi.fn(), getIrFundsBooks: vi.fn(), seedIrDemoData: vi.fn(), removeIrSampleData: vi.fn() } }));
import { api } from '../api';
import DashboardTab from './DashboardTab';

const data = { fundCount: 2, totalCommitted: 1000, totalCalled: 900, calledPct: 50, totalUnfunded: 500, investorCount: 3, today: '2026-12-31', fundsByStatus: {}, sampleFunds: 0, canManageSample: false, upcomingCapitalCalls: [], recentDistributions: [], recentUpdates: [] };
const live = { allowed: true, asOf: '2026-12-31', deals: { a: { partnerCapital: 100 }, b: { error: 'x' } }, totals: { deals: 1, within: 0, missing: ['Austin'], partnerCapital: 100, bookEquity: 200, cash: 30 } };
beforeEach(() => { cleanup(); vi.clearAllMocks(); api.getIrDashboard.mockResolvedValue(data); api.getIrFundsBooks.mockResolvedValue({ allowed: false }); });
const show = () => render(<DashboardTab onOpenTab={() => {}} />);

it('names the deals missing from the live totals', async () => {
  api.getIrFundsBooks.mockResolvedValue(live);
  show();
  expect((await screen.findByRole('status')).textContent).toMatch(/1 of 2 linked deals could not be read and is not in these totals: Austin/);
  expect(screen.getByText(/1 linked deal,/)).toBeTruthy();
});

it('says the live read failed, and reads it again', async () => {
  api.getIrFundsBooks.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ ...live, totals: { ...live.totals, missing: [] } });
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByText(/could not be loaded/)).toBeNull());
  expect(screen.getByText(/Live From Intacct/)).toBeTruthy();
});

it('an announced distribution is not called distributed', async () => {
  api.getIrDashboard.mockResolvedValue({ ...data, recentDistributions: [
    { id: '1', title: 'Q4', totalAmount: 500, status: 'issued', paidAmount: 0 }, { id: '2', title: 'Q3', totalAmount: 400, status: 'issued', paidAmount: 100 }, { id: '3', title: 'Q2', totalAmount: 300, status: 'paid', paidAmount: 300 }] });
  show();
  expect(await screen.findByText('Issued, Not Paid Yet')).toBeTruthy();
  expect(screen.getByText(/^Issued, \$100.* paid$/)).toBeTruthy();
  expect(screen.getAllByText('Distributed')).toHaveLength(1);
});

it('a call due today in California is not overdue', async () => {
  api.getIrDashboard.mockResolvedValue({ ...data, upcomingCapitalCalls: [{ id: 'c', title: 'Call 1', dueDate: '2026-12-31', pendingAmount: 10 }, { id: 'd', title: 'Call 2', dueDate: '2026-12-30', pendingAmount: 10 }] });
  show();
  expect(await screen.findByText('Collecting')).toBeTruthy();
  expect(screen.getAllByText('Overdue')).toHaveLength(1);
});

it('the sample data buttons show only to someone the server lets press them', async () => {
  api.getIrDashboard.mockResolvedValue({ ...data, sampleFunds: 3 });
  show();
  expect(await screen.findByText(/3 sample deals are still here/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Remove Sample Data/ })).toBeNull();
  cleanup();
  api.getIrDashboard.mockResolvedValue({ ...data, fundCount: 0, canManageSample: true });
  show();
  expect(await screen.findByRole('button', { name: /Load Sample Portfolio/ })).toBeTruthy();
});
