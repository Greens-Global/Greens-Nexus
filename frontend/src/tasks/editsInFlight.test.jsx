// Saves that are still on their way (01/01/2027): no server row that lands
// meanwhile takes back what was just picked, a refused save takes back only
// itself, and a poll that brings nothing new redraws nothing.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useEffect } from 'react';
import { render, act } from '@testing-library/react';

const api = vi.hoisted(() => ({ updateTask: null, getTasksDelta: null, createTask: null, deleteTask: null, bulkUpdateTasks: null }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => api[k] || (() => Promise.resolve([])) }) }));
vi.mock('../lib/supabase', () => ({ supabase: null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => (e) => e }));
vi.mock('../ui/dialog', () => ({ dialog: { alert: vi.fn(() => Promise.resolve()), confirm: vi.fn() } }));
const SEED = { id: 'a', title: 'Alpha', priority: 'low', status: 'not_started', assigneeIds: [], tags: [] };
vi.mock('./taskStore', () => ({
  FIRST_PAINT: [], loadOlderTasks: async () => [], withRecent: (prev, recent) => recent, withOlder: (prev) => prev,
  taskSnapshot: () => null, rememberTaskData: () => {},
  loadTaskData: async (apply) => { apply('tasks', { tasks: [{ ...SEED }, { ...SEED, id: 'b', title: 'Bravo' }], serverTime: 's' }); },
}));

import { TasksProvider, useTasks } from './TasksContext';

const live = { store: null, draws: 0 };
function Probe() {
  const s = useTasks();
  useEffect(() => { live.store = s; live.draws += 1; });
  return null;
}
const settle = () => act(async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); });
// A call whose answer the test gives when it likes.
const held = () => {
  const calls = [];
  const fn = (...args) => new Promise((resolve, reject) => { calls.push({ args, resolve, reject }); });
  return { fn, calls };
};
const nothing = { tasks: [], deletedIds: [], serverTime: 't' };
const row = (id = 'a') => live.store.tasks.find((t) => t.id === id);
const save = (patch, id = 'a') => { let p; act(() => { p = live.store.updateTask(id, patch); p.catch(() => {}); }); return p; };
const answer = async (call, v) => { call.resolve(v); await settle(); };

let saves;
beforeEach(async () => {
  saves = held();
  api.updateTask = saves.fn;
  api.getTasksDelta = async () => nothing;
  api.createTask = null; api.deleteTask = null; api.bulkUpdateTasks = null;
  render(<TasksProvider><Probe /></TasksProvider>);
  await settle();
});

describe('a save still on its way', () => {
  it('three people ticked one after another all stay, whatever has answered', async () => {
    const tick = (who) => save({ assigneeIds: [...row().assigneeIds, who] });
    tick('ana'); tick('bob');
    await answer(saves.calls[0], { ...SEED, assigneeIds: ['ana'] });
    expect(row().assigneeIds).toEqual(['ana', 'bob']);
    tick('cy');
    expect(row().assigneeIds).toEqual(['ana', 'bob', 'cy']);
    await answer(saves.calls[1], { ...SEED, assigneeIds: ['ana', 'bob'] });
    expect(row().assigneeIds).toEqual(['ana', 'bob', 'cy']);
    await answer(saves.calls[2], { ...SEED, assigneeIds: ['ana', 'bob', 'cy'] });
    expect(row().assigneeIds).toEqual(['ana', 'bob', 'cy']);
    expect(saves.calls[2].args[1]).toEqual({ assignee_emails: ['ana', 'bob', 'cy'] });
  });

  it('two changes to one task reach the server in the order they were made', async () => {
    save({ priority: 'high' }); save({ priority: 'urgent' });
    await settle();
    expect(saves.calls).toHaveLength(1);
    await answer(saves.calls[0], { ...SEED, priority: 'high' });
    expect(row().priority).toBe('urgent');
    expect(saves.calls[1].args[1]).toEqual({ priority: 'urgent' });
    await answer(saves.calls[1], { ...SEED, priority: 'urgent' });
    expect(row().priority).toBe('urgent');
    // Another task never waits.
    save({ priority: 'high' }); save({ priority: 'high' }, 'b');
    await settle();
    expect(saves.calls.slice(2).map((c) => c.args[0])).toEqual(['a', 'b']);
  });

  it('a refetch that lands meanwhile changes everything but the field being saved', async () => {
    save({ priority: 'high' });
    api.getTasksDelta = async () => ({ ...nothing, tasks: [{ ...SEED, title: 'Renamed by Ana' }] });
    await act(() => live.store.refetchTasks());
    expect(row()).toMatchObject({ title: 'Renamed by Ana', priority: 'high' });
  });

  it('a bulk answer that lands meanwhile does too', async () => {
    const bulk = held(); api.bulkUpdateTasks = bulk.fn;
    act(() => { live.store.bulkUpdate(['a', 'b'], { dueOn: '2027-01-08' }); });
    save({ priority: 'high' });
    await answer(bulk.calls[0], [{ ...SEED, dueOn: '2027-01-08' }, { ...SEED, id: 'b', dueOn: '2027-01-08' }]);
    expect(row()).toMatchObject({ dueOn: '2027-01-08', priority: 'high' });
    expect(row('b').dueOn).toBe('2027-01-08');
  });

  it('a task moved by another task\'s save keeps its own field being saved', async () => {
    save({ priority: 'high' }, 'b');
    save({ dueOn: '2027-01-08' });
    await answer(saves.calls[1], { ...SEED, dueOn: '2027-01-08', moved: [{ task: { ...SEED, id: 'b', startOn: '2027-01-11' } }] });
    expect(row('b')).toMatchObject({ startOn: '2027-01-11', priority: 'high' });
  });

  it('refused, takes back only itself - the change after it stays', async () => {
    save({ title: 'New name' }); save({ priority: 'high' });
    saves.calls[0].reject(Object.assign(new Error('no'), { status: 422 }));
    await settle();
    expect(row()).toMatchObject({ title: 'Alpha', priority: 'high' });
    await answer(saves.calls[1], { ...SEED, priority: 'high' });
    expect(row()).toMatchObject({ title: 'Alpha', priority: 'high' });
  });

  it('refused first of two on one field: the second stands; refused second: the first does', async () => {
    save({ priority: 'high' }); save({ priority: 'urgent' });
    saves.calls[0].reject(new Error('offline'));
    await settle();
    expect(row().priority).toBe('urgent');
    await answer(saves.calls[1], { ...SEED, priority: 'urgent' });
    save({ priority: 'high' }); save({ priority: 'medium' });
    await answer(saves.calls[2], { ...SEED, priority: 'high' });
    saves.calls[3].reject(new Error('offline'));
    await settle();
    expect(row().priority).toBe('high');
  });

  it('refused, goes back to what the server holds now, not to what it held then', async () => {
    save({ priority: 'high' });
    api.getTasksDelta = async () => ({ ...nothing, tasks: [{ ...SEED, priority: 'urgent' }] });
    await act(() => live.store.refetchTasks());
    saves.calls[0].reject(new Error('offline'));
    await settle();
    expect(row().priority).toBe('urgent');
  });
});

describe('a refetch sent before a write of ours landed', () => {
  it('does not put the older row back, and the next read starts from the same place', async () => {
    const read = held(); api.getTasksDelta = read.fn;
    act(() => { live.store.refetchTasks(); });
    save({ priority: 'high' });
    await answer(saves.calls[0], { ...SEED, priority: 'high' });
    await answer(read.calls[0], { ...nothing, tasks: [{ ...SEED }], serverTime: 'later' });
    expect(row().priority).toBe('high');
    act(() => { live.store.refetchTasks(); });
    expect(read.calls[1].args[0]).toBe('s');
    // That one was sent after, so what it says stands.
    await answer(read.calls[1], { ...nothing, tasks: [{ ...SEED, priority: 'medium' }], serverTime: 'later' });
    expect(row().priority).toBe('medium');
  });

  it('does not bring a deleted task back', async () => {
    const read = held(); api.getTasksDelta = read.fn; api.deleteTask = async () => null;
    act(() => { live.store.refetchTasks(); });
    await act(() => live.store.deleteTask('a'));
    await answer(read.calls[0], { ...nothing, tasks: [{ ...SEED }] });
    expect(row()).toBeUndefined();
  });

  it('a new task a refetch brought first is listed once', async () => {
    const made = held(); api.createTask = made.fn;
    act(() => { live.store.createTask({ title: 'New' }); });
    api.getTasksDelta = async () => ({ ...nothing, tasks: [{ ...SEED, id: 'n' }] });
    await act(() => live.store.refetchTasks());
    await answer(made.calls[0], { ...SEED, id: 'n' });
    expect(live.store.tasks.filter((t) => t.id === 'n')).toHaveLength(1);
  });
});

it('a poll that brings nothing new redraws nothing', async () => {
  const { tasks } = live.store;
  const { draws } = live;
  await act(() => live.store.refetchTasks());
  // The 30 second overlap sends the same rows again.
  api.getTasksDelta = async () => ({ ...nothing, tasks: [{ ...SEED }], deletedIds: ['gone-long-ago'] });
  await act(() => live.store.refetchTasks());
  expect(live.store.tasks).toBe(tasks);
  expect(live.draws).toBe(draws);
});
