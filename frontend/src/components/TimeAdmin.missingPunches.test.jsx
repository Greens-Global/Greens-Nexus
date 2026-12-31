import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// People > Time > Missing Punches (Neil, 12/30/2026; it was the Action Log):
// only the punches somebody has to chase. The fixes people asked for wait in
// Approvals - one line here says how many - and Decided Fixes keeps the record.

const decide = vi.fn();
const missing = vi.fn();
vi.mock('../api', () => ({
  api: {
    timeTeam: () => Promise.resolve({ rows: [] }),
    timeOffList: () => Promise.resolve([]),
    timeOffAwaitingHr: () => Promise.resolve([]),
    timeOffCalendar: () => Promise.resolve({ entries: [], holidays: [] }),
    timeMonitoringAlerts: () => Promise.resolve({ alerts: [] }),
    timesheetReviewWaiting: () => Promise.resolve({ reviews: [] }),
    timeDecidedPunchRequests: () => Promise.resolve([
      { id: 'd1', employeeEmail: 'amy@x.com', employeeName: 'Amy Ops', department: 'Operations', action: 'add', punchKind: 'in', at: '2026-10-02T15:00:00',
        reason: 'Doctor visit', status: 'approved', category: 'Sick', decidedBy: 'max@x.com', decidedByName: 'Max Lead', decidedAt: '2026-10-03T16:00:00Z',
        decisionNote: 'Type changed from Personal to Sick.', createdAt: '2026-10-02T20:00:00Z' },
    ]),
    timePunchRequests: () => Promise.resolve([
      { id: 'q1', employeeEmail: 'amy@x.com', employeeName: 'Amy Ops', department: 'Operations', action: 'add', punchKind: 'out', at: '2026-10-01T23:00:00', reason: 'Manager meeting' },
      // The same fix filed twice - one row (Visesh, Oct 7).
      { id: 'q2', employeeEmail: 'amy@x.com', employeeName: 'Amy Ops', department: 'Operations', action: 'add', punchKind: 'out', at: '2026-10-01T23:00:30', reason: 'Manager meeting' },
    ]),
    timePendingPunchEdits: () => Promise.resolve([{ id: 'e1', email: 'nick@x.com', localDate: '2026-10-05', kind: 'in' }]),
    timesheetReviewOutcome: () => Promise.resolve({ periods: [{ start: '2026-09-20', end: '2026-10-03', sentence: 'x' }] }),
    timeExceptions: (...a) => (missing(...a), Promise.resolve([
      { email: 'nick@x.com', name: 'Nick Build', department: 'Construction', blocking: 1,
        exceptions: [{ date: '2026-10-05', type: 'missing_out', label: 'No clock-out - open shift, needs an out time', blocking: true }] },
      { email: 'zoe@x.com', name: 'Zoe Desk', department: 'Operations', blocking: 1,
        exceptions: [{ date: '2026-10-02', type: 'missing_out', label: 'No clock-out - open shift, needs an out time', blocking: true }] },
    ])),
    timeDecidePunchRequest: (...a) => decide(...a),
    getPeopleDirectory: () => Promise.resolve([]),
  },
}));
vi.mock('./PayrollTimecard', () => ({ default: () => <div>timecard</div> }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ hrTeam: false }) }));

const TimeAdmin = (await import('./TimeAdmin')).default;

beforeEach(() => { decide.mockReset().mockResolvedValue({}); missing.mockReset(); });

describe('People > Time > Missing Punches', () => {
  const open = () => render(<TimeAdmin toastOk={() => {}} toastErr={() => {}} initialView="actions" />);

  it('is the tab, and its count is the missing punches alone', async () => {
    render(<TimeAdmin toastOk={() => {}} toastErr={() => {}} />);
    const tab = (await screen.findByText('Missing Punches')).closest('button');
    await waitFor(() => expect(tab.querySelector('.ta-count').textContent).toBe('2'));
    ['Action Log', 'Attendance', 'Screenshots', 'By location', 'Punch requests'].forEach(t => expect(screen.queryByText(t)).toBeNull());
  });

  it('decides nothing here: the fixes asked for are one line into Approvals', async () => {
    open();
    await screen.findByText('Nick Build');
    ['Approve', 'Reject', 'Approve All', 'Select All Requests'].forEach(t => expect(screen.queryByText(t)).toBeNull());
    expect(screen.queryByText('Amy Ops')).toBeNull();
    const went = vi.fn();
    window.addEventListener('nexus:navigate', went);
    // Two copies of one fix, and one changed time: two decisions.
    fireEvent.click(await screen.findByRole('button', { name: '2 punch fixes to decide in Approvals' }));
    window.removeEventListener('nexus:navigate', went);
    expect(went.mock.calls[0][0].detail).toEqual({ view: 'dashboard', sub: 'approvals:timesheets' });
    expect(decide).not.toHaveBeenCalled();
  });

  it('opens on the last closed pay period through today, until other dates are picked', async () => {
    open();
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    await waitFor(() => expect(missing).toHaveBeenLastCalledWith('2026-09-20', today));
  });

  it('says when they have already asked for that day', async () => {
    open();
    const nick = (await screen.findByText('Nick Build')).closest('.ta-person');
    expect(await within(nick).findByText(/they asked for a fix, it waits in Approvals/)).toBeTruthy();
    expect(within(screen.getByText('Zoe Desk').closest('.ta-person')).queryByText(/asked for a fix/)).toBeNull();
  });

  it('filters by department and reads as rows on the sheet (round 4, 12/28/2026)', async () => {
    const { container } = open();
    await screen.findByText('Nick Build');
    fireEvent.change(screen.getByLabelText('Department'), { target: { value: 'Operations' } });
    expect(screen.queryByText('Nick Build')).toBeNull();
    const zoe = screen.getByText('Zoe Desk').closest('.ta-person');
    expect(within(zoe).getByText('Fix on Time Sheet')).toBeTruthy();
    fireEvent.click(screen.getByText('Clear Filters'));
    expect(screen.getByText('Nick Build')).toBeTruthy();
    expect(container.querySelector('.tob-head h2')).toBeNull();          // the tab says it, the page does not again
    expect(container.querySelector('.ta-lead').textContent).toMatch(/^2 missing punches to chase\./);
    expect(zoe.getAttribute('style') || '').not.toContain('border-radius');
    expect(zoe.closest('.nx-sheet.ta-sheet')).toBeTruthy();
    [...container.querySelectorAll('.ta-count')].forEach(c => expect(c.getAttribute('style')).toBeNull());
  });

  it('Decided Fixes keeps what was asked, who decided and the note (Neil, Oct 29 2026)', async () => {
    open();
    await screen.findByText('Nick Build');
    fireEvent.click(screen.getByRole('tab', { name: /Decided Fixes/ }));
    const row = await screen.findByTestId('decided-request');
    expect(row).toHaveTextContent('Their reason: "Doctor visit"');
    expect(row).toHaveTextContent('Approved by Max Lead');
    expect(row).toHaveTextContent('Note: "Type changed from Personal to Sick."');
    expect(screen.queryByText('Nick Build')).toBeNull();
  });

  it('Teams opens a chat with the person, their items typed in (Oct 28)', async () => {
    open();
    const card = (await screen.findByText('Nick Build')).closest('.ta-person');
    const url = new URL(within(card).getByText('Teams').closest('a').href);
    expect(url.searchParams.get('users')).toBe('nick@x.com');
    expect(url.searchParams.get('message')).toBe(
      'Hi Nick, about your time sheet:\n- 10/05/2026: No clock-out - open shift, needs an out time\nCan we talk it through?');
  });
});
