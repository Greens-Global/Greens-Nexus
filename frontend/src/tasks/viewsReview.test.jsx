// My Tasks, the Dashboard, the Files view and a person's page (the Tasks
// review, 12/22/2026).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';

const net = vi.hoisted(() => ({ files: null, person: null }));
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined
    : k === 'getTaskAttachmentsOf' ? (ids) => net.files(ids)
      : k === 'getPersonProfile' ? (e) => net.person(e)
        : () => Promise.resolve(k === 'getTaskTablePrefs' ? { prefs: {} } : [])) }),
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, canAccessModule: () => false, myGrantedModules: new Map(), myLevel: 1, myEmail: 'me@greensglobal.com' }) }));
vi.mock('./TaskDetailDrawer', () => ({ default: ({ onClose }) => <button onClick={onClose}>Close Task</button> }));
let store;
vi.mock('./TasksContext', async (importOriginal) => ({ ...(await importOriginal()), useTasks: () => store }));

const { default: MyTasksView } = await import('./MyTasksView');
const { default: TasksWorkspace } = await import('./TasksWorkspace');
const { default: PersonView } = await import('./PersonView');
const { DashboardView } = await import('./views/extras');
const { FilesView } = await import('./views/more');
const { __setTablePrefsCache } = await import('./tableCols');

const ME = 'me@greensglobal.com', BO = 'bo@greensglobal.com';
const base = { status: 'not_started', priority: 'medium', assigneeIds: [ME], assigneeId: ME, followerIds: [], subtaskIds: [], commentIds: [], attachmentIds: [], tags: [], completed: false, customFieldValues: {}, projectId: 'p1', startOn: '', dueOn: '' };
const tasks = [
  { ...base, id: 't1', title: 'Order gate parts', priority: 'urgent' },
  { ...base, id: 't2', title: 'Call the roofer', assigneeIds: [ME, BO] },
  { ...base, id: 't3', title: 'Paint the office', status: 'completed', completed: true },
];
const p = { id: 'p1', name: 'Ops', ownerId: ME, accessLevel: 'restricted', memberIds: [ME], memberRoles: { [ME]: 'owner' } };
const statusMeta = { not_started: { label: 'Not Started', color: '#888' }, in_progress: { label: 'In Progress', color: '#48f' }, completed: { label: 'Completed', color: '#4a4' } };
const statusOrder = ['not_started', 'in_progress', 'completed'];

beforeEach(() => {
  __setTablePrefsCache({ mytasks: { view: 'list', group: 'none' } });
  net.files = vi.fn(() => Promise.resolve([]));
  store = {
    tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])), projects: [p], teams: [], portfolios: [], sections: [],
    customFields: [], customStatuses: [], savedViews: [], templates: [], intakeForms: [], bookmarks: new Set(), loading: false, myEmail: ME,
    statusMeta, statusOrder, statusOrderFor: () => statusOrder,
    nameOf: (e) => e, projectName: () => 'Ops', teamName: () => '', teamById: () => null,
    projectById: () => p, portfolioById: () => null,
    toggleComplete: () => {}, toggleBookmark: () => Promise.resolve(), updateTask: () => Promise.resolve({}), createTask: () => Promise.resolve({}),
    setStatus: () => {}, updateProject: () => Promise.resolve(p),
  };
});

describe('My Tasks', () => {
  it('a saved view brings its filters and sort', async () => {
    store.savedViews = [{ id: 'v1', name: 'Urgent Only', view: 'list', group: 'label', filters: { priorities: ['urgent'] }, sort: { key: 'title', dir: 'desc' } }];
    await act(async () => { render(<MyTasksView />); });
    expect(screen.getByText('Call the roofer')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Saved Views/ }));
    await act(async () => { fireEvent.click(screen.getByText('Urgent Only')); });
    expect(screen.getByText('Order gate parts')).toBeTruthy();
    expect(screen.queryByText('Call the roofer')).toBeNull();
    // A grouping My Tasks does not have is left alone.
    expect(screen.getByText('All Tasks')).toBeTruthy();
  });

  it('names the one list All Tasks under Group: None', async () => {
    await act(async () => { render(<MyTasksView />); });
    expect(screen.getByText('All Tasks')).toBeTruthy();
  });

  it("the Dashboard's Total opens every task it counted", async () => {
    await act(async () => { render(<MyTasksView />); });
    fireEvent.click(screen.getByTitle('Dashboard'));
    const total = screen.getByText('Total').closest('button');
    expect(total.textContent).toBe('Total3');
    await act(async () => { fireEvent.click(total); });
    expect(screen.getByText('Paint the office')).toBeTruthy();
    expect(screen.getByText('3 items')).toBeTruthy();
  });
});

describe('the Dashboard', () => {
  it('counts a shared task for everyone on it', () => {
    const onFilter = vi.fn();
    render(<DashboardView tasks={tasks} store={store} onFilter={onFilter} />);
    const bar = (who) => screen.getAllByText(who).map((x) => x.closest('button')).find(Boolean);
    expect(bar(ME).textContent).toBe(`${ME}3`);
    expect(bar(BO).textContent).toBe(`${BO}1`);
  });
});

describe('the bulk bar', () => {
  it('leaves with the List it was ticked in', async () => {
    __setTablePrefsCache({});
    await act(async () => { render(<TasksWorkspace lockedProjectId="p1" />); });
    fireEvent.click(screen.getByText('Order gate parts').closest('[data-task-row]').querySelector('button'));
    expect(screen.getByText('1 selected')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTitle('Board')); });
    expect(screen.queryByText('1 selected')).toBeNull();
  });
});

describe('the Files view', () => {
  const withFiles = [{ ...tasks[0], attachmentIds: ['a1'], modifiedAt: '1' }, { ...tasks[1], attachmentIds: ['a2', 'a3'], modifiedAt: '1' }, tasks[2]];
  const file = (id, taskId, name) => ({ id, taskId, name, url: `https://x/${id}`, kind: 'doc', addedAt: `2026-12-0${id[1]}` });

  it('reads every task at once, and again only when one of them changed', async () => {
    net.files = vi.fn(() => Promise.resolve([file('a1', 't1', 'gate.pdf'), file('a2', 't2', 'roof.pdf')]));
    const show = (list) => <FilesView tasks={list} onOpen={() => {}} nameOf={(e) => e} />;
    const { rerender } = render(show(withFiles));
    expect(await screen.findByText('gate.pdf')).toBeTruthy();
    expect(net.files.mock.calls).toEqual([[['t1', 't2']]]);
    // The 45 second refresh: a new array, nothing new in it.
    await act(async () => { rerender(show(withFiles.map((t) => ({ ...t })))); });
    await act(async () => { rerender(show([...withFiles].reverse().map((t) => (t.id === 't3' ? { ...t, modifiedAt: '9' } : t)))); });
    expect(net.files).toHaveBeenCalledTimes(1);
    await act(async () => { rerender(show(withFiles.map((t) => (t.id === 't1' ? { ...t, attachmentIds: ['a1', 'a4'] } : t)))); });
    expect(net.files).toHaveBeenCalledTimes(2);
  });

  it('a failed read says so, with Try Again - never "No Attachments Yet"', async () => {
    net.files = vi.fn(() => Promise.reject(new Error('throttled')));
    render(<FilesView tasks={withFiles} onOpen={() => {}} nameOf={(e) => e} />);
    expect(await screen.findByText('The files could not be loaded.')).toBeTruthy();
    expect(screen.queryByText('No Attachments Yet')).toBeNull();
    expect(screen.queryByText('0 files')).toBeNull();
    net.files = vi.fn(() => Promise.resolve([file('a1', 't1', 'gate.pdf')]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); });
    expect(screen.getByText('gate.pdf')).toBeTruthy();
  });

  it('asks 500 tasks at a time', async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ ...base, id: `x${i}`, title: `T${i}`, attachmentIds: ['a'] }));
    await act(async () => { render(<FilesView tasks={many} onOpen={() => {}} nameOf={(e) => e} />); });
    expect(net.files.mock.calls.map(([ids]) => ids.length)).toEqual([500, 1]);
  });
});

describe("a person's page", () => {
  it('reads again after a task opened from it is closed, without blanking', async () => {
    const profile = (title) => ({ person: { email: BO, name: 'Bo', inDirectory: true, status: 'active' }, stats: {}, projects: [], teams: [],
      tasks: { assigned: [{ id: 't9', title, completed: false, status: 'not_started', dueOn: '' }], created: [], assignedByYou: [], collaboratingWithYou: [] } });
    net.person = vi.fn(() => Promise.resolve(profile('Old name')));
    render(<PersonView email={BO} name="Bo" onBack={() => {}} />);
    fireEvent.click(await screen.findByText('Old name'));
    net.person = vi.fn(() => Promise.resolve(profile('New name')));
    fireEvent.click(screen.getByText('Close Task'));
    expect(screen.getByText('Old name')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('New name')).toBeTruthy());
  });
});
