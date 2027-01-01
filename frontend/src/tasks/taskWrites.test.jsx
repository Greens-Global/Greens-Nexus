// Task writes that fail, and the undo of a delete (Oct 21 2026).
//  - A refused save puts the fields it touched back. The delta refetch that
//    used to be the only repair never returns a row the server did not
//    change, so the optimistic value used to stick on screen.
//  - A refused delete puts the row back.
//  - Undo after a delete RESTORES the trashed task (same id) instead of
//    creating a copy from its fields.
//  - Bulk delete is one batch with one toast; its Undo restores all of them.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useEffect } from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';

const api = vi.hoisted(() => ({
  updateTask: vi.fn(), deleteTask: vi.fn(), restoreTask: vi.fn(), createTask: vi.fn(), getTasksDelta: vi.fn(), useTaskTemplate: vi.fn(),
  bulkUpdateTasks: vi.fn(), orderTasks: vi.fn(), importTasks: vi.fn(), deleteTaskCustomStatus: vi.fn(), deleteTaskPortfolio: vi.fn(),
  getTaskProjects: vi.fn(), getTaskPortfolios: vi.fn(),
}));
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_, k) => {
      if (api[k]) return api[k];
      return () => Promise.resolve([]);
    },
  }),
}));
vi.mock('../lib/supabase', () => ({ supabase: null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));
const NAMES = { 'jane@x.com': 'Jane Doe', 'john@x.com': 'John Roe' };
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => (e) => NAMES[e] || e }));
vi.mock('./celebrate', () => ({ celebrateCompletion: () => {} }));
const SEED = [
  { id: 'a', title: 'Alpha', priority: 'low', status: 'not_started' },
  { id: 'b', title: 'Bravo', priority: 'low', status: 'not_started' },
  { id: 'c', title: 'Charlie', priority: 'low', status: 'not_started' },
];
vi.mock('./taskStore', () => ({
  FIRST_PAINT: [],
  loadOlderTasks: async () => [],
  withRecent: (prev, recent) => recent,
  withOlder: (prev) => prev,
  taskSnapshot: () => null,
  rememberTaskData: () => {},
  loadTaskData: async (apply) => { apply('tasks', { tasks: SEED.map((t) => ({ ...t })), serverTime: 's' }); },
}));

const dialogAlert = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('../ui/dialog', () => ({ dialog: { alert: dialogAlert, confirm: vi.fn(() => Promise.resolve(true)) } }));

import { TasksProvider, useTasks } from './TasksContext';
import { deleteSelectedTasks } from './lib';

// The live store, kept from an effect (assigning it during render is a side
// effect the hooks lint refuses).
const live = { store: null };
function Probe() {
  const s = useTasks();
  useEffect(() => { live.store = s; });
  return <div data-testid="rows">{s.tasks.map((t) => `${t.id}:${t.priority}`).sort().join(',')}</div>;
}
const rows = () => screen.getByTestId('rows').textContent;
async function mount() {
  render(<TasksProvider><Probe /></TasksProvider>);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.getTasksDelta.mockImplementation(() => Promise.resolve({ tasks: [], deletedIds: [], serverTime: 't' }));
  vi.spyOn(window, 'alert').mockImplementation(() => {});
});

describe('a refused save', () => {
  it('puts the field back instead of leaving the optimistic value', async () => {
    api.updateTask.mockRejectedValue(Object.assign(new Error('Blocked by a dependency'), { status: 409 }));
    await mount();
    await act(async () => { await live.store.updateTask('a', { priority: 'urgent' }).catch(() => {}); });
    expect(rows()).toBe('a:low,b:low,c:low');
    expect(dialogAlert).toHaveBeenCalledWith('Blocked by a dependency');
  });

  it('keeps a save that succeeded', async () => {
    api.updateTask.mockImplementation((id, body) => Promise.resolve({ ...SEED.find((t) => t.id === id), ...body }));
    await mount();
    await act(async () => { await live.store.updateTask('a', { priority: 'urgent' }); });
    expect(rows()).toBe('a:urgent,b:low,c:low');
  });
});

// A save that never reached the server (11/17/2026): api.js's network error
// carries no `status`, and the change used to go back with no word at all -
// after "Completed" had already shown.
describe('a save that did not reach the server', () => {
  const offline = () => Object.assign(new Error("Can't reach Nexus right now. Check your connection and try again."), { isNetworkError: true });

  it('puts the field back and says it was not saved, in the toast, with no alert', async () => {
    api.updateTask.mockRejectedValue(offline());
    await mount();
    await act(async () => { await live.store.updateTask('a', { priority: 'urgent' }).catch(() => {}); });
    expect(rows()).toBe('a:low,b:low,c:low');
    expect(screen.getByText("Not saved. Can't reach Nexus right now. Check your connection and try again.")).toBeTruthy();
    expect(screen.queryByText('Undo')).toBeNull();
    expect(window.alert).not.toHaveBeenCalled();
  });

  it('stays quiet for a caller that says so itself, and for a signed-out session', async () => {
    await mount();
    api.updateTask.mockRejectedValue(offline());
    await act(async () => { await live.store.updateTask('a', { priority: 'urgent' }, { quiet: true }).catch(() => {}); });
    api.updateTask.mockRejectedValue(Object.assign(new Error('Signed out'), { status: 401 }));
    await act(async () => { await live.store.updateTask('a', { priority: 'urgent' }).catch(() => {}); });
    expect(screen.queryByText(/Not saved/)).toBeNull();
    expect(window.alert).not.toHaveBeenCalled();
  });

  it('a bulk change says so too', async () => {
    api.bulkUpdateTasks.mockRejectedValue(offline());
    await mount();
    await act(async () => { await live.store.bulkUpdate(['a', 'b'], { priority: 'urgent' }).catch(() => {}); });
    expect(screen.getByText(/^Not saved\. Can't reach Nexus/)).toBeTruthy();
    expect(window.alert).not.toHaveBeenCalled();
  });
});

describe('Complete', () => {
  const complete = async (id) => {
    vi.useFakeTimers();
    try {
      let done;
      act(() => { done = live.store.toggleComplete(live.store.tasks.find((t) => t.id === id)); });
      await act(async () => { vi.advanceTimersByTime(600); await done; });
    } finally { vi.useRealTimers(); }
  };

  it('says Completed, with Undo, once the save is in', async () => {
    api.updateTask.mockImplementation((id, body) => Promise.resolve({ ...SEED.find((t) => t.id === id), ...body }));
    await mount();
    await complete('a');
    expect(api.updateTask).toHaveBeenCalledWith('a', { completed: true });
    expect(screen.getByText('Completed "Alpha"')).toBeTruthy();
    expect(screen.getByText('Undo')).toBeTruthy();
  });

  it('Undo puts back the status it had, a custom one included', async () => {
    api.updateTask.mockImplementation((id, body) => Promise.resolve({ ...SEED.find((t) => t.id === id), status: 'on-hold', ...body }));
    await mount();
    await act(async () => { await live.store.updateTask('a', { status: 'on-hold' }); });
    await complete('a');
    await act(async () => { fireEvent.click(screen.getByText('Undo')); });
    expect(api.updateTask).toHaveBeenLastCalledWith('a', { completed: false, status: 'on-hold' });
  });

  it('never says Completed for a save that failed - it says the task was not saved', async () => {
    api.updateTask.mockRejectedValue(new Error("Can't reach Nexus right now."));
    await mount();
    await complete('a');
    expect(screen.queryByText('Completed "Alpha"')).toBeNull();
    expect(screen.getByText("Not saved. Can't reach Nexus right now.")).toBeTruthy();
    expect(live.store.tasks.find((t) => t.id === 'a').completed).toBeFalsy();
  });
});

describe('delete', () => {
  it('puts the row back when the server refuses', async () => {
    api.deleteTask.mockRejectedValue(new Error('Not allowed'));
    await mount();
    await act(async () => { await live.store.deleteTask('b').catch(() => {}); });
    expect(rows()).toBe('a:low,b:low,c:low');
  });

  describe('a task and its own subtask picked together', () => {
    const notFound = () => Object.assign(new Error('Task not found'), { status: 404 });
    const nest = () => act(async () => {
      live.store.applyServerTask({ id: 'b', parentTaskId: 'a' });
      live.store.applyServerTask({ id: 'c', parentTaskId: 'b' });
    });

    it('are deleted with one request, counted as both, and Undo restores the one that was sent', async () => {
      api.deleteTask.mockImplementation((id) => (id === 'a' ? Promise.resolve(null) : Promise.reject(notFound())));
      api.restoreTask.mockImplementation((id) => Promise.resolve({ ...SEED.find((t) => t.id === id) }));
      await mount();
      await nest();
      let r;
      await act(async () => { r = await live.store.deleteTasks(['c', 'a']); });   // 'b' between them was not picked
      expect(r).toEqual({ deleted: 2, failed: 0, error: null });
      expect(api.deleteTask.mock.calls).toEqual([['a']]);
      await act(async () => { fireEvent.click(screen.getByText('Undo')); });
      expect(api.restoreTask.mock.calls).toEqual([['a']]);
    });

    it('a refused task still lets its subtask go', async () => {
      const why = new Error('Not allowed');
      api.deleteTask.mockImplementation((id) => (id === 'a' ? Promise.reject(why) : Promise.resolve(null)));
      await mount();
      await nest();
      let r;
      await act(async () => { r = await live.store.deleteTasks(['a', 'b']); });
      expect(r).toEqual({ deleted: 1, failed: 1, error: why });
      expect(rows()).toBe('a:low,c:low');
    });
  });

  it('Undo restores the trashed task with its id, never a recreated copy', async () => {
    api.deleteTask.mockResolvedValue(null);
    api.restoreTask.mockImplementation((id) => Promise.resolve({ ...SEED.find((t) => t.id === id) }));
    await mount();
    await act(async () => { await live.store.deleteTask('b'); });
    expect(rows()).toBe('a:low,c:low');
    expect(screen.getByText('Deleted "Bravo"')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Undo')); await Promise.resolve(); await Promise.resolve(); });
    expect(api.restoreTask).toHaveBeenCalledWith('b');
    expect(api.createTask).not.toHaveBeenCalled();
    expect(rows()).toBe('a:low,b:low,c:low');
  });
});

describe('the delta after a restore', () => {
  // The server keeps a deleted task's tombstone after a restore, so the delta
  // can name the same id as changed AND deleted. Changed wins: the restored
  // row must not vanish again.
  it('keeps a row the delta returns both as changed and as deleted', async () => {
    api.deleteTask.mockResolvedValue(null);
    api.restoreTask.mockImplementation((id) => Promise.resolve({ ...SEED.find((t) => t.id === id) }));
    await mount();
    await act(async () => { await live.store.deleteTasks(['a', 'b']); });
    expect(rows()).toBe('c:low');
    api.getTasksDelta.mockImplementation(() => Promise.resolve({
      tasks: [{ ...SEED[0] }, { ...SEED[1] }], deletedIds: ['a', 'b'], serverTime: 'u',
    }));
    await act(async () => { fireEvent.click(screen.getByText('Undo')); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.getTasksDelta).toHaveBeenCalled();
    expect(rows()).toBe('a:low,b:low,c:low');
  });

  it('still drops a row that is only in deletedIds', async () => {
    api.updateTask.mockRejectedValue(new Error('x'));
    await mount();
    api.getTasksDelta.mockImplementation(() => Promise.resolve({ tasks: [], deletedIds: ['c'], serverTime: 'v' }));
    await act(async () => { await live.store.updateTask('a', { priority: 'high' }).catch(() => {}); await Promise.resolve(); });
    expect(rows()).toBe('a:low,b:low');
  });
});

describe('bulk delete', () => {
  it('is one batch with one toast whose Undo restores every task', async () => {
    api.deleteTask.mockResolvedValue(null);
    api.restoreTask.mockImplementation((id) => Promise.resolve({ ...SEED.find((t) => t.id === id) }));
    await mount();
    let r;
    await act(async () => { r = await live.store.deleteTasks(['a', 'b', 'c']); });
    expect(r).toEqual({ deleted: 3, failed: 0, error: null });
    expect(rows()).toBe('');
    expect(screen.getByText('Deleted 3 tasks')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Undo')); await Promise.resolve(); await Promise.resolve(); });
    expect(api.restoreTask.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'b', 'c']);
    expect(rows()).toBe('a:low,b:low,c:low');
  });

  it('counts the ones the server refused and puts them back', async () => {
    api.deleteTask.mockImplementation((id) => (id === 'b' ? Promise.reject(new Error('Not yours')) : Promise.resolve(null)));
    await mount();
    let r;
    await act(async () => { r = await live.store.deleteTasks(['a', 'b', 'c']); });
    expect(r.deleted).toBe(2);
    expect(r.failed).toBe(1);
    expect(r.error.message).toBe('Not yours');
    expect(rows()).toBe('b:low');
    expect(screen.getByText('Deleted 2 tasks')).toBeTruthy();
  });
});

describe('the bulk bar delete', () => {
  it('says how many could not be deleted', async () => {
    dialogAlert.mockClear();
    const fake = { deleteTasks: vi.fn(() => Promise.resolve({ deleted: 2, failed: 1, error: new Error('Not yours') })) };
    await deleteSelectedTasks(fake, ['a', 'b', 'c']);
    expect(fake.deleteTasks).toHaveBeenCalledWith(['a', 'b', 'c']);
    expect(dialogAlert.mock.calls[0][0]).toBe('Deleted 2 of 3 tasks. 1 could not be deleted and is back in the list. Not yours');
  });

  it('stays quiet when every delete went through', async () => {
    dialogAlert.mockClear();
    await deleteSelectedTasks({ deleteTasks: () => Promise.resolve({ deleted: 3, failed: 0, error: null }) }, ['a', 'b', 'c']);
    expect(dialogAlert).not.toHaveBeenCalled();
  });
});

describe('people a create could not add (Oct 21 2026)', () => {
  it('names them in one notice, by name, and keeps the key out of the stored row', async () => {
    api.createTask
      .mockResolvedValueOnce({ id: 'n1', title: 'Copy one', priority: 'low', droppedPeople: ['jane@x.com'] })
      .mockResolvedValueOnce({ id: 'n2', title: 'Copy two', priority: 'low', droppedPeople: [{ email: 'john@x.com', reason: 'not in the Nexus directory', taskId: 'n2' }, { email: 'jane@x.com', reason: 'has left', taskId: 'n2' }] })
      .mockResolvedValueOnce({ id: 'n3', title: 'Copy three', priority: 'low' });
    await mount();
    let created;
    await act(async () => {
      created = await live.store.createTask({ title: 'Copy one' });
      await live.store.createTask({ title: 'Copy two' });
      await live.store.createTask({ title: 'Copy three' });
    });
    expect('droppedPeople' in created).toBe(false);
    expect(live.store.tasks.some((t) => 'droppedPeople' in t)).toBe(false);
    const notice = screen.getByTestId('dropped-people');
    expect(notice.textContent).toBe('Not added: Jane Doe, John Roe - not in the Nexus directory or no longer with the company.×');
    expect(screen.getAllByTestId('dropped-people')).toHaveLength(1);
  });

  it('says nothing when everyone was added', async () => {
    api.createTask.mockResolvedValue({ id: 'n1', title: 'Fine', priority: 'low' });
    await mount();
    await act(async () => { await live.store.createTask({ title: 'Fine' }); });
    expect(screen.queryByTestId('dropped-people')).toBeNull();
  });

  it('a task started from a template reports them too', async () => {
    api.useTaskTemplate.mockResolvedValue({ id: 'n9', title: 'From template', priority: 'low', droppedPeople: ['jane@x.com'] });
    await mount();
    let r;
    await act(async () => { r = await live.store.startFromTemplate('tpl1', { title: 'From template' }); });
    expect('droppedPeople' in r).toBe(false);
    expect(screen.getByTestId('dropped-people').textContent).toContain('Not added: Jane Doe');
  });
});

// The Tasks review (01/01/2027).
describe('several rows at once', () => {
  const at = (id) => live.store.tasks.find((t) => t.id === id);

  it('a new order lands at once, in one call, and goes back when it is refused', async () => {
    await mount();
    api.orderTasks.mockResolvedValue({ moved: 2 });
    await act(async () => { await live.store.orderTasks([{ id: 'a', position: -2 }, { id: 'b', position: -1 }]); });
    expect(api.orderTasks).toHaveBeenCalledTimes(1);
    expect([at('a').position, at('b').position, at('c').position]).toEqual([-2, -1, undefined]);
    api.orderTasks.mockRejectedValue(Object.assign(new Error('No'), { status: 403 }));
    await act(async () => { await live.store.orderTasks([{ id: 'a', position: 9 }]).catch(() => {}); });
    expect(at('a').position).toBe(-2);
  });

  it('copies come in with the next delta', async () => {
    await mount();
    api.importTasks.mockResolvedValue({ created: 1, errors: [], droppedPeople: [] });
    api.getTasksDelta.mockResolvedValue({ tasks: [{ id: 'a2', title: 'Alpha (copy)', priority: 'low', status: 'not_started' }], deletedIds: [], serverTime: 'u' });
    await act(async () => { await live.store.duplicateTasks(['a'], 'k1'); });
    expect(api.importTasks).toHaveBeenCalledWith({ source: 'copy', copy_ids: ['a'], dry_run: false, notify_assignees: true, import_id: 'k1' });
    expect(api.createTask).not.toHaveBeenCalled();
    expect(at('a2').title).toBe('Alpha (copy)');
  });

  it('a deleted status moves its tasks only once the server said yes', async () => {
    await mount();
    await act(async () => { live.store.applyServerTask({ id: 'a', status: 'wait' }); });
    api.deleteTaskCustomStatus.mockRejectedValue(new Error('Insufficient permissions'));
    await act(async () => { await live.store.deleteCustomStatus('wait').catch(() => {}); });
    expect(at('a').status).toBe('wait');
    api.deleteTaskCustomStatus.mockResolvedValue(null);
    await act(async () => { await live.store.deleteCustomStatus('wait'); });
    expect(at('a').status).toBe('not_started');
    expect(api.updateTask).not.toHaveBeenCalled();
  });
});
