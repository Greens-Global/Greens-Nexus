import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Performance, changed after the fact (Neil, 12/22/2026): action items, talking
// points, progress updates and wins are edited where they are read; and Done on
// a goal or a 1:1 never throws typed work away without asking.
const m = vi.hoisted(() => ({
  perfGoal: vi.fn(), perfCheckinUpdate: vi.fn(), perfOneOnOne: vi.fn(), perfActionUpdate: vi.fn(), perfActionRemove: vi.fn(),
  perfAgendaUpdate: vi.fn(), perfMeetingUpdate: vi.fn(), perfGoalCheckin: vi.fn(), perfOneOnOneMove: vi.fn(), getPeopleDirectory: vi.fn(),
}));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_t, k) => m[k] || (() => Promise.resolve({})) }), getActAsSessionId: () => '' }));

const { GoalDetailModal, GoalFormModal } = await import('./Goals');
const { OneOnOneModal } = await import('./OneOnOnes');
const { WinLine } = await import('./MyHome');
const DialogGuard = (await import('../components/DialogGuard')).default;

const ME = 'erin@greensglobal.com', BOSS = 'max@greensglobal.com';
const CTX = { email: ME, name: 'Erin Test', reports: [], metrics: [], maxGoals: 5 };
const GOAL = {
  id: 'g1', level: 'personal', ownerEmail: ME, ownerName: 'Erin Test', title: 'Close 40 tickets', measure: 'number', currentValue: 20, targetValue: 40,
  startValue: 0, unit: 'tickets', status: 'on_track', progress: 50, dueOn: '2026-12-31', canEdit: true, canCheckIn: true, measuredByNexus: false,
  checkins: [
    { id: 'c2', at: '2026-12-10T18:00:00Z', byName: 'Erin Test', value: 20, note: 'Hafway', mine: true, newest: true, editedAt: '' },
    { id: 'c1', at: '2026-12-01T18:00:00Z', byName: 'Erin Test', value: 10, note: 'Started', mine: true, newest: false, editedAt: '2026-12-02T18:00:00Z' },
    { id: 'c0', at: '2026-11-20T18:00:00Z', byName: 'Max Test', value: 5, note: 'From me', mine: false, newest: false, editedAt: '' },
  ],
};
const action = (over) => ({ id: 'a1', text: 'Draft the plan', owner: ME, ownerName: 'Erin Test', dueOn: '2027-01-20', taskId: 't1', taskCode: 'TASK-7', done: false, canEdit: true, ...over });
const series = (over = {}) => ({
  id: 's1', withName: 'Max Test', cadenceLabel: 'Weekly', status: 'active', current: true, teamsMeeting: true, side: 'report', next: { id: 'm1' },
  managerEmail: BOSS, managerName: 'Max Test', reportEmail: ME, reportName: 'Erin Test',
  meetings: [
    { id: 'm1', at: '2099-11-02T18:00:00Z', status: 'scheduled', sharedNotes: '', notesAt: '',
      agenda: [{ id: 'p1', text: 'Promtion', byName: 'Erin Test', mine: true, done: false }, { id: 'p2', text: 'Q1 plan', byName: 'Max Test', mine: false, done: false }],
      actions: [action(), action({ id: 'a2', text: 'Theirs', canEdit: false, taskCode: '' })] },
    { id: 'm0', at: '2026-10-02T18:00:00Z', status: 'done', sharedNotes: 'Old notes', notesAt: '', agenda: [], actions: [] },
  ], ...over,
});
const press = (el) => { fireEvent.mouseDown(el); fireEvent.click(el); };
const type = (el, value) => { el.focus(); fireEvent.change(el, { target: { value } }); };

beforeEach(() => { Object.values(m).forEach((f) => f.mockReset()); m.getPeopleDirectory.mockResolvedValue([]); m.perfGoal.mockResolvedValue(GOAL); m.perfOneOnOne.mockResolvedValue(series()); });

describe('a goal', () => {
  const open = async (onClose = vi.fn()) => { render(<><DialogGuard /><GoalDetailModal goalId="g1" ctx={CTX} onClose={onClose} /></>); await screen.findByText('Updates'); return onClose; };

  it('Done with a typed progress note asks to discard or keep editing', async () => {
    const onClose = await open();
    type(screen.getByPlaceholderText('What moved, what is in the way?'), 'Two more today');
    press(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).not.toHaveBeenCalled();
    press(screen.getByRole('button', { name: 'Discard Changes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('Done with nothing typed just closes', async () => {
    const onClose = await open();
    press(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a note with the number cleared leaves the goal where it stands', async () => {
    m.perfGoalCheckin.mockResolvedValue(GOAL);
    await open();
    type(screen.getByRole('spinbutton'), '');
    expect(screen.getByRole('button', { name: 'Save Update' }).disabled).toBe(true);
    type(screen.getByPlaceholderText('What moved, what is in the way?'), 'Waiting on IT');
    fireEvent.click(screen.getByRole('button', { name: 'Save Update' }));
    await waitFor(() => expect(m.perfGoalCheckin).toHaveBeenCalledWith('g1', { note: 'Waiting on IT' }));
  });

  it('Edit takes the place of a typed note only after asking', async () => {
    await open();
    type(screen.getByPlaceholderText('What moved, what is in the way?'), 'Two more today');
    press(screen.getByRole('button', { name: 'Edit' }));
    press(await screen.findByRole('button', { name: 'Keep Editing' }));
    await waitFor(() => expect(screen.queryByText('Discard Unsaved Changes?')).toBeNull());
    expect(screen.getByPlaceholderText('What moved, what is in the way?').value).toBe('Two more today');
  });

  it('my updates can be corrected: the newest number and its note, an older note only', async () => {
    m.perfCheckinUpdate.mockResolvedValue(GOAL);
    await open();
    expect(screen.getAllByRole('button', { name: /Edit the update/ })).toHaveLength(2);   // not the manager's
    expect(screen.getByText(/edited/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Edit the update/ })[0]);
    const row = within(screen.getByRole('form', { name: 'Edit Update' }));
    type(row.getByRole('spinbutton'), '22');
    type(row.getByLabelText('Note'), 'Halfway');
    fireEvent.click(row.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(m.perfCheckinUpdate).toHaveBeenCalledWith('g1', 'c2', { note: 'Halfway', value: 22 }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit Update' })).toBeNull());
    fireEvent.click(screen.getAllByRole('button', { name: /Edit the update/ })[1]);
    expect(within(screen.getByRole('form', { name: 'Edit Update' })).queryByRole('spinbutton')).toBeNull();
  });

  it('the edit form saves from the question and counts a date as a change', async () => {
    render(<GoalFormModal ctx={CTX} goal={GOAL} onClose={() => {}} />);
    press(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Save your changes?')).toBeNull();
    type(screen.getByRole('spinbutton'), '50');
    press(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText('Save your changes?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeTruthy();
  });
});

describe('a 1:1', () => {
  const open = async (onClose = vi.fn(), toastErr = vi.fn()) => { render(<><DialogGuard /><OneOnOneModal seriesId="s1" onClose={onClose} toastErr={toastErr} /></>); await screen.findByText('Action Items'); return { onClose, toastErr }; };

  it('an action item is reworded, and removed, by whoever may', async () => {
    m.perfActionUpdate.mockResolvedValue(series());
    m.perfActionRemove.mockResolvedValue(series());
    await open();
    expect(screen.queryByRole('button', { name: 'Edit Theirs' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Draft the plan' }));
    const row = within(screen.getByRole('form', { name: 'Edit Draft the plan' }));
    type(row.getByLabelText('Action Item'), 'Draft the Q1 plan');
    fireEvent.click(row.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(m.perfActionUpdate).toHaveBeenCalledWith('a1', { text: 'Draft the Q1 plan', owner_email: ME, due_on: '2027-01-20' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Draft the plan' }));
    await waitFor(() => expect(m.perfActionRemove).toHaveBeenCalledWith('a1'));
  });

  it('a refused change says why and keeps the words', async () => {
    m.perfActionUpdate.mockRejectedValue(new Error('Not yours to change.'));
    const { toastErr } = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Draft the plan' }));
    type(screen.getByLabelText('Action Item'), 'Something else');
    fireEvent.click(within(screen.getByRole('form', { name: 'Edit Draft the plan' })).getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Not yours to change.'));
    expect(screen.getByLabelText('Action Item').value).toBe('Something else');
  });

  it('the manager has Private Notes; someone acting as them has no box, and saves none', async () => {
    const mgr = series({ side: 'manager' });
    mgr.meetings[0] = { ...mgr.meetings[0], privateNotes: 'Mine alone' };
    m.perfOneOnOne.mockResolvedValue(mgr);
    const { unmount } = render(<OneOnOneModal seriesId="s1" onClose={() => {}} />);
    expect((await screen.findByLabelText('Private Notes')).value).toBe('Mine alone');
    unmount();
    m.perfOneOnOne.mockResolvedValue(series({ side: 'manager' }));       // Act As: the server leaves the key out
    m.perfMeetingUpdate.mockResolvedValue(series({ side: 'manager' }));
    await open();
    expect(screen.queryByText(/Private Notes/)).toBeNull();
    type(screen.getByLabelText('Shared Notes'), 'Both see this');
    press(screen.getByRole('button', { name: 'Save Notes' }));
    await waitFor(() => expect(m.perfMeetingUpdate).toHaveBeenCalledWith('m1', { shared_notes: 'Both see this', notes_at: '' }));
  });

  it('a talking point is reworded by whoever added it', async () => {
    m.perfAgendaUpdate.mockResolvedValue(series());
    await open();
    expect(screen.queryByRole('button', { name: 'Edit Q1 plan' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Promtion' }));
    type(screen.getByLabelText('Talking Point'), 'Promotion');
    fireEvent.click(within(screen.getByRole('form', { name: 'Edit Promtion' })).getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(m.perfAgendaUpdate).toHaveBeenCalledWith('p1', { text: 'Promotion' }));
  });

  it('the other person\'s notes come in, and are never replaced by an untouched box', async () => {
    const theirs = series();
    theirs.meetings[0] = { ...theirs.meetings[0], sharedNotes: 'From Max', notesAt: '2099-01-01' };
    m.perfAgendaUpdate.mockResolvedValue(theirs);
    m.perfMeetingUpdate.mockResolvedValue(theirs);
    await open();
    const rewordPoint = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit Promtion' }));
      type(screen.getByLabelText('Talking Point'), 'Promotion');
      fireEvent.click(within(screen.getByRole('form', { name: 'Edit Promtion' })).getByRole('button', { name: /^Save/ }));
      await waitFor(() => expect(m.perfAgendaUpdate).toHaveBeenCalled());
    };
    await rewordPoint();
    await waitFor(() => expect(screen.getByLabelText('Shared Notes').value).toBe('From Max'));
    press(screen.getByRole('button', { name: /Mark as Done/ }));
    await waitFor(() => expect(m.perfMeetingUpdate).toHaveBeenCalledWith('m1', { status: 'done' }));
  });

  it('notes typed over an older save say so to the server', async () => {
    const theirs = series();
    theirs.meetings[0] = { ...theirs.meetings[0], sharedNotes: 'From Max', notesAt: '2099-01-01' };
    m.perfAgendaUpdate.mockResolvedValue(theirs);
    m.perfMeetingUpdate.mockResolvedValue(theirs);
    await open();
    type(screen.getByLabelText('Shared Notes'), 'Mine');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Promtion' }));
    type(screen.getByLabelText('Talking Point'), 'Promotion');
    fireEvent.click(within(screen.getByRole('form', { name: 'Edit Promtion' })).getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(m.perfAgendaUpdate).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByLabelText('Shared Notes').value).toBe('Mine');
    press(screen.getByRole('button', { name: 'Save Notes' }));
    await waitFor(() => expect(m.perfMeetingUpdate).toHaveBeenCalledWith('m1', { shared_notes: 'Mine', notes_at: '' }));
  });

  it('Done, and another meeting, both ask about notes that are not saved', async () => {
    const { onClose } = await open();
    type(screen.getByLabelText('Shared Notes'), 'We agreed on the plan');
    press(screen.getByRole('button', { name: 'Done' }));
    press(screen.getByRole('button', { name: 'Keep Editing' }));
    await waitFor(() => expect(screen.queryByText('Discard Unsaved Changes?')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    press(screen.getByRole('button', { name: /10\/02\/2026/ }));
    expect(screen.getByLabelText('Shared Notes').value).toBe('We agreed on the plan');
    press(screen.getByRole('button', { name: 'Discard Changes' }));
    await waitFor(() => expect(screen.getByLabelText('Shared Notes').value).toBe('Old notes'));
    press(screen.getByRole('button', { name: 'Done' }));   // nothing is owed any more
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('changing the day or time of a 1:1', () => {
  const mine = () => series({ side: 'manager', withName: 'Erin Test', cadence: 'weekly', durationMin: 30, title: 'Weekly' });
  const open = async () => { m.perfOneOnOne.mockResolvedValue(mine()); render(<><DialogGuard /><OneOnOneModal seriesId="s1" onClose={() => {}} /></>); fireEvent.click(await screen.findByRole('button', { name: /Change Day or Time/ })); return within(screen.getByRole('dialog', { name: 'Change Day or Time' })); };

  it('just this one: the day and time only', async () => {
    m.perfOneOnOneMove.mockResolvedValue(mine());
    const sheet = await open();
    expect(sheet.getByRole('button', { name: /^Change 1:1/ })).toBeDisabled();   // nothing to change yet
    expect(sheet.queryByText('Length')).toBeNull();
    fireEvent.change(sheet.getByLabelText('Time'), { target: { value: '14:30' } });
    fireEvent.click(sheet.getByRole('button', { name: /^Change 1:1/ }));
    await waitFor(() => expect(m.perfOneOnOneMove).toHaveBeenCalled());
    const [id, body] = m.perfOneOnOneMove.mock.calls[0];
    expect([id, body.meeting_id, body.scope, body.start_local.slice(-5)]).toEqual(['s1', 'm1', 'one', '14:30']);
    expect(body).not.toHaveProperty('cadence');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Change Day or Time' })).toBeNull());
  });

  it('every one after: the length, how often and the title too; a refusal stays on the sheet', async () => {
    m.perfOneOnOneMove.mockRejectedValue(new Error('Microsoft did not move the Teams meeting (503), so nothing was changed.'));
    const sheet = await open();
    fireEvent.click(sheet.getByRole('radio', { name: /This One and Every One After/ }));
    fireEvent.change(sheet.getByLabelText('Length'), { target: { value: '45' } });
    fireEvent.change(sheet.getByLabelText('Repeats'), { target: { value: 'biweekly' } });
    fireEvent.click(sheet.getByRole('button', { name: /^Change 1:1/ }));
    expect(await sheet.findByText(/nothing was changed/)).toBeTruthy();
    expect(m.perfOneOnOneMove.mock.calls[0][1]).toMatchObject({ scope: 'all', cadence: 'biweekly', duration_min: 45, title: 'Weekly' });
  });

  it('the report does not see it: it is on the manager\'s calendar', async () => {
    render(<OneOnOneModal seriesId="s1" onClose={() => {}} />);
    await screen.findByText('Action Items');
    expect(screen.queryByRole('button', { name: /Change Day or Time/ })).toBeNull();
  });
});

it('a win I wrote is reworded in place; one Nexus found is not', async () => {
  const onEdit = vi.fn().mockResolvedValue();
  const { rerender } = render(<WinLine w={{ id: 'own:1', kind: 'own', title: 'Fixed the gat', mine: true }} onEdit={onEdit} onRemove={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit Fixed the gat' }));
  type(screen.getByLabelText('Change This Win'), 'Fixed the gate');
  fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
  await waitFor(() => expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'own:1' }), 'Fixed the gate'));
  rerender(<WinLine w={{ id: 'goal:1', kind: 'goal', title: 'A goal' }} onEdit={onEdit} onRemove={() => {}} />);
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull());
});
