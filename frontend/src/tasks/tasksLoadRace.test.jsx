// What happens around a full task load (12/22/2026): an edit made while one is
// on the wire stays, a ping before it lands does not download the workspace
// twice, a failed long-done part is asked for again; and the running timer
// stops on screen when a clock-out stopped it on the server.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup, screen } from '@testing-library/react';

const net = vi.hoisted(() => ({ api: {}, ping: null }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => (net.api[k] ? net.api[k](...a) : Promise.resolve([])) }) }));
vi.mock('../lib/supabase', () => {
  const channel = { on: (_e, _f, fn) => { net.ping = fn; return channel; }, subscribe: () => channel };
  return { supabase: { channel: () => channel, removeChannel: () => {} } };
});
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'pat@greensglobal.com' }) }));
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => (e) => e }));

const T0 = '2026-12-22T10:00:00.000000+00:00', T1 = '2026-12-22T11:00:00.000000+00:00', T2 = '2026-12-22T12:00:00.000000+00:00';
const task = (id, over = {}) => ({ id, title: id, status: 'in_progress', completed: false, modifiedAt: T0, ...over });
const defer = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

let mod, store, deltas;
const Probe = () => { store = mod.useTasks(); return null; };
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async () => { render(<mod.TasksProvider><Probe /></mod.TasksProvider>); await settle(); };
const ids = () => store.tasks.map((t) => t.id);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();   // the store's cache is per page load
  mod = await import('./TasksContext');
  deltas = [];
  net.api = {
    recent: () => Promise.resolve({ tasks: [task('a'), task('b')], deletedIds: [], serverTime: T0 }),
    older: () => Promise.resolve({ tasks: [] }),
    since: (s) => Promise.resolve({ tasks: [], deletedIds: [], serverTime: s }),
    getTasksDelta: (s, part) => { deltas.push([s, part]); return s ? net.api.since(s) : net.api[part || 'whole'](); },
    getRunningTaskTimer: () => Promise.resolve(null),
  };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('an edit made while a full load is on the wire', () => {
  const reopen = async () => {
    await open();
    cleanup();
    const load = defer();
    net.api.recent = () => load.promise;
    deltas = [];
    await open();   // drawn from the cache, the load still out
    expect(ids()).toEqual(['a', 'b']);
    return load;
  };
  const answer = (load) => act(async () => { load.resolve({ tasks: [task('a'), task('b')], deletedIds: [], serverTime: T1 }); await vi.advanceTimersByTimeAsync(0); });

  it('is never shown undone: a change, a new task and a delete all stay', async () => {
    const load = await reopen();
    net.api.updateTask = (id) => Promise.resolve(task(id, { status: 'completed', completed: true, modifiedAt: T2 }));
    net.api.createTask = () => Promise.resolve(task('new', { modifiedAt: T2 }));
    net.api.deleteTask = () => Promise.resolve(null);
    await act(async () => { await store.updateTask('a', { completed: true }); await store.createTask({ title: 'new' }); await store.deleteTask('b'); });
    net.api.since = () => new Promise(() => {});   // the delta behind it has not answered yet
    await answer(load);
    expect(ids()).toEqual(['new', 'a']);
    expect(store.tasks[1].completed).toBe(true);
  });

  it('reads the delta right after, from the cursor those rows are good as of', async () => {
    const load = await reopen();
    await answer(load);
    expect(deltas).toContainEqual([T0, undefined]);
  });

  it('holds for a second caller that shares the load', async () => {
    const load = await reopen();
    net.api.updateTask = (id) => Promise.resolve(task(id, { status: 'completed', completed: true }));
    await act(async () => { await store.updateTask('a', { completed: true }); store.refresh(); });
    net.api.since = () => new Promise(() => {});
    await answer(load);
    expect(store.tasks[0].completed).toBe(true);
  });
});

describe('a ping before the first load is in', () => {
  it('waits for the load and then reads what changed - never the whole workspace', async () => {
    const load = defer();
    net.api.recent = () => load.promise;
    await open();
    net.ping({ new: {} });
    await settle(500);
    expect(deltas).toEqual([['', 'recent']]);
    await act(async () => { load.resolve({ tasks: [task('a')], serverTime: T0 }); await vi.advanceTimersByTimeAsync(0); });
    expect(deltas).toContainEqual([T0, undefined]);
  });

  it('after a load that failed, asks for the recent part only', async () => {
    net.api.recent = () => Promise.reject(new Error('offline'));
    await open();
    deltas = [];
    net.ping({ new: {} });
    await settle(500);   // refused again: no unhandled rejection either
    net.api.recent = () => Promise.resolve({ tasks: [task('a')], serverTime: T0 });
    net.ping({ new: {} });
    await settle(500);
    expect(deltas).toEqual([['', 'recent'], ['', 'recent']]);
    expect(ids()).toEqual(['a']);
  });
});

it('a long-done part that failed is not "everything is in", and the next poll asks again', async () => {
  net.api.older = () => Promise.reject(new Error('offline'));
  await open();
  expect(store.allTasksLoaded).toBe(false);
  net.api.older = () => Promise.resolve({ tasks: [task('old', { completed: true, completedAt: '2020-01-02T00:00:00+00:00' })] });
  await settle(45000);
  expect(store.allTasksLoaded).toBe(true);
  expect(ids()).toContain('old');
});

it('a comment read that failed rejects - it never reads as "no comments"', async () => {
  await open();
  net.api.getTaskComments = () => Promise.reject(new Error('offline'));
  await expect(store.getComments('a')).rejects.toThrow('offline');
});

describe('the running timer', () => {
  const running = { entry: { id: 'e1', taskId: 'a', startedAt: T0 }, task: task('a') };
  const wrote = () => window.dispatchEvent(new CustomEvent('nexus:data-written'));

  it('is read again after a write in this tab, so a clock-out clears it; a failed read keeps it', async () => {
    net.api.getRunningTaskTimer = () => Promise.resolve(running);
    await open();
    expect(store.runningTimer.entry.id).toBe('e1');
    net.api.getRunningTaskTimer = () => Promise.reject(new Error('offline'));
    wrote();
    await settle(500);
    expect(store.runningTimer.entry.id).toBe('e1');
    net.api.getRunningTaskTimer = () => Promise.resolve(null);
    window.dispatchEvent(new Event('focus'));
    await settle(500);
    expect(store.runningTimer).toBeNull();
  });

  it('asks for nothing on a write when no timer runs', async () => {
    net.api.getRunningTaskTimer = vi.fn(() => Promise.resolve(null));
    await open();
    wrote();
    await settle(500);
    expect(net.api.getRunningTaskTimer).toHaveBeenCalledTimes(1);
  });

  it('Stop on a timer that had already stopped says so, and that the note was not added', async () => {
    net.api.getRunningTaskTimer = () => Promise.resolve(running);
    net.api.stopTaskTimer = () => Promise.resolve(null);
    await open();
    await act(async () => { await store.stopTimer({ note: 'wiring' }); });
    expect(store.runningTimer).toBeNull();
    expect(screen.getByText(/^Your timer had already stopped, so your note was not added\./)).toBeTruthy();
    expect(screen.queryByText('Undo')).toBeNull();
  });
});
