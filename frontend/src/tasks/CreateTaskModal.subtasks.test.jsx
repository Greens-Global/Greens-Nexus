// New Task and the subtasks typed in its form.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

let store;
vi.mock('./TasksContext', () => ({ useTasks: () => store }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: () => () => Promise.resolve([]) }) }));
vi.mock('./frequentPeople', async (orig) => ({ ...(await orig()), useFrequentCollaborators: () => [] }));
vi.mock('./RichDescription', () => ({ default: () => <div /> }));
vi.mock('./SayIt', () => ({ default: () => null }));
vi.mock('./AddSeveralModal', () => ({ default: () => null }));
const alert = vi.hoisted(() => vi.fn());
vi.mock('../ui/dialog', async (orig) => { const m = await orig(); return { ...m, dialog: { ...m.dialog, alert } }; });

import CreateTaskModal from './CreateTaskModal';

const makeStore = (tasks) => ({
  createTask: vi.fn(() => Promise.resolve({ id: 'new' })), updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(() => Promise.resolve()),
  tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])),
  projects: [], teams: [], myEmail: 'me@greensglobal.com', customFields: [],
  statusMeta: { not_started: { label: 'Not Started' } }, statusOrder: ['not_started'],
});

afterEach(() => { cleanup(); alert.mockClear(); });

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

  it('a subtask that is refused is named, and the task still counts as made', async () => {
    store = makeStore([]);
    store.createTask = vi.fn((d) => (d.title === 'Call the vendor' ? Promise.reject(new Error('Too many requests.')) : Promise.resolve({ id: 'new' })));
    const onCreated = vi.fn(); const onClose = vi.fn();
    render(<CreateTaskModal onClose={onClose} onCreated={onCreated} defaults={newTask} />);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Order panels' } });
    const box = screen.getByPlaceholderText('Add subtask + Enter');
    for (const title of ['Measure the roof', 'Call the vendor']) { fireEvent.change(box, { target: { value: title } }); fireEvent.keyDown(box, { key: 'Enter' }); }
    fireEvent.click(screen.getByRole('button', { name: /^Create/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(onCreated).toHaveBeenCalledWith({ id: 'new' });
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith('The task was created, but this subtask was not added: "Call the vendor". Too many requests. Open the task and add it again under Subtasks.', { title: 'Some Subtasks Were Not Added' });
  });
});

// Repeat (12/31/2026): "Every N" has a top, the server's own.
describe('the repeat of a new task', () => {
  it('never sends more than the server takes', async () => {
    const createTask = vi.fn(async () => ({ id: 'new' }));
    store = { ...makeStore([]), createTask };
    render(<CreateTaskModal onClose={() => {}} defaults={newTask} />);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Check the gate' } });
    fireEvent.change(screen.getByDisplayValue('Does not repeat'), { target: { value: 'custom' } });
    const box = screen.getByLabelText('Repeat every');
    fireEvent.change(box, { target: { value: '100000' } });
    fireEvent.blur(box);
    expect(box.value).toBe('365');
    fireEvent.click(screen.getByRole('button', { name: /^Create/ }));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      recurrence: expect.objectContaining({ interval: 365 }) })));
  });
});
