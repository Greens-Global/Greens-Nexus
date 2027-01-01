import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

// The open task sheet, fix round of 12/16/2026: each test here failed before
// its fix. The setup is subtaskDrawer.test.jsx's.

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => () => Promise.resolve(k === 'getPeopleDirectory'
  ? [{ email: 'sai@x.com', name: 'Sai Malladi' }, { email: 'ankush@x.com', name: 'Ankush Narkhede' }] : []) }) }));

const parent = { id: 'p', title: 'Remove IT items duplicates', status: 'not_started', priority: 'medium', projectId: '', parentTaskId: '',
  subtaskIds: ['s'], commentIds: [], attachmentIds: [], followerIds: [], tags: [], customFieldValues: {}, completed: false };
const sub = { ...parent, id: 's', title: 'Check the Nexus portal', parentTaskId: 'p', subtaskIds: [] };
const poField = { id: 'cf-po', name: 'PO Number', type: 'text', projectIds: [] };

let state;
vi.mock('./TasksContext', () => ({ useTasks: () => state }));

function makeStore() {
  const tasks = [parent, sub];
  return {
    tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])), teams: [], projects: [], customFields: [poField],
    statusMeta: { not_started: { label: 'Not Started', color: '#888', tint: '#eee' } }, statusOrder: ['not_started'],
    statusOrderFor: () => ['not_started'], loading: false,
    projectName: () => '', teamName: () => '', nameOf: (e) => e, myEmail: 'me@x.com',
    updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(), createTask: vi.fn(() => Promise.resolve({})),
    getComments: vi.fn(() => Promise.resolve([])), addComment: vi.fn(), offerUndo: vi.fn(),
    toggleComplete: vi.fn(() => Promise.resolve()), refresh: vi.fn(), createTeam: vi.fn(),
  };
}

const { default: TaskDetailDrawer } = await import('./TaskDetailDrawer');

beforeEach(() => {
  state = makeStore();
  globalThis.matchMedia = (q) => ({
    matches: false, media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
  });
});

const openMore = () => {
  const more = screen.getByRole('button', { name: /More Details/ });
  if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
};
const title = () => screen.getAllByRole('textbox').find((el) => el.value === parent.title || el.value === sub.title)?.value;
const poBox = () => screen.getByTestId('task-fields').querySelector('input[type="text"]');

describe('Escape on a subtask while typing in a field', () => {
  it('saves the words on the subtask, never on the main task', async () => {
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    fireEvent.click(screen.getAllByText(sub.title)[0]);
    expect(title()).toBe(sub.title);
    openMore();
    const box = poBox();
    box.focus();
    fireEvent.change(box, { target: { value: 'PO-4471' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(title()).toBe(parent.title);
    // The main task's box holds its own (nothing), and being in it and leaving
    // it writes nothing. Focused first: blur() on a box without focus does
    // nothing, so this used to pass whatever the box held.
    expect(poBox().value).toBe('');
    await act(async () => { poBox().focus(); });
    await act(async () => { poBox().blur(); });
    const wrote = state.updateTask.mock.calls.filter(([, p]) => p?.customFieldValues);
    expect(wrote).toEqual([['s', { customFieldValues: { 'cf-po': 'PO-4471' } }]]);
  });
});

describe('Escape in the Share dialog', () => {
  it('closes Share only - the sheet stays on the task it was opened for', () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="p" onClose={onClose} />);
    fireEvent.click(screen.getAllByText(sub.title)[0]);
    fireEvent.click(screen.getByTitle('Share'));
    expect(screen.getByRole('dialog', { name: `Share ${sub.title}` })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(title()).toBe(sub.title);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('the unsent words prompt', () => {
  it('sends once, however many times its button is pressed while it is sending', async () => {
    let land;
    state.createTask = vi.fn(() => new Promise((r) => { land = r; }));
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    const box = screen.getByPlaceholderText(/^Add (a )?subtask$/);
    fireEvent.change(box, { target: { value: 'Half typed' } });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    const send = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Add Subtask' });
    fireEvent.click(send);
    // Enter or Space on the focused button while the first is on its way.
    fireEvent.click(within(screen.getByRole('alertdialog')).getAllByRole('button').at(-1));
    expect(state.createTask).toHaveBeenCalledTimes(1);
    await act(async () => { land({ id: 'n' }); });
  });
});

describe('the due-date conversation after stepping to another task', () => {
  it('does not carry a half-filled proposal from the subtask onto the main task', () => {
    const waiting = { dueOn: '2099-09-26', dueAgreement: 'pending', requesterId: 'neil@x.com', assigneeIds: ['me@x.com'] };
    const p2 = { ...parent, ...waiting };
    const s2 = { ...sub, ...waiting };
    state = { ...state, tasks: [p2, s2], taskById: { p: p2, s: s2 } };
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    fireEvent.click(screen.getAllByText(sub.title)[0]);
    fireEvent.click(screen.getByText('Propose New Date'));
    fireEvent.change(screen.getByPlaceholderText('Why this date? (optional)'), { target: { value: 'Waiting on the vendor' } });
    fireEvent.click(screen.getByTitle('Open the main task'));
    expect(title()).toBe(parent.title);
    // The main task asks its own question, with nothing filled in for it.
    expect(screen.queryByPlaceholderText('Why this date? (optional)')).toBeNull();
    expect(screen.getByText('Propose New Date')).toBeTruthy();
  });
});

describe('adding the first subtask', () => {
  it('keeps the cursor in the add box for the next one', async () => {
    const lone = { ...parent, id: 'x', title: 'No subtasks yet', subtaskIds: [] };
    state = { ...state, tasks: [lone], taskById: { x: lone } };
    state.createTask = vi.fn(async (t) => {
      const made = { ...sub, id: 'n1', title: t.title, parentTaskId: 'x' };
      state = { ...state, tasks: [...state.tasks, made], taskById: { ...state.taskById, n1: made } };
      return made;
    });
    const { rerender } = render(<TaskDetailDrawer taskId="x" onClose={() => {}} />);
    // Empty, the section is folded: open it.
    if (!screen.queryByPlaceholderText(/^Add (a )?subtask$/)) fireEvent.click(screen.getByRole('button', { name: /^Subtasks/ }));
    const box = screen.getByPlaceholderText(/^Add (a )?subtask$/);
    box.focus();
    fireEvent.change(box, { target: { value: 'First one' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    rerender(<TaskDetailDrawer taskId="x" onClose={() => {}} />);
    expect(screen.getAllByText('First one').length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(screen.getByPlaceholderText(/^Add (a )?subtask$/));
  });
});
