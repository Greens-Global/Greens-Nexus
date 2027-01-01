import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Somebody marked out reads on their own Time Sheet (Neil, 12/31/2026): the
// day without punches says Did Not Show, or Sick, instead of "No punches".
const cardFor = (start) => {
  const day = (n) => { const d = new Date(`${start}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
  return {
    payType: 'hourly', email: 'me@x.com', name: 'Me', periodStart: start, periodEnd: day(13), rate: 20, rateSet: true, overtimeRule: 'ca',
    days: [], outMarks: { [day(0)]: 'Did Not Show', [day(1)]: 'Sick' },
    totals: { regMin: 0, otMin: 0, dtMin: 0, workedMin: 0, totalPay: 0, missingPunches: 0, editedPunches: 0, pendingEdits: 0 },
  };
};
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ can: () => false, myLevel: 1, myGrantedModules: new Set(), canAccessModule: () => false, isExternal: false }),
}));
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (start) => Promise.resolve(key === 'timeMyPayroll' ? globalThis.__cardFor(start) : []),
  });
  return { api, default: api };
});
globalThis.__cardFor = cardFor;

describe('a day somebody was marked out', () => {
  it('says so on the day, in place of No punches', async () => {
    const PayrollTimecard = (await import('./PayrollTimecard')).default;
    render(<QueryClientProvider client={new QueryClient()}><PayrollTimecard selfMode toastOk={() => {}} toastErr={() => {}} /></QueryClientProvider>);
    const mark = await screen.findByText('Did Not Show');
    expect(mark.closest('tr').textContent).not.toMatch(/No punches|Upcoming/);
    expect(screen.getByText('Sick')).toBeTruthy();
  }, 20000);
});
