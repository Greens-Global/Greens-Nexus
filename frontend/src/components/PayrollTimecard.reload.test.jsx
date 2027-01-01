import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import { QueryClientProvider, QueryClient } from '@tanstack/react-query';

// A reload lands back on the same card (Charmi, Oct 16): the manager's Payroll
// view reopens the employee and period that were open, not the first person
// on the list and the current period.

const timePayroll = vi.fn(() => Promise.resolve({ payType: 'hourly', email: 'amy@x.com', days: [], totals: {} }));
const timeTeam = vi.hoisted(() => ({ fail: false }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ can: () => true, myLevel: 5, myEmail: 'hr@x.com', myGrantedModules: new Map(), canAccessModule: () => true, isExternal: false }),
}));
vi.mock('../api', () => {
  const api = new Proxy({}, { get: (_, key) => key === 'timePayroll' ? timePayroll
    : key === 'timeTeam' && timeTeam.fail ? () => Promise.reject(new Error('The team did not answer.'))
    : key === 'timeTeam' ? () => Promise.resolve({ rows: [{ email: 'aarav@x.com', name: 'Aarav Mehta' }, { email: 'amy@x.com', name: 'Amy Bolanos' }] })
    : () => Promise.resolve([]) });
  return { api, default: api };
});

afterEach(() => { cleanup(); sessionStorage.clear(); timePayroll.mockClear(); });

const mount = async () => {
  const PayrollTimecard = (await import('./PayrollTimecard')).default;
  return render(<QueryClientProvider client={new QueryClient()}>
    <PayrollTimecard toastOk={() => {}} toastErr={() => {}} />
  </QueryClientProvider>);
};

describe('the Payroll view after a reload', () => {
  it('reopens the employee and period that were open', async () => {
    sessionStorage.setItem('nexus.payroll.last', JSON.stringify({ email: 'amy@x.com', start: '2026-09-23', payType: 'hourly' }));
    await mount();
    await waitFor(() => expect(timePayroll).toHaveBeenCalled());
    expect(timePayroll.mock.calls[0].slice(0, 2)).toEqual(['amy@x.com', '2026-09-20']);
    expect(await screen.findByText('Deducted Time')).toBeTruthy();
    // Someone no longer on the list is not kept.
    cleanup();
    sessionStorage.setItem('nexus.payroll.last', JSON.stringify({ email: 'gone@x.com', start: '2026-09-23', payType: 'hourly' }));
    timePayroll.mockClear();
    await mount();
    await waitFor(() => expect(timePayroll).toHaveBeenCalledWith('aarav@x.com', expect.any(String), expect.any(String), false));
  }, 20000);
});

// Workday review, 12/31/2026: a failed read looked like an empty team or a
// skeleton that never ended.
describe('the Payroll view when a read fails', () => {
  afterEach(() => { timeTeam.fail = false; timePayroll.mockReset().mockResolvedValue({ payType: 'hourly', email: 'amy@x.com', days: [], totals: {} }); });

  it('says the team could not be loaded, never "No one on your team yet"', async () => {
    timeTeam.fail = true;
    await mount();
    expect((await screen.findAllByText(/The team did not answer\./)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/No one on your team yet/)).toBeNull();
    timeTeam.fail = false;
    fireEvent.click(screen.getAllByRole('button', { name: 'Try Again' })[0]);
    expect(await screen.findByText('Deducted Time')).toBeTruthy();
  }, 20000);

  it('a card that fails offers Try Again; a refresh that fails keeps the card', async () => {
    sessionStorage.setItem('nexus.payroll.last', JSON.stringify({ email: 'amy@x.com', start: '2026-07-01', payType: 'hourly' }));
    timePayroll.mockRejectedValue(new Error('The card did not answer.'));
    await mount();
    expect(await screen.findByText(/The card did not answer\./)).toBeTruthy();
    expect(screen.queryByTestId('ts-skeleton')).toBeNull();
    timePayroll.mockResolvedValue({ payType: 'hourly', email: 'amy@x.com', days: [], totals: {} });
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText('Deducted Time')).toBeTruthy();
    timePayroll.mockRejectedValue(new Error('Restarting.'));
    await act(async () => { window.dispatchEvent(new CustomEvent('nexus:timeclock-changed')); });
    expect(await screen.findByText(/may be out of date\. Restarting\./)).toBeTruthy();
    expect(screen.getByText('Deducted Time')).toBeTruthy();
  }, 20000);
});
