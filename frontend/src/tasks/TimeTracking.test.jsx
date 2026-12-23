import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// Time on a task (Oct 2026): start and stop a timer through the store, log
// typed-in minutes, and the helpers behind the durations and the weekly sheet.

const calls = { read: vi.fn(), add: vi.fn(), del: vi.fn(), upd: vi.fn(), mine: vi.fn(() => Promise.resolve([])) };
let serverEntries = [];
vi.mock('../api', () => ({
  api: {
    getTaskTime: (...args) => calls.read(...args),
    getMyTaskTime: (...a) => calls.mine(...a),
    getTimeOnTasks: async () => ({ totalMinutes: 0, byProject: [], byBilledTo: [], byPerson: [] }),
    addTaskTime: (...a) => calls.add(...a),
    deleteTaskTime: (...a) => calls.del(...a),
    updateTaskTime: (...a) => calls.upd(...a),
    getPeopleDirectory: () => Promise.resolve([]),
    getPersonPhotos: () => Promise.resolve({}),
  },
}));
let manager = false;
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, myGrantedModules: new Set(), canAccessModule: () => manager }) }));
const confirmAnswer = { value: true };
const dialogConfirm = vi.fn(() => Promise.resolve(confirmAnswer.value));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: (...a) => dialogConfirm(...a), alert: () => Promise.resolve() } }));
const store = { runningTimer: null, startTimer: vi.fn(), stopTimer: vi.fn(), applyServerTask: vi.fn(), nameOf: (e) => e, myEmail: 'me@greensglobal.com' };
vi.mock('./TasksContext', () => ({ useTasks: () => store }));

const TimeTracking = (await import('./TimeTracking')).default;
const { fmtMinutes, fmtElapsed, groupTimeByDay } = await import('./lib');
const TimeSheetView = (await import('./TimeSheetView')).default;
const { weekStart } = await import('./TimeSheetView');

const task = { id: 't1', title: 'Fix the pump', estimateHours: 2, actualHours: 0.5 };

describe('TimeTracking', () => {
  beforeEach(() => {
    serverEntries = [];
    Object.values(calls).forEach((f) => f.mockReset());
    calls.read.mockImplementation(async () => serverEntries);
    store.startTimer.mockReset(); store.stopTimer.mockReset(); store.applyServerTask.mockReset();
    store.runningTimer = null;
  });

  it('shows estimate, tracked and a Start Timer button, and starts through the store', async () => {
    store.startTimer.mockResolvedValue({});
    render(<TimeTracking task={task} />);
    expect(await screen.findByText('No time logged yet.')).toBeInTheDocument();
    expect(screen.getByText('2h')).toBeInTheDocument();
    expect(screen.getByText('30m')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start Timer/ })); });
    expect(store.startTimer).toHaveBeenCalledWith('t1');
  });

  it('a timer running here shows elapsed time and Stop; running elsewhere offers Switch', async () => {
    store.runningTimer = { entry: { id: 'e1', taskId: 't1', startedAt: new Date(Date.now() - 65_000).toISOString(), running: true }, task };
    store.stopTimer.mockResolvedValue({});
    const { unmount } = render(<TimeTracking task={task} />);
    await screen.findByText('No time logged yet.');
    expect(screen.getByText(/00:01:0\d/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Timer note'), { target: { value: 'wiring' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Stop/ })); });
    expect(store.stopTimer).toHaveBeenCalledWith({ note: 'wiring' });
    unmount();
    store.runningTimer = { entry: { id: 'e2', taskId: 'other', startedAt: new Date().toISOString() }, task: { id: 'other', title: 'Other job' } };
    render(<TimeTracking task={task} />);
    expect(await screen.findByRole('button', { name: /Switch Timer Here/ })).toBeInTheDocument();
    expect(screen.getByText(/running on "Other job"/)).toBeInTheDocument();
  });

  it('keeps a typed note when the timer had already stopped (12/22/2026)', async () => {
    store.runningTimer = { entry: { id: 'e1', taskId: 't1', startedAt: new Date().toISOString(), running: true }, task };
    store.stopTimer.mockResolvedValue(null);
    render(<TimeTracking task={task} />);
    await screen.findByText('No time logged yet.');
    fireEvent.change(screen.getByLabelText('Timer note'), { target: { value: 'wiring' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Stop/ })); });
    expect(screen.getByLabelText('Timer note').value).toBe('wiring');
  });

  it('logs typed minutes and hands the task back to the store', async () => {
    calls.add.mockResolvedValue({ entry: { id: 'e9', minutes: 90, note: 'calls', startedAt: '2026-10-10T12:00:00Z', personId: 'me@greensglobal.com' }, task: { ...task, actualHours: 2, timeEntryCount: 1 } });
    render(<TimeTracking task={task} />);
    await screen.findByText('No time logged yet.');
    fireEvent.change(screen.getByLabelText('Hours'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Minutes'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'calls' } });
    fireEvent.click(screen.getByLabelText('Billable'));
    serverEntries = [{ id: 'e9', minutes: 90, note: 'calls', startedAt: '2026-10-10T12:00:00Z', personId: 'me@greensglobal.com' }];
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log Time' })); });
    expect(calls.add).toHaveBeenCalledWith('t1', expect.objectContaining({ minutes: 90, note: 'calls', billable: true }));
    expect(store.applyServerTask).toHaveBeenCalledWith(expect.objectContaining({ timeEntryCount: 1 }));
    await waitFor(() => expect(screen.getByText('1h 30m')).toBeInTheDocument());
  });

  it("a manager can edit and remove anyone's entry; others only their own (Oct 21 2026)", async () => {
    serverEntries = [{ id: 'e1', minutes: 20, note: 'theirs', source: 'manual', startedAt: '2026-10-10T12:00:00Z', personId: 'x@greensglobal.com' }];
    manager = false;
    const { unmount } = render(<TimeTracking task={task} />);
    expect(await screen.findByText('theirs')).toBeInTheDocument();
    expect(screen.queryByLabelText('Delete entry')).toBeNull();
    unmount();
    manager = true;
    render(<TimeTracking task={task} />);
    expect(await screen.findByText('theirs')).toBeInTheDocument();
    expect(screen.getByLabelText('Edit entry')).toBeInTheDocument();
    expect(screen.getByLabelText('Delete entry')).toBeInTheDocument();
    manager = false;
  });

  it('asks before removing an entry, and removes nothing on Cancel', async () => {
    serverEntries = [{ id: 'e1', minutes: 20, note: 'mine', source: 'manual', startedAt: '2026-10-10T12:00:00Z', personId: 'me@greensglobal.com' }];
    calls.del.mockResolvedValue({ task });
    dialogConfirm.mockClear();
    confirmAnswer.value = false;
    render(<TimeTracking task={task} />);
    await screen.findByText('mine');
    await act(async () => { fireEvent.click(screen.getByLabelText('Delete entry')); });
    expect(dialogConfirm).toHaveBeenCalledTimes(1);
    expect(calls.del).not.toHaveBeenCalled();
    confirmAnswer.value = true;
    await act(async () => { fireEvent.click(screen.getByLabelText('Delete entry')); });
    expect(calls.del).toHaveBeenCalledWith('e1');
    await waitFor(() => expect(screen.queryByText('mine')).toBeNull());
  });

  it.each([1, 1440])('only saves whole minutes within the daily limit (valid %s)', async (minutes) => {
    serverEntries = [{ id: 'e1', minutes: 60, note: 'Review', personId: store.myEmail }];
    render(<TimeTracking task={task} />);
    fireEvent.click(await screen.findByLabelText('Edit entry'));
    const field = screen.getByLabelText('Edit minutes');
    const save = screen.getByLabelText('Save entry');
    for (const value of ['', '0', '-1', '1.5', '1441']) {
      fireEvent.change(field, { target: { value } });
      expect(save).toBeDisabled();
      fireEvent.click(save);
    }
    expect(calls.upd).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: String(minutes) } });
    await act(async () => fireEvent.click(save));
    expect(calls.upd).toHaveBeenCalledWith('e1', { minutes, note: 'Review' });
  });

  it('distinguishes an unavailable history from empty and keeps known entries on refresh failure', async () => {
    calls.read.mockRejectedValueOnce(new Error('offline'));
    serverEntries = [{ id: 'e1', minutes: 60, note: 'Confirmed hour' }];
    const { rerender } = render(<TimeTracking task={task} />);
    await screen.findByText('Retry');
    expect(screen.queryByText('No time logged yet.')).toBeNull();
    fireEvent.click(screen.getByText('Retry'));
    await screen.findByText('Confirmed hour');
    calls.read.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByText('Start Timer'));
    await screen.findByText('Retry');
    expect(screen.getByText('Confirmed hour')).toBeInTheDocument();
    serverEntries = [];
    rerender(<TimeTracking task={{ id: 'another' }} />);
    expect(screen.queryByText('Confirmed hour')).toBeNull();
    await screen.findByText('No time logged yet.');
  });

  it('a viewer sees the totals and entries but no controls', async () => {
    serverEntries = [{ id: 'e1', minutes: 20, note: '', source: 'timer', startedAt: '2026-10-10T12:00:00Z', personId: 'x@greensglobal.com' }];
    render(<TimeTracking task={task} canLog={false} />);
    expect(await screen.findByText('20m')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start Timer/ })).toBeNull();
    expect(screen.queryByLabelText('Hours')).toBeNull();
  });
});

describe('TimeSheetView', () => {
  it('asks a day wider than the week and keeps only local days inside it', async () => {
    const monday = weekStart(new Date());
    const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const shift = (n) => new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + n);
    const inWeek = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 2, 9, 0, 0);
    const before = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() - 1, 23, 0, 0);
    calls.mine.mockImplementation(() => Promise.resolve([
      { id: 'in', taskId: 't1', taskTitle: 'Inside', minutes: 30, startedAt: inWeek.toISOString() },
      { id: 'out', taskId: 't2', taskTitle: 'Outside', minutes: 45, startedAt: before.toISOString() },
    ]));
    render(<TimeSheetView onOpen={() => {}} />);
    expect(await screen.findByText('Inside')).toBeInTheDocument();
    expect(screen.queryByText('Outside')).toBeNull();
    expect(calls.mine).toHaveBeenCalledWith(day(shift(-1)), day(shift(7)));
  });
});

describe('time helpers', () => {
  it('formats minutes and elapsed time', () => {
    expect(fmtMinutes(0)).toBe('0m');
    expect(fmtMinutes(45)).toBe('45m');
    expect(fmtMinutes(60)).toBe('1h');
    expect(fmtMinutes(65)).toBe('1h 05m');
    const start = new Date('2026-10-10T10:00:00Z');
    expect(fmtElapsed(start.toISOString(), start.getTime() + 3_725_000)).toBe('01:02:05');
  });

  it('groups entries by local day, newest first, with totals', () => {
    const g = groupTimeByDay([
      { id: 'a', minutes: 30, startedAt: '2026-10-08T15:00:00' },
      { id: 'b', minutes: 15, startedAt: '2026-10-10T09:00:00' },
      { id: 'c', minutes: 45, startedAt: '2026-10-08T09:00:00' },
    ]);
    expect(g.map((x) => [x.day, x.minutes, x.entries.length])).toEqual([['2026-10-10', 15, 1], ['2026-10-08', 75, 2]]);
  });

  it('finds the Monday of a week', () => {
    expect(weekStart(new Date(2026, 9, 10)).getDay()).toBe(1);        // Sat Oct 10 2026 -> Mon Oct 5
    expect(weekStart(new Date(2026, 9, 10)).getDate()).toBe(5);
    expect(weekStart(new Date(2026, 9, 5)).getDate()).toBe(5);        // a Monday stays
  });
});
