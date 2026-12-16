import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// The thread stays on screen when the sheet steps from a main task to its
// subtask (12/16/2026): the change lines of the task just left must go with
// it - they showed under the subtask until its own lines landed, and for good
// when that load failed.

vi.mock('../../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const apiOverride = vi.hoisted(() => ({}));
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => apiOverride[k] || (() => Promise.resolve([])) }) }));
vi.mock('../../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => false, myGrantedModules: new Set(), canAccessModule: () => false }),
}));

const ME = 'me@x.com';
const main = {
  id: 'p', title: 'Main task', status: 'not_started', priority: 'medium', projectId: '', parentTaskId: '',
  assigneeIds: [ME], subtaskIds: ['s'], commentIds: [], attachmentIds: [], followerIds: [], tags: [], customFieldValues: {}, completed: false,
};
const sub = { ...main, id: 's', title: 'The subtask', parentTaskId: 'p', subtaskIds: [] };

let state;
vi.mock('../TasksContext', () => ({ useTasks: () => state }));
const { default: TaskDetailDrawer } = await import('../TaskDetailDrawer');

beforeEach(() => {
  localStorage.clear();
  globalThis.matchMedia = (q) => ({
    matches: false, media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
  });
  state = {
    tasks: [main, sub], taskById: { p: main, s: sub }, teams: [], projects: [], customFields: [],
    statusMeta: { not_started: { label: 'Not Started', color: '#888' } }, statusOrder: ['not_started'], statusOrderFor: () => ['not_started'],
    loading: false, runningTimer: null, projectName: () => '', teamName: () => '', nameOf: (e) => (e === ME ? 'Me Person' : e), myEmail: ME,
    updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(), createTask: vi.fn(() => Promise.resolve({})),
    getComments: vi.fn(() => Promise.resolve([])), addComment: vi.fn(), offerUndo: vi.fn(),
    toggleComplete: vi.fn(() => Promise.resolve()), refresh: vi.fn(), applyServerTask: vi.fn(), startTimer: vi.fn(), stopTimer: vi.fn(),
  };
});

const line = { id: 'a1', type: 'priority_changed', actorId: ME, detail: 'set the priority to Urgent', at: '2026-12-01T09:00:00Z' };

describe('the thread after stepping to a subtask', () => {
  it('does not keep the main task\'s change lines while the subtask\'s are on their way', async () => {
    apiOverride.getTaskActivity = (id) => (id === 'p' ? Promise.resolve([line]) : new Promise(() => {}));
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    await waitFor(() => expect(screen.getAllByTestId('task-thread-event').length).toBe(1));
    fireEvent.click(screen.getAllByText(sub.title)[0]);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryAllByTestId('task-thread-event').length).toBe(0);
  });

  it('nor when the subtask\'s lines fail to load', async () => {
    apiOverride.getTaskActivity = (id) => (id === 'p' ? Promise.resolve([line]) : Promise.reject(new Error('offline')));
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    await waitFor(() => expect(screen.getAllByTestId('task-thread-event').length).toBe(1));
    fireEvent.click(screen.getAllByText(sub.title)[0]);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryAllByTestId('task-thread-event').length).toBe(0);
    // A failed load is not a wait that never ends.
    await waitFor(() => expect(screen.getByText('No comments or changes yet.')).toBeTruthy());
  });
});
