// Edit Task > Save Changes (12/16/2026): the form lists the subtasks the task
// had when it was opened. One added since (a teammate, another tab) is not on
// that list - saving must leave it alone, not delete it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const main = { id: 't9', title: 'Old task', assigneeIds: ['me@greensglobal.com'], followerIds: [], tags: [], customFieldValues: {}, status: 'not_started', priority: 'medium', projectId: '', parentTaskId: '' };
const kid = (id, title) => ({ ...main, id, title, parentTaskId: 't9' });
let store;
vi.mock('./TasksContext', () => ({ useTasks: () => store }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: () => () => Promise.resolve([]) }) }));
vi.mock('./frequentPeople', async (orig) => ({ ...(await orig()), useFrequentCollaborators: () => [] }));
vi.mock('./RichDescription', () => ({ default: () => <div /> }));
vi.mock('./SayIt', () => ({ default: () => null }));
vi.mock('./AddSeveralModal', () => ({ default: () => null }));

import CreateTaskModal from './CreateTaskModal';

const makeStore = (tasks) => ({
  createTask: vi.fn(() => Promise.resolve({ id: 'new' })), updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(() => Promise.resolve()),
  tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])),
  projects: [], teams: [], myEmail: 'me@greensglobal.com', customFields: [],
  statusMeta: { not_started: { label: 'Not Started' } }, statusOrder: ['not_started'],
});

afterEach(cleanup);

describe('Edit Task > Save Changes and the subtasks', () => {
  it('leaves a subtask that arrived after the form was opened', async () => {
    store = makeStore([main, kid('a', 'Was here')]);
    const { rerender } = render(<CreateTaskModal onClose={() => {}} taskId="t9" />);
    // A teammate adds a subtask; the live refresh brings it in.
    const fns = { createTask: store.createTask, updateTask: store.updateTask, deleteTask: store.deleteTask };
    store = { ...makeStore([main, kid('a', 'Was here'), kid('b', 'Added by a teammate')]), ...fns };
    rerender(<CreateTaskModal onClose={() => {}} taskId="t9" />);
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));
    await waitFor(() => expect(store.updateTask).toHaveBeenCalledWith('t9', expect.anything(), expect.anything()));
    // The deletes ran right after the main save, before the files step.
    await new Promise((r) => setTimeout(r, 30));
    expect(store.deleteTask).not.toHaveBeenCalled();
  });

  it('still deletes a subtask the person removed in the form', async () => {
    store = makeStore([main, kid('a', 'Was here'), kid('c', 'To remove')]);
    render(<CreateTaskModal onClose={() => {}} taskId="t9" />);
    fireEvent.click(screen.getByLabelText('Remove subtask To remove'));
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));
    await waitFor(() => expect(store.deleteTask).toHaveBeenCalledWith('c'));
    expect(store.deleteTask).toHaveBeenCalledTimes(1);
  });
});

// New Task (12/16/2026): a subtask typed in the box but not entered with
// Enter was dropped on Create without a word.
// Create needs a due date and an assignee; one identity, as TaskCreate asks.
const newTask = { dueOn: '2026-12-20', assigneeIds: ['me@greensglobal.com'] };
describe('New Task and a subtask still in the add box', () => {
  it('creates it with the task', async () => {
    store = makeStore([]);
    render(<CreateTaskModal onClose={() => {}} defaults={newTask} />);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Order panels' } });
    fireEvent.change(screen.getByPlaceholderText('Add subtask + Enter'), { target: { value: 'Call the vendor' } });
    fireEvent.click(screen.getByRole('button', { name: /^Create/ }));
    await waitFor(() => expect(store.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Call the vendor', parentTaskId: 'new' })));
    expect(store.createTask).toHaveBeenCalledTimes(2);
  });

  it('counts as unsaved work: closing asks first', async () => {
    store = makeStore([]);
    const onClose = vi.fn();
    render(<CreateTaskModal onClose={onClose} />);
    fireEvent.change(screen.getByPlaceholderText('Add subtask + Enter'), { target: { value: 'Call the vendor' } });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Keep Editing' })).toBeTruthy();
  });
});

// Repeat (12/31/2026): the preview says what the server will do with a moved
// date, and "Every N" has a top.
describe('the repeat of a task', () => {
  it('previews the schedule it keeps when its date is moved', () => {
    store = makeStore([{ ...main, status: 'recurring', dueOn: '2026-10-22',
      recurrence: { freq: 'weekly', daysOfWeek: [5], interval: 1, scheduledOn: '2026-10-23' } }]);
    render(<CreateTaskModal onClose={() => {}} taskId="t9" />);
    expect(screen.getByTestId('recur-preview').textContent).toBe('After 10/22/2026, next due 10/30/2026, 11/06/2026, 11/13/2026');
  });

  it('never sends more than the server takes', async () => {
    store = makeStore([{ ...main, status: 'recurring', dueOn: '2026-10-22', recurrence: { freq: 'custom', unit: 'day', interval: 2 } }]);
    render(<CreateTaskModal onClose={() => {}} taskId="t9" />);
    const box = screen.getByLabelText('Repeat every');
    fireEvent.change(box, { target: { value: '100000' } });
    fireEvent.blur(box);
    expect(box.value).toBe('365');
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));
    await waitFor(() => expect(store.updateTask).toHaveBeenCalledWith('t9', expect.objectContaining({
      recurrence: expect.objectContaining({ interval: 365 }) }), expect.anything()));
  });
});
