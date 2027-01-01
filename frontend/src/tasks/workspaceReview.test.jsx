// The project / workspace list and its views (the Tasks review, 01/01/2027).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

const files = vi.hoisted(() => ({ asked: [] }));
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined
    : k === 'getTaskAttachmentsOf' ? (ids) => { files.asked.push(...ids); return Promise.resolve([]); }
      : () => Promise.resolve(k === 'getTaskTablePrefs' ? { prefs: {} } : [])) }),
}));
let manager = false;
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => manager, canAccessModule: () => manager, myGrantedModules: new Map(), myLevel: 1 }) }));
vi.mock('./TaskDetailDrawer', async (importOriginal) => ({ ...(await importOriginal()), default: ({ taskId }) => <div>Open: {taskId}</div> }));
let store;
vi.mock('./TasksContext', async (importOriginal) => ({ ...(await importOriginal()), useTasks: () => store }));

const { default: TasksWorkspace } = await import('./TasksWorkspace');
const { default: MyTasksView } = await import('./MyTasksView');
const { EMPTY_FILTER } = await import('./lib');
const { dialog } = await import('../ui/dialog');
const { __setTablePrefsCache } = await import('./tableCols');

const ME = 'me@greensglobal.com', ANA = 'ana@greensglobal.com', BO = 'bo@greensglobal.com';
const base = { status: 'not_started', priority: 'medium', assigneeIds: [], followerIds: [], subtaskIds: [], commentIds: [], attachmentIds: [], tags: [], completed: false, customFieldValues: {}, projectId: 'p1', startOn: '', dueOn: '' };
const statusMeta = { not_started: { label: 'Not Started', color: '#888', tint: '#eee' }, completed: { label: 'Completed', color: '#4a4', tint: '#eee' }, wait: { label: 'Waiting on Permit', color: '#123456', tint: '#eee' } };
const project = (role = 'owner') => ({ id: 'p1', name: 'Ops', ownerId: role === 'owner' ? ME : BO, accessLevel: 'restricted', memberIds: [ME], memberRoles: { [ME]: role } });

const setTasks = (rows) => { store.tasks = rows; store.taskById = Object.fromEntries(rows.map((t) => [t.id, t])); };
const setProject = (p) => { store.projects = [p]; store.projectById = (id) => (id === 'p1' ? p : null); };
beforeEach(() => {
  manager = false;
  files.asked = [];
  __setTablePrefsCache({ richlist: { sort: { key: 'manual', dir: 'asc' } } });
  store = {
    teams: [], portfolios: [], sections: [], customFields: [], customStatuses: [], savedViews: [], templates: [], intakeForms: [],
    bookmarks: new Set(), loading: false, myEmail: ME, statusMeta, statusOrder: ['not_started', 'completed'], statusOrderFor: () => ['not_started', 'completed'],
    nameOf: (e) => e, projectName: () => 'Ops', teamName: () => '', teamById: () => null, portfolioById: () => null,
    toggleComplete: vi.fn(), toggleBookmark: () => Promise.resolve(), updateTask: vi.fn(() => Promise.resolve({})), orderTasks: vi.fn(() => Promise.resolve({})),
    createTask: vi.fn(() => Promise.resolve({ id: 'new' })), bulkUpdate: vi.fn(() => Promise.resolve([])), setStatus: vi.fn(), updateProject: () => Promise.resolve({}), moveTask: vi.fn(),
  };
  setProject(project());
  setTasks([{ ...base, id: 't1', title: 'Order gate parts' }, { ...base, id: 't2', title: 'Call the roofer' }]);
});
afterEach(() => vi.restoreAllMocks());

const open = async (props = { lockedProjectId: 'p1' }) => { let r; await act(async () => { r = render(<TasksWorkspace {...props} />); }); return r; };
const row = (title) => screen.getByText(title).closest('[data-task-row]');
const tab = (name) => act(async () => { fireEvent.click(screen.getByTitle(name)); });

describe('the batch', () => {
  it('leaves out the rows of a folded group', async () => {
    await open();
    for (const t of ['Order gate parts', 'Call the roofer']) fireEvent.click(within(row(t)).getByRole('checkbox', { name: `Select ${t}` }));
    expect(screen.getByText('2 selected')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('2 items')); });
    expect(screen.queryByText('Order gate parts')).toBeNull();
    expect(screen.queryByText('2 selected')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('2 items')); });
    expect(screen.getByText('2 selected')).toBeTruthy();   // still ticked when they come back
  });
});

describe('Add task... under a group files it there', () => {
  const add = async (at) => {
    const box = screen.getAllByPlaceholderText('Add task…')[at];
    fireEvent.change(box, { target: { value: 'New one' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
  };

  it("in a project's section", async () => {
    store.sections = [{ id: 's1', projectId: 'p1', name: 'Design', position: 1, custom: true }];
    __setTablePrefsCache({ projectViews: { data: { p1: { view: 'list', group: 'section' } } } });
    await open();
    await add(0);
    expect(store.createTask.mock.calls[0][0].sectionId).toBeUndefined();   // No Section
    await add(1);
    expect(store.createTask.mock.calls[1][0]).toMatchObject({ projectId: 'p1', sectionId: 's1' });
  });

  it('with the select option of a field', async () => {
    store.customFields = [{ id: 'cf1', name: 'Stage', type: 'select', options: [{ id: 'o1', label: 'Design' }, { id: 'o2', label: 'Build' }], projectIds: ['p1'] }];
    setTasks([{ ...base, id: 't1', title: 'Order gate parts', customFieldValues: { cf1: 'o2' } }]);
    __setTablePrefsCache({ projectViews: { data: { p1: { view: 'list', group: 'cf:cf1' } } } });
    await open();
    await add(0);
    expect(store.createTask.mock.calls[0][0].customFieldValues).toEqual({ cf1: 'o2' });
  });

  it('with the person of a People field, kept as a list', async () => {
    store.customFields = [{ id: 'cf2', name: 'Inspector', type: 'people', projectIds: ['p1'] }];
    setTasks([{ ...base, id: 't1', title: 'Order gate parts', customFieldValues: { cf2: [ANA] } }]);
    __setTablePrefsCache({ projectViews: { data: { p1: { view: 'list', group: 'cf:cf2' } } } });
    await open();
    await add(0);
    expect(store.createTask.mock.calls[0][0].customFieldValues).toEqual({ cf2: [ANA] });
  });

  it("in the person's own section, off a project", async () => {
    __setTablePrefsCache({ richlist: { group: 'section' }, mytasks: { customSections: { list: [{ id: 'mine', name: 'Annual' }], assign: { t1: 'mine' } } } });
    await open({});
    const box = screen.getByText('Order gate parts').closest('[data-task-row]').parentElement.querySelector('[placeholder="Add task…"]');
    fireEvent.change(box, { target: { value: 'File taxes' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    setTasks([...store.tasks, { ...base, id: 'new', title: 'File taxes' }]);
    await open({});
    const block = screen.getAllByText('File taxes').at(-1).closest('[data-task-row]').parentElement;
    expect(within(block).getByText('Order gate parts')).toBeTruthy();   // the same section
  });

  it('and through the full Create form when the project needs more', async () => {
    store.sections = [{ id: 's1', projectId: 'p1', name: 'Design', position: 1, custom: true }];
    store.customFields = [{ id: 'cf1', name: 'Entity', type: 'text', projectIds: ['p1'], requiredProjectIds: ['p1'] }];
    __setTablePrefsCache({ projectViews: { data: { p1: { view: 'list', group: 'section' } } } });
    await open();
    await add(1);
    expect(store.createTask).not.toHaveBeenCalled();
    // What the form then saves is CreateTaskModal's own test.
    expect(within(screen.getByRole('dialog')).getByDisplayValue('New one')).toBeTruthy();
  });
});

describe('a screen opened on one person stays on them', () => {
  const ana = () => open({ title: 'Tasks · Ana', initialFilters: { ...EMPTY_FILTER, assigneeIds: [ANA] }, onBack: () => {} });
  beforeEach(() => setTasks([
    { ...base, id: 'a', title: 'Ana alone', assigneeIds: [ANA] },
    { ...base, id: 'b', title: 'Ana and Bo', assigneeIds: [ANA, BO] },
    { ...base, id: 'c', title: 'Bo alone', assigneeIds: [BO] },
  ]));

  it('on every tab', async () => {
    await ana();
    await tab('Board');
    expect(screen.getByText('Ana alone')).toBeTruthy();
    expect(screen.queryByText('Bo alone')).toBeNull();
  });

  it('and from a Dashboard bar: what she shares with Bo', async () => {
    await ana();
    await tab('Dashboard');
    await act(async () => { fireEvent.click(screen.getAllByText('bo@greensglobal.com').at(-1)); });
    expect(screen.getByText('Ana and Bo')).toBeTruthy();
    expect(screen.queryByText('Ana alone')).toBeNull();
    expect(screen.queryByText('Bo alone')).toBeNull();
  });
});

describe('My Tasks: Tasks by Assignee', () => {
  it('opens exactly the tasks the bar counted, and Clear Filters brings the rest back', async () => {
    setTasks([
      { ...base, id: 'a', title: 'Mine alone', assigneeIds: [ME] },
      { ...base, id: 'b', title: 'With Bo', assigneeIds: [ME, BO] },
      { ...base, id: 'd', title: 'With Bo, done', assigneeIds: [ME, BO], completed: true, status: 'completed' },
      { ...base, id: 'c', title: 'Bo alone', assigneeIds: [BO] },
    ]);
    __setTablePrefsCache({ mytasks: { view: 'dashboard', group: 'none' } });
    await act(async () => { render(<MyTasksView />); });
    await act(async () => { fireEvent.click(screen.getAllByText('bo@greensglobal.com').at(-1)); });
    expect(screen.getByText('With Bo') && screen.getByText('With Bo, done')).toBeTruthy();
    expect(screen.queryByText('Mine alone')).toBeNull();
    expect(screen.queryByText('Bo alone')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    expect(screen.getByText('Shared With')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Clear Filters')); });
    expect(screen.getByText('Mine alone')).toBeTruthy();
  });
});

describe('subtasks in the other views', () => {
  beforeEach(() => {
    const due = new Date(); const iso = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-15`;
    setTasks([
      { ...base, id: 'main', title: 'Main job', subtaskIds: ['kid'], assigneeIds: [ANA], estimateHours: 2, dueOn: iso },
      { ...base, id: 'kid', title: 'Small part', projectId: '', parentTaskId: 'main', attachmentIds: ['f1'], assigneeIds: [ANA], estimateHours: 3, dueOn: iso },
    ]);
  });

  it('Files reads a file on a subtask', async () => {
    await open();
    await tab('Files');
    expect(files.asked).toEqual(['kid']);
  });

  it('the Calendar shows them once Show Subtasks is on, with whose they are', async () => {
    await open();
    await tab('Calendar');
    expect(screen.getByText('Main job')).toBeTruthy();
    expect(screen.queryByText('Small part')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show Subtasks/ })); });
    expect(screen.getByText('Small part').closest('button').title).toMatch(/subtask of "Main job"/);
    // Each view keeps its own switch.
    await tab('Timeline');
    expect(screen.getByRole('button', { name: /Show Subtasks/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('Workload counts their hours once it is on', async () => {
    manager = true;
    await open({});
    await tab('Workload');
    expect(screen.getByText('1 open task')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show Subtasks/ })); });
    expect(screen.getByText('2 open tasks')).toBeTruthy();
  });
});

describe('dragging in Sort: Manual', () => {
  const list = (...pos) => setTasks(['a', 'b', 'c', 'd'].slice(0, pos.length).map((id, i) => ({ ...base, id, title: `Row ${id}`, position: pos[i] })));
  const drag = async (from, onto) => {
    const dataTransfer = { setData() {}, effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(row(from), { dataTransfer });
    fireEvent.dragOver(row(onto), { dataTransfer, clientY: 10 });   // jsdom: the lower half
    await act(async () => { fireEvent.drop(row(onto), { dataTransfer, clientY: 10 }); });
  };
  // The list as it stands after the writes.
  const after = () => {
    const at = Object.fromEntries(store.tasks.map((t) => [t.id, t.position]));
    for (const [rows] of store.orderTasks.mock.calls) for (const r of rows) at[r.id] = r.position;
    for (const [id, p] of store.updateTask.mock.calls) at[id] = p.position;
    return Object.keys(at).sort((x, y) => at[x] - at[y]).join('');
  };

  it('writes one row when there is room', async () => {
    list(1, 2, 3);
    await open();
    await drag('Row a', 'Row b');
    expect(store.updateTask).toHaveBeenCalledWith('a', { position: 2.5 });
    expect(store.orderTasks).not.toHaveBeenCalled();
  });

  it('makes room among rows that share a position, in one more call', async () => {
    list(0, 0, 0, 0);
    await open();
    await drag('Row a', 'Row c');
    expect(after()).toBe('bcad');
    expect(store.orderTasks).toHaveBeenCalledTimes(1);
    expect(store.orderTasks.mock.calls[0][0].length).toBeLessThan(3);
  });

  it('lands where it was dropped in a descending list too', async () => {
    __setTablePrefsCache({ richlist: { sort: { key: 'manual', dir: 'desc' } } });
    list(4, 3, 2, 1);
    await open();
    await drag('Row a', 'Row d');   // under the last one
    expect(after().split('').reverse().join('')).toBe('bcda');
  });
});

describe('somebody who may only view', () => {
  beforeEach(() => {
    setProject(project('viewer'));
    setTasks([
      { ...base, id: 't1', title: 'Order gate parts', dueOn: '2026-03-04', assigneeIds: [BO] },
      { ...base, id: 't2', title: 'Theirs to do', assigneeIds: [ME] },
    ]);
  });

  it('reads the row and opens it, and is offered nothing to change', async () => {
    await open();
    const r = row('Order gate parts');
    expect(within(r).queryByTitle('Complete')).toBeNull();
    expect(within(r).queryByRole('checkbox')).toBeNull();
    expect(within(r).queryByTitle('Due Date')).toBeNull();
    expect(r.getAttribute('draggable')).toBe('false');
    expect(within(r).getByText('Not Started')).toBeTruthy();
    expect(within(r).getAllByRole('button')).toHaveLength(1);   // More Actions
    await act(async () => { fireEvent.click(within(r).getByText('Not Started')); });
    expect(screen.getByText('Open: t1')).toBeTruthy();
  });

  it('keeps everything on a task given to them, and Select All takes only those', async () => {
    await open();
    expect(within(row('Theirs to do')).getByTitle('Complete')).toBeTruthy();
    fireEvent.click(screen.getByTitle(/^Select all in/));
    expect(screen.getByText('1 selected')).toBeTruthy();
    fireEvent.click(row('Order gate parts'), { ctrlKey: true });
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('the Board has no Complete on it, and no column to add or delete', async () => {
    store.customStatuses = [{ id: 'wait', label: 'Waiting on Permit', projectIds: ['p1'] }];
    await open();
    await tab('Board');
    const card = row('Order gate parts');
    expect(within(card).queryByLabelText('Mark Complete')).toBeNull();
    expect(within(row('Theirs to do')).getByLabelText('Mark Complete')).toBeTruthy();
    expect(screen.queryByTitle('Delete Column')).toBeNull();
    expect(screen.queryByText('Add Column')).toBeNull();
  });
});

describe('the board: deleting a column', () => {
  it('is one call for a manager; the server moves the tasks', async () => {
    manager = true;
    store.customStatuses = [{ id: 'wait', label: 'Waiting on Permit', projectIds: ['p1'] }];
    store.deleteCustomStatus = vi.fn(() => Promise.reject(new Error('Insufficient permissions')));
    setTasks([{ ...base, id: 't1', title: 'Order gate parts', status: 'wait' }]);
    vi.spyOn(dialog, 'confirm').mockImplementation((_m, o) => o.onConfirm().catch(() => {}));
    await open();
    await tab('Board');
    await act(async () => { fireEvent.click(screen.getByTitle('Delete Column')); });
    expect(store.deleteCustomStatus).toHaveBeenCalledWith('wait');
    expect(store.setStatus).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
  });
});

describe('the Calendar', () => {
  it('"+N more" opens the whole day, and a task from it', async () => {
    const d = new Date(); const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-15`;
    setTasks(Array.from({ length: 7 }, (_, i) => ({ ...base, id: `d${i}`, title: `Due ${i}`, dueOn: iso, status: 'wait' })));
    await open();
    await tab('Calendar');
    const more = screen.getByRole('button', { name: /^4 more on/ });
    // A custom status keeps its color on a chip.
    expect(screen.getByText('Due 0').closest('button').style.color).toBe('rgb(18, 52, 86)');
    await act(async () => { fireEvent.click(more); });
    const day = screen.getByRole('dialog', { name: /^Everything on/ });
    expect(within(day).getAllByText(/^Due \d$/)).toHaveLength(7);
    expect(day.contains(document.activeElement)).toBe(true);
    await act(async () => { fireEvent.click(within(day).getByText('Due 6')); });
    expect(screen.getByText('Open: d6')).toBeTruthy();
  });
});

describe('the toolbar', () => {
  it('counts a custom field among the filters', async () => {
    store.customFields = [{ id: 'cf1', name: 'Stage', type: 'select', options: [{ id: 'o1', label: 'Design' }], projectIds: ['p1'] }];
    await open({ lockedProjectId: 'p1', initialFilters: { ...EMPTY_FILTER, customFields: { cf1: ['o1'] } } });
    expect(screen.getByRole('button', { name: 'Filters · 1' })).toBeTruthy();
  });

  it('sets a Custom Range with the mouse, and Escape closes the calendar before the menu', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Date' }));
    const from = () => within(screen.getByText('Custom Range').parentElement.parentElement).getAllByTitle('Set date')[0];
    fireEvent.click(from());
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    expect(document.querySelector('[data-nx-calendar]')).toBeNull();
    expect(screen.getByText('Custom Range')).toBeTruthy();
    fireEvent.click(from());
    const day = document.querySelector('[data-nx-calendar] [data-day]');
    fireEvent.mouseDown(day); fireEvent.mouseUp(day);
    await act(async () => { fireEvent.click(day); });
    expect(from().textContent).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    expect(screen.queryByText('Custom Range')).toBeNull();
  });

  it('keeps the name of a view that did not save, and says so', async () => {
    store.savedViews = [{ id: 'v1', name: 'Old One', view: 'list', filters: {} }];
    store.createSavedView = vi.fn(() => Promise.reject(new Error('The server did not answer.')));
    store.deleteSavedView = vi.fn(() => Promise.reject(new Error('The server did not answer.')));
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    const say = vi.spyOn(dialog, 'alert').mockImplementation(() => {});
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Saved Views' }));
    fireEvent.click(screen.getByText('Save Current View'));
    const box = screen.getByLabelText('View name');
    fireEvent.change(box, { target: { value: 'Late Work' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(screen.getByLabelText('View name').value).toBe('Late Work');
    expect(screen.getByRole('alert').textContent).toMatch(/Not saved\. The server did not answer/);
    await act(async () => { fireEvent.click(screen.getByTitle('Delete View')); });
    expect(say.mock.calls[0][0]).toMatch(/"Old One" was not deleted/);
  });
});
