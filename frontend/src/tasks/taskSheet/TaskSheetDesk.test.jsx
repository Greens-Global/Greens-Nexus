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
  id: 't1', code: 'TASK-77', title: 'Review change order #14 - grading', status: 'in_progress', priority: 'urgent', projectId: 'p1', parentTaskId: '',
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
    expect(sentence).toMatch(/^Rocklin Expansion · You have this, due today, Urgent, In Progress\.$/i);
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
    // Neither the task's number nor an Assign to beside Comment (Neil, 12/30/2026).
    expect(screen.queryByText(/TASK-77/)).toBeNull();
    expect(screen.queryByText('Assign to…')).toBeNull();
    // Comments and changes in one thread.
    await waitFor(() => expect(screen.getByText('Numbers look high')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByTestId('task-thread-event').length).toBe(1));
  });

  // Neil, 12/23/2026: an x takes a person off in one press; no Message or Call there.
  it('each assignee and collaborator has an x that takes just them off', async () => {
    state = makeStore({ ...task, assigneeIds: [ME, 'bo@x.com'], followerIds: ['cy@x.com', 'di@x.com'] });
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    const fields = screen.getByTestId('task-fields');
    fireEvent.click(within(fields).getByRole('button', { name: 'Remove bo@x.com' }));
    expect(state.updateTask).toHaveBeenCalledWith('t1', { assigneeIds: [ME] });
    fireEvent.click(within(fields).getByRole('button', { name: 'Remove cy@x.com' }));
    expect(state.updateTask).toHaveBeenCalledWith('t1', { followerIds: ['di@x.com'] });
    expect(screen.queryByPlaceholderText('Search people…')).toBeNull();     // the people menu stays shut
    expect(fields.querySelector('.nx-person-actions')).toBeNull();
    await waitFor(() => expect(state.offerUndo).toHaveBeenCalledWith('Changes saved', expect.any(Function)));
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

  // The 12/11/2026 cleanup (Neil approved the before and after).
  it('the title shares its line with the buttons, Mark Complete the one worded button, close an X', () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    const head = screen.getByTestId('task-sheet-desk').querySelector('.tsk-titlerow');
    expect(within(head).getByLabelText('Task name')).toBeTruthy();
    const worded = [...head.querySelectorAll('button')].filter((b) => b.textContent.trim());
    expect(worded.map((b) => b.textContent.trim())).toEqual(['Mark Complete']);
    expect(within(head).getByRole('button', { name: 'Close' }).querySelector('.lucide-x')).toBeTruthy();
  });

  it('a task with no project starts at its title - no empty line above, no stray dot', () => {
    state = makeStore({ ...task, projectId: '' });
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    expect(screen.getByTestId('task-sheet-desk').querySelector('.tsk-head').firstElementChild.className).toContain('tsk-titlerow');
    expect(screen.getByTestId('task-sentence').textContent).toMatch(/^You have this/);
  });

  it('the fields are plain lines: a person, a date, Status and Priority still open as menus', () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    const fields = screen.getByTestId('task-fields');
    expect(within(fields).getByRole('button', { name: 'Assignee: Me Person' }).className).toContain('nx-cell');
    expect(within(fields).getByRole('button', { name: 'Status' }).getAttribute('aria-haspopup')).toBe('menu');
    expect(within(fields).getByText('Add People')).toBeTruthy();
    expect(within(fields).getByText('Does not repeat')).toBeTruthy();
    // No dashed box, no browser select drawn as a box, no "x" on a chip.
    expect(fields.querySelector('[style*="dashed"]')).toBeNull();
  });

  it('the Assignee line opens a menu headed Assignee, in plain words (code review, 12/11/2026)', () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    fireEvent.click(within(screen.getByTestId('task-fields')).getByRole('button', { name: 'Assignee: Me Person' }));
    const head = screen.getByText('Assignee', { selector: 'div' });
    expect(head.style.textTransform).not.toBe('uppercase');
    expect(screen.queryByText('Collaborators', { selector: 'div' })).toBeNull();
  });

  it('an empty Checklist and empty Subtasks each say what they are for; files have no "No attachments yet"', () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    expect(screen.getByText('Small steps to tick off')).toBeTruthy();
    expect(screen.getByText('Work with its own owner or date')).toBeTruthy();
    expect(screen.queryByText('No attachments yet.')).toBeNull();
    expect(screen.getByText('Add From Egnyte').closest('.tsk-files-line')).toBeTruthy();
  });

  it('the comment box is one row: attach (a file or a voice note), formatting, Assign To and Comment', () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    const box = screen.getByTestId('task-composer');
    const format = within(box).getByRole('button', { name: 'Formatting' });
    expect(format.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(format);
    expect(format.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(box).getByRole('button', { name: 'Attach' }));
    expect(screen.getByRole('menuitem', { name: /Attach File/ })).toBeTruthy();
    expect(within(box).getByRole('button', { name: 'Comment' })).toBeTruthy();
  });

  it('a comment under a day line shows its time only', async () => {
    state = makeStore();
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    const row = await waitFor(() => screen.getByText('Numbers look high').closest('[data-comment-id]'));
    expect(row.textContent).not.toMatch(/12\/01\/2026/);
    expect(row.textContent).toMatch(/\d{1,2}:\d{2} (AM|PM)/);
  });
});
