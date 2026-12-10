import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// A task on a computer is one conversation (Tasks Round 2): no tabs - the
// title, one plain sentence, the page, the thread, the comment box always in
// view, and the fields in a column beside it with the rest under More Details.

vi.mock('../../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const apiOverride = vi.hoisted(() => ({}));
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => apiOverride[k] || (() => Promise.resolve([])) }) }));
vi.mock('../../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => false, myGrantedModules: new Set(), canAccessModule: () => false }),
}));

const ME = 'me@x.com';
const today = new Date();
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const task = {
  id: 't1', title: 'Review change order #14 - grading', status: 'in_progress', priority: 'urgent', projectId: 'p1', parentTaskId: '',
  assigneeIds: [ME], subtaskIds: [], commentIds: ['c1'], attachmentIds: [], followerIds: [], tags: [],
  customFieldValues: {}, completed: false, description: '<p>Check the quantities</p>', dueOn: iso(today),
};
const project = { id: 'p1', name: 'Rocklin Expansion', ownerId: ME, accessLevel: 'restricted', memberIds: [ME], memberRoles: { [ME]: 'owner' } };

let state;
vi.mock('../TasksContext', () => ({ useTasks: () => state }));
const makeStore = (t = task) => ({
  tasks: [t], taskById: { [t.id]: t }, teams: [], projects: [project], customFields: [],
  statusMeta: { in_progress: { label: 'In Progress', color: '#36c', tint: '#eef' }, not_started: { label: 'Not Started', color: '#888' } },
  statusOrder: ['not_started', 'in_progress'], statusOrderFor: () => ['not_started', 'in_progress'], loading: false, runningTimer: null,
  projectName: (id) => (id === 'p1' ? 'Rocklin Expansion' : ''), teamName: () => '', nameOf: (e) => (e === ME ? 'Me Person' : e), myEmail: ME,
  updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(() => Promise.resolve()), createTask: vi.fn(() => Promise.resolve({})),
  getComments: vi.fn(() => Promise.resolve([{ id: 'c1', taskId: 't1', authorId: ME, body: '<p>Numbers look high</p>', createdAt: '2026-12-01T10:00:00Z' }])),
  addComment: vi.fn(() => Promise.resolve({})), offerUndo: vi.fn(),
  toggleComplete: vi.fn(() => Promise.resolve()), refresh: vi.fn(), applyServerTask: vi.fn(),
  startTimer: vi.fn(), stopTimer: vi.fn(),
});

const { default: TaskDetailDrawer } = await import('../TaskDetailDrawer');

beforeEach(() => {
  localStorage.clear();
  globalThis.matchMedia = (q) => ({
    matches: false, media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
  });
  apiOverride.getTaskActivity = () => Promise.resolve([
    { id: 'a1', type: 'priority_changed', actorId: ME, detail: 'set the priority to Urgent', at: '2026-12-01T09:00:00Z' },
  ]);
});

describe('the task sheet on a computer', () => {
  it('reads as one page: title, sentence, fields beside it, the thread and the comment box', async () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    expect(screen.getByTestId('task-sheet-desk')).toBeTruthy();
    expect(screen.getByLabelText('Task name').value).toBe('Review change order #14 - grading');
    const sentence = screen.getByTestId('task-sentence').textContent;
    expect(sentence).toMatch(/^Yours, due today, Urgent, In Progress, in Rocklin Expansion\.$/i);
    // No tab strip.
    expect(screen.queryByRole('button', { name: 'Overview' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Properties' })).toBeNull();
    // The everyday fields, Status and Priority as dropdowns.
    const fields = screen.getByTestId('task-fields');
    for (const label of ['Assignee', 'Due Date', 'Priority', 'Status', 'Projects', 'Collaborators', 'Repeats']) {
      expect(within(fields).getByText(label)).toBeTruthy();
    }
    expect(within(fields).getByRole('button', { name: 'Status' })).toBeTruthy();
    expect(within(fields).getByRole('button', { name: 'Priority' })).toBeTruthy();
    // The comment box, always there.
    expect(screen.getByTestId('task-composer')).toBeTruthy();
    // Comments and changes in one thread.
    await waitFor(() => expect(screen.getByText('Numbers look high')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByTestId('task-thread-event').length).toBe(1));
  });

  it('More Details opens the rest, and stays open for the next task', () => {
    state = makeStore();
    const { unmount } = render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    expect(screen.queryByTestId('task-more-details')).toBeNull();
    const toggle = screen.getByRole('button', { name: /More Details/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    const more = screen.getByTestId('task-more-details');
    for (const label of ['Start Date', 'Show On Card', 'Labels', 'Blocked By', 'Scheduling']) {
      expect(within(more).getByText(label)).toBeTruthy();
    }
    unmount();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    expect(screen.getByTestId('task-more-details')).toBeTruthy();
  });

  it('the header holds four things; the rest are named under "..."', () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    expect(screen.getByRole('button', { name: /Mark Complete/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Share/ })).toBeTruthy();
    expect(screen.queryByTitle('Copy Task Link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More Actions' }));
    for (const name of ['Copy Task Link', 'Expand', 'Duplicate Task', 'Move To...', 'Convert to Ticket', 'Save as Template', 'Mark as Milestone', 'Delete Task']) {
      expect(screen.getByText(name)).toBeTruthy();
    }
  });

  it('Delete still asks first', async () => {
    state = makeStore();
    const { dialog } = await import('../../ui/dialog');
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'More Actions' }));
    fireEvent.click(screen.getByText('Delete Task'));
    await waitFor(() => expect(ask).toHaveBeenCalled());
    expect(state.deleteTask).not.toHaveBeenCalled();
    ask.mockRestore();
  });
});
