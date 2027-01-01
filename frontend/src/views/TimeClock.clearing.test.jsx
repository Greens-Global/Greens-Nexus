import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// Workday review, 12/31/2026: Clear All hid the decided requests of every pay
// period, and leave already taken could still be canceled.

vi.mock('../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => false, myGrantedModules: new Set(), myEmail: 'max@x.com', canAccessModule: () => false }),
}));
vi.mock('../components/PayrollTimecard', () => ({ default: ({ selfTop }) => <div>{selfTop('2026-12-13', '2026-12-26')}</div> }));
const calls = vi.hoisted(() => ({ dismissed: vi.fn(async () => ({})), cancel: vi.fn(async () => ({})), leave: [], reqs: [] }));
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (key === 'timeDismissDecidedPunchRequests' ? calls.dismissed
      : key === 'timeOffCancel' ? calls.cancel
        : () => Promise.resolve(
          key === 'timeOffMine' ? calls.leave : key === 'timeMyPunchRequests' ? calls.reqs
            : key === 'timesheetReviewWaiting' ? { reviews: [] } : key === 'timeStatus' ? { allowed: ['in'], days: {}, lastPunch: null }
              : key === 'timeOffTypes' ? { builtIn: [], custom: [], requestsOn: true } : [])),
  });
  return { api, default: api };
});

const { default: TimeClock } = await import('./TimeClock');
const { dialog } = await import('../ui/dialog');
const day = (n) => { const d = new Date(Date.now() + n * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
beforeEach(() => { calls.dismissed.mockClear(); calls.cancel.mockClear(); });
afterEach(cleanup);

it('Clear All sends the period on screen', async () => {
  calls.reqs = ['2026-12-14', '2026-12-15', '2026-12-01'].map((localDate, i) => ({ id: `r${i}`, status: 'rejected', action: 'add', punchKind: 'out', at: `${localDate}T17:00:00`, localDate }));
  render(<TimeClock activeSub="timesheet" onSubChange={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Clear All' }));
  expect(calls.dismissed).toHaveBeenCalledWith('2026-12-13', '2026-12-26');
}, 20000);

describe('canceling leave', () => {
  it('is not offered once approved leave is over', async () => {
    calls.leave = [{ id: 'a', type: 'vacation', status: 'approved', startDate: day(-9), endDate: day(-7) }];
    render(<TimeClock activeSub="timeoff" onSubChange={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Earlier \(1\)/ }));
    expect(screen.getAllByText('Approved').length).toBeGreaterThan(0);
    expect(screen.queryByTitle('Cancel this request')).toBeNull();
  }, 20000);

  it('says the days already taken stay', async () => {
    calls.leave = [{ id: 'b', type: 'vacation', status: 'approved', startDate: day(-2), endDate: day(2) }];
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    render(<TimeClock activeSub="timeoff" onSubChange={() => {}} />);
    fireEvent.click(await screen.findByTitle('Cancel this request'));
    await waitFor(() => expect(calls.cancel).toHaveBeenCalledWith('b'));
    expect(ask.mock.calls[0][0]).toMatch(/already taken stay as time off/);
    ask.mockRestore();
  }, 20000);
});
