// What a person typed on a task belongs to that task and outlives a save that
// fails (Neil's 12/22/2026 rule; 01/01/2027: the title, the text fields and a
// checklist line did not follow it, and Escape on a subtask left its value on
// the main task).
import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const served = vi.hoisted(() => ({}));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => served[k] || (() => Promise.resolve([])) }) }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, myGrantedModules: new Set(), canAccessModule: () => false }) }));
const asked = vi.hoisted(() => ({ alert: null }));
vi.mock('../ui/dialog', async (orig) => { const m = await orig(); return { ...m, dialog: { ...m.dialog, alert: (...a) => asked.alert(...a) } }; });
let state; let redraw; let refuse;
vi.mock('./TasksContext', () => ({ useTasks: () => state }));

const { default: TaskDetailDrawer } = await import('./TaskDetailDrawer');
const ME = 'me@x.com';
let n = 0; let P; let S;
const make = (id, o = {}) => ({ id, title: `Task ${id}`, status: 'not_started', priority: 'medium', projectId: null, parentTaskId: null, accessLevel: 'org', assigneeIds: [ME],
  subtaskIds: [], commentIds: [], attachmentIds: [], followerIds: [], tags: [], customFieldValues: {}, completed: false, description: '', ...o });
const put = (tasks) => { state = { ...state, tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])) }; redraw?.(); };
const set = (id, p) => put(state.tasks.map((t) => (t.id === id ? { ...t, ...p } : t)));
function Sheet(props) { const [, tick] = useState(0); redraw = () => tick((x) => x + 1); return <TaskDetailDrawer onClose={() => {}} {...props} />; }
const screenSize = (phone) => {
  window.matchMedia = globalThis.matchMedia = (q) => ({ matches: phone && /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
};
const settle = (ms = 40) => act(async () => { await new Promise((r) => { setTimeout(r, ms); }); });

beforeEach(() => {
  n += 1; redraw = null; refuse = false; screenSize(false); asked.alert = vi.fn();
  Object.keys(served).forEach((k) => delete served[k]);
  P = make(`p${n}`, { subtaskIds: [`s${n}`] }); S = make(`s${n}`, { parentTaskId: P.id });
  state = {
    teams: [], projects: [], customFields: [{ id: 'po', name: 'PO Number', type: 'text', projectIds: [] }], loading: false,
    statusMeta: { not_started: { label: 'Not Started' } }, statusOrder: ['not_started'], statusOrderFor: () => ['not_started'],
    projectName: () => '', teamName: () => '', nameOf: (e) => e, myEmail: ME, getComments: () => Promise.resolve([]), addComment: vi.fn(),
    deleteTask: vi.fn(), createTask: vi.fn(() => Promise.resolve({ id: 'copy' })), offerUndo: vi.fn(), toggleComplete: vi.fn(), refresh: vi.fn(), refetchTasks: vi.fn(() => Promise.resolve()), applyServerTask: vi.fn(),
    // As the store: on screen at once, put back when the server refuses.
    updateTask: vi.fn(async (id, p) => {
      const was = Object.fromEntries(Object.keys(p).map((k) => [k, state.taskById[id][k]]));
      set(id, p);
      await new Promise((r) => { setTimeout(r, 10); });
      if (refuse) { act(() => set(id, was)); throw new Error('offline'); }
      return {};
    }),
  };
  put([P, S]);
});

const name = () => screen.getByLabelText('Task name');
const openMore = () => { const m = screen.queryByRole('button', { name: /More Details/ }); if (m && m.getAttribute('aria-expanded') !== 'true') fireEvent.click(m); };
const poBox = () => screen.getByText('PO Number').closest('.nx-hist-row').querySelector('input[type="text"]');
const typeIn = (el, v) => { el().focus(); fireEvent.change(el(), { target: { value: v } }); };
const leave = (el) => act(async () => { el().blur(); });
const openSub = () => fireEvent.click(document.querySelector(`[data-subtask-row="${S.id}"]`));

describe.each([['a computer', false], ['a phone', true]])('on %s', (_w, phone) => {
  beforeEach(() => screenSize(phone));

  it('a title whose save is refused stays in the box, says so, and can be sent again', async () => {
    refuse = true;
    render(<Sheet taskId={P.id} />);
    typeIn(name, 'Ten good words'); await leave(name); await settle();
    expect(name().value).toBe('Ten good words');
    expect(screen.getByTestId('title-not-saved')).toHaveTextContent('Your title was not saved.');
    // Still there after stepping to the subtask and back.
    openSub(); expect(name().value).toBe(S.title);
    await act(async () => { fireEvent.click(screen.getByTitle('Open the main task')); });
    expect(name().value).toBe('Ten good words');
    refuse = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); }); await settle();
    expect(state.taskById[P.id].title).toBe('Ten good words');
    expect(screen.queryByTestId('title-not-saved')).toBeNull();
  });

  it('a title left empty goes back to the name it had, and saves nothing', async () => {
    render(<Sheet taskId={P.id} />);
    typeIn(name, '  '); await leave(name);
    expect(name().value).toBe(P.title);
    expect(state.updateTask).not.toHaveBeenCalled();
  });

  it('a title somebody else changes is taken only while nothing here is typed', () => {
    render(<Sheet taskId={P.id} />);
    act(() => set(P.id, { title: 'From Ana' }));
    expect(name().value).toBe('From Ana');
    typeIn(name, 'From Ana, and mine');
    act(() => set(P.id, { title: 'From Ana again' }));
    expect(name().value).toBe('From Ana, and mine');
  });

  it('a text field whose save is refused keeps its words', async () => {
    refuse = true;
    render(<Sheet taskId={P.id} />); openMore();
    typeIn(poBox, 'PO-4471'); await leave(poBox); await settle();
    expect(poBox().value).toBe('PO-4471');
    refuse = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); }); await settle();
    expect(state.taskById[P.id].customFieldValues).toEqual({ po: 'PO-4471' });
  });

  it('Escape on a subtask saves its field there and leaves the main task\'s box alone', async () => {
    render(<Sheet taskId={P.id} />);
    openSub(); openMore();
    typeIn(poBox, 'PO-4471');
    await act(async () => { fireEvent.keyDown(poBox(), { key: 'Escape' }); }); await settle();
    expect(name().value).toBe(P.title);
    expect(poBox().value).toBe('');
    act(() => poBox().focus()); await leave(poBox);
    expect(state.updateTask.mock.calls).toEqual([[S.id, { customFieldValues: { po: 'PO-4471' } }]]);
  });
});

it('a checklist line whose new name is refused is named, with Try Again', async () => {
  const line = { id: 'i1', title: 'Call the vendor', done: false };
  served.getTaskChecklist = () => Promise.resolve([line]);
  let fail = true;
  served.updateTaskChecklistItem = vi.fn((id, p) => (fail ? Promise.reject(Object.assign(new Error('No signal.'), { status: 409 })) : Promise.resolve({ item: { ...line, ...p } })));
  set(P.id, { checklistTotal: 1, checklistDone: 0 });
  render(<Sheet taskId={P.id} />);
  fireEvent.click(await screen.findByText('Call the vendor'));
  const box = screen.getByDisplayValue('Call the vendor');
  fireEvent.change(box, { target: { value: 'Call the HVAC vendor' } });
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
  expect(screen.getByTestId('checklist-not-renamed')).toHaveTextContent('was not changed to "Call the HVAC vendor". No signal.');
  fail = false;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); });
  expect(screen.getByText('Call the HVAC vendor')).toBeTruthy();
  expect(screen.queryByTestId('checklist-not-renamed')).toBeNull();
});

describe('changing how a task repeats', () => {
  const daily = async (o) => {
    set(P.id, { dueOn: '2026-12-31', recurrence: { freq: 'weekly', daysOfWeek: [4] }, ...o });
    render(<Sheet taskId={P.id} />);
    fireEvent.click(screen.getByRole('button', { name: 'Recurrence' }));
    await act(async () => { fireEvent.click(screen.getByText('Daily')); });
    return state.updateTask.mock.calls[0][1];
  };
  it('never reopens a finished or a missed one', async () => {
    expect(await daily({ completed: true, status: 'completed' })).toEqual({ recurrence: { freq: 'daily' } });
  });
  it('nor a missed one', async () => {
    expect(await daily({ completed: true, status: 'missed' })).toEqual({ recurrence: { freq: 'daily' } });
  });
  it('makes an open one Recurring, as before', async () => {
    expect(await daily({ status: 'in_progress' })).toEqual({ recurrence: { freq: 'daily' }, status: 'recurring' });
  });
});

it('Duplicate names the subtasks that were not copied', async () => {
  state.createTask = vi.fn((d) => (d.parentTaskId ? Promise.reject(new Error('Too many requests.')) : Promise.resolve({ id: P.id })));
  render(<Sheet taskId={P.id} />);
  fireEvent.click(screen.getByRole('button', { name: 'More Actions' }));
  fireEvent.click(screen.getByText('Duplicate Task'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Duplicate' })); }); await settle();
  expect(asked.alert).toHaveBeenCalledWith(expect.stringContaining(`"${S.title}"`), { title: 'Some Subtasks Were Not Added' });
});

describe('what the sheet reads again after a change', () => {
  it('a file added is a light read, never the whole workspace, and the file list shows it', async () => {
    let files = [];
    served.getTaskAttachments = vi.fn(() => Promise.resolve(files));
    served.addTaskAttachment = vi.fn((id, d) => { files = [{ id: 'f1', name: d.name, url: 'https://x/f', kind: 'doc', size: '1 KB' }]; return Promise.resolve(files[0]); });
    render(<Sheet taskId={P.id} />); await settle();
    const picker = screen.getByTestId('task-files').querySelector('input[type="file"][multiple]');
    await act(async () => { fireEvent.change(picker, { target: { files: [new File(['x'], 'plan.pdf', { type: 'application/pdf' })] } }); }); await settle();
    expect(screen.getByText('plan.pdf')).toBeTruthy();
    expect(state.refetchTasks).toHaveBeenCalled();
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('a dependency is one save, on this task; the other task is read back', async () => {
    put([P, S, make('other', { title: 'Order steel' })]);
    render(<Sheet taskId={P.id} />); openMore();
    fireEvent.click(screen.getByText('Add Dependency'));
    await act(async () => { fireEvent.click(screen.getByText('Order steel')); }); await settle();
    expect(state.updateTask.mock.calls).toEqual([[P.id, { blockedByIds: ['other'], dependencyTypes: { other: 'FS' } }]]);
    expect(state.refetchTasks).toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove dependency on Order steel' })); }); await settle();
    expect(state.updateTask.mock.calls.slice(1)).toEqual([[P.id, { blockedByIds: [], dependencyTypes: {} }]]);
  });
});
