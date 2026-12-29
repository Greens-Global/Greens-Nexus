import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Render-smoke for My Briefing (/briefing): every state paints something
// (loading, empty, error, content), sections open and close, and the action
// buttons send what the backend expects.

const getMyBriefing = vi.fn();
const actOnMyBriefing = vi.fn();
vi.mock('../api', () => ({
  api: {
    getMyBriefing: (...a) => getMyBriefing(...a),
    actOnMyBriefing: (...a) => actOnMyBriefing(...a),
  },
}));

const MyBriefing = (await import('./MyBriefing')).default;

const BRIEFING = {
  greeting: 'Good morning', firstName: 'Pranshu', date: '2026-09-26', since: '2026-09-25T09:00:00',
  reactions: ['\u{1F44D}'],
  sections: [
    { key: 'action_required', label: 'Action Required', rows: [
      { title: 'Approve: Budget', detail: 'Waiting on your decision', module: 'tasks', path: '/tasks/mine?task=t1',
        comments: [], decision: { kind: 'task_approval', id: 't1' }, taskId: 't1', taskOpen: false },
      { title: 'Access request', ref: 'TCK-1', detail: 'Waiting', module: 'tickets', path: '/tickets?ticket=k1',
        comments: [], decision: { kind: 'ticket_approval', id: 'k1' } },
    ] },
    { key: 'needs_to_know', label: 'Updates for You', rows: [
      { title: 'Fix the gate', detail: 'Neil Kadakia changed status to In Progress', module: 'tasks',
        path: '/tasks/mine?task=t2', taskId: 't2', taskOpen: true, taskDone: false,
        comments: [{ author: 'Neil Kadakia', body: 'Any update?' }] },
    ] },
  ],
};

beforeEach(() => {
  getMyBriefing.mockReset();
  actOnMyBriefing.mockReset();
  try { localStorage.clear(); } catch { /* ignore */ }
});

describe('MyBriefing', () => {
  it('renders the greeting, tiles, sections and rows', async () => {
    getMyBriefing.mockResolvedValue(BRIEFING);
    render(<MyBriefing />);
    expect(await screen.findByText('Good morning, Pranshu.')).toBeTruthy();
    expect(screen.getByText('Need your action')).toBeTruthy();
    expect(screen.getByText('Approve: Budget')).toBeTruthy();
    expect(screen.getByText('Any update?')).toBeTruthy();
    expect(screen.getAllByText('Open')[0].getAttribute('href')).toBe('/tasks/mine?task=t1');
    // Neil, 10/01: one short line - no Change Status / Mark Complete / "Open in Nexus".
    for (const gone of ['Change Status', 'Mark Complete', 'Open in Nexus']) expect(screen.queryByText(gone)).toBeNull();
    // An approval is decided, never toggled; the open task can be.
    expect(screen.getAllByText('Toggle Completion')).toHaveLength(1);
  });

  it('gives a Time Sheet row one solid button in place of Open (11/12/2026)', async () => {
    getMyBriefing.mockResolvedValue({ ...BRIEFING, sections: [{ key: 'action_required', label: 'Action Required', rows: [
      { title: 'Submit Your Time Sheet', detail: 'Pay period 11/01/2026 - 11/14/2026 ended Saturday', module: 'timecard',
        path: '/timeclock/timesheet?start=2026-11-01&type=hourly&do=submit', comments: [],
        cta: { label: 'Review and Submit', path: '/timeclock/timesheet?start=2026-11-01&type=hourly&do=submit' } },
    ] }] });
    render(<MyBriefing />);
    const btn = await screen.findByText('Review and Submit');
    expect(btn.getAttribute('href')).toBe('/timeclock/timesheet?start=2026-11-01&type=hourly&do=submit');
    expect(screen.queryByText('Open')).toBeNull();
    expect(screen.getByText('Time Sheet')).toBeTruthy();
  });

  it('shows a friendly empty state', async () => {
    getMyBriefing.mockResolvedValue({ ...BRIEFING, sections: [] });
    render(<MyBriefing />);
    expect(await screen.findByText('Nothing new since your last briefing.')).toBeTruthy();
  });

  it('shows a retryable error instead of a blank screen', async () => {
    getMyBriefing.mockRejectedValue(new Error('boom'));
    render(<MyBriefing />);
    expect(await screen.findByText(/couldn't be loaded/)).toBeTruthy();
    expect(screen.getByText('Retry')).toBeTruthy();
  });

  it('collapses and reopens a section', async () => {
    getMyBriefing.mockResolvedValue(BRIEFING);
    render(<MyBriefing />);
    await screen.findByText('Approve: Budget');
    fireEvent.click(screen.getByText('Action Required'));
    expect(screen.queryByText('Approve: Budget')).toBeNull();
    fireEvent.click(screen.getByText('Action Required'));
    expect(screen.getByText('Approve: Budget')).toBeTruthy();
  });

  it('approves in one click', async () => {
    getMyBriefing.mockResolvedValue(BRIEFING);
    actOnMyBriefing.mockResolvedValue({ ok: true, message: 'Budget approved.' });
    render(<MyBriefing />);
    await screen.findByText('Approve: Budget');
    fireEvent.click(screen.getAllByText('Approve')[0]);
    await waitFor(() => expect(actOnMyBriefing).toHaveBeenCalledWith(
      { kind: 'decision', id: 't1', decision_kind: 'task_approval', action: 'approve', text: '' }));
    expect(await screen.findByText('Budget approved.')).toBeTruthy();
  });

  it('asks for a reason before rejecting a ticket', async () => {
    getMyBriefing.mockResolvedValue(BRIEFING);
    actOnMyBriefing.mockResolvedValue({ ok: true, message: 'Access request rejected.' });
    render(<MyBriefing />);
    await screen.findByText('Access request');
    fireEvent.click(screen.getAllByText('Reject')[1]);
    expect(actOnMyBriefing).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText('Reason for rejecting (required)'), { target: { value: 'Not needed' } });
    fireEvent.click(screen.getByText('Confirm Reject'));
    await waitFor(() => expect(actOnMyBriefing).toHaveBeenCalledWith(
      { kind: 'decision', id: 'k1', decision_kind: 'ticket_approval', action: 'reject', text: 'Not needed' }));
  });

  it('posts a comment and toggles completion on a task', async () => {
    getMyBriefing.mockResolvedValue(BRIEFING);
    actOnMyBriefing.mockResolvedValue({ ok: true, message: 'Done.' });
    render(<MyBriefing />);
    await screen.findByText('Fix the gate');
    fireEvent.click(screen.getAllByText('Comment')[1]);
    fireEvent.change(screen.getByPlaceholderText('Write a comment'), { target: { value: 'On it' } });
    fireEvent.click(screen.getByText('Post Comment'));
    await waitFor(() => expect(actOnMyBriefing).toHaveBeenCalledWith({ kind: 'task', id: 't2', action: 'comment', text: 'On it' }));
    // The buttons stay disabled until the comment request settles; clicking
    // before then is ignored by design (it made this test flaky on CI).
    await waitFor(() => expect(screen.getByText('Toggle Completion')).not.toBeDisabled());
    fireEvent.click(screen.getByText('Toggle Completion'));
    // The state the reader saw goes along, so a repeat click never flips it back.
    await waitFor(() => expect(actOnMyBriefing).toHaveBeenCalledWith({ kind: 'task', id: 't2', action: 'toggle', text: 'done' }));
  });
});

// Stores (Neil, 11/20/2026): one plain line per store, for the people who are sent them.
describe('My Briefing - Stores', () => {
  const STORES = [
    { name: 'Harbor Storage Oak Street', text: '96.5% occupied, up 0.4 points on last week. 18 vacant, $7,853 past due from 22 tenants.' },
    { name: 'Harbor Storage Canyon Road', text: '69.9% occupied. 104 vacant, nothing past due, 2 leads waiting more than a week.' },
  ];

  it('lists each store as a sentence and opens Operations', async () => {
    getMyBriefing.mockResolvedValue({ ...BRIEFING, stores: STORES });
    const seen = [];
    const onNav = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', onNav);
    try {
      render(<MyBriefing />);
      const block = await screen.findByRole('region', { name: 'Stores' });
      expect(block.textContent).toContain('Harbor Storage Oak Street: 96.5% occupied, up 0.4 points on last week. 18 vacant, $7,853 past due from 22 tenants.');
      expect(block.textContent).toContain('Harbor Storage Canyon Road: 69.9% occupied.');
      fireEvent.click(screen.getByRole('button', { name: 'Open Operations' }));
      expect(seen).toEqual([{ view: 'operations' }]);
    } finally {
      window.removeEventListener('nexus:navigate', onNav);
    }
  });

  it('lists who has not signed their Time Sheet, a line a person (12/28/2026)', async () => {
    getMyBriefing.mockResolvedValue({ ...BRIEFING, sections: [{ key: 'action_required', label: 'Action Required', rows: [
      { title: '2 People Have Not Signed Their Time Sheets', detail: 'Remind them.', module: 'timecard', path: '/hr/hr-time', comments: [], urgency: 'overdue',
        cta: { label: 'Open List', path: '/hr/hr-time' },
        people: [{ name: 'Dana Garcia', text: '11/29/2026 - 12/12/2026', days: 13 }, { name: 'Chris Nolan', text: '11/29/2026 - 12/12/2026', days: 1 }] },
    ] }] });
    const { container } = render(<MyBriefing />);
    await screen.findByText('2 People Have Not Signed Their Time Sheets');
    expect([...container.querySelectorAll('[data-person]')].map((e) => e.textContent)).toEqual([
      'Dana Garcia 11/29/2026 - 12/12/2026 13 days', 'Chris Nolan 11/29/2026 - 12/12/2026 1 day']);
    expect(screen.getByText('Open List').getAttribute('href')).toBe('/hr/hr-time');
  });

  it('shows the stores on a day with nothing else, and nothing for a person who is sent none', async () => {
    getMyBriefing.mockResolvedValue({ ...BRIEFING, sections: [], stores: STORES });
    const { unmount } = render(<MyBriefing />);
    expect(await screen.findByRole('region', { name: 'Stores' })).toBeTruthy();
    expect(screen.getByText('Nothing new since your last briefing.')).toBeTruthy();
    unmount();
    getMyBriefing.mockResolvedValue({ ...BRIEFING, stores: [] });
    render(<MyBriefing />);
    await screen.findByText('Approve: Budget');
    expect(screen.queryByRole('region', { name: 'Stores' })).toBeNull();
  });
});
