// Projects, portfolios, teams and statuses are re-read while Tasks stays open
// (12/16/2026). They were read once, when the module opened, and after the
// person's own changes - so a project a colleague created was missing from
// this person's list and every project picker until they left Tasks and came
// back. Every five minutes now, while the tab is showing.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const net = vi.hoisted(() => ({ projects: () => Promise.resolve([]), projectCalls: 0 }));
vi.mock('../lib/supabase', () => ({ supabase: null }));
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_, k) => (...a) => {
      if (k === 'getTaskProjects') { net.projectCalls += 1; return net.projects(); }
      if (k === 'createTaskProject') return Promise.resolve({ id: 'mine', name: a[0]?.name });
      return Promise.resolve(k === 'getTasksDelta' ? { tasks: [], serverTime: 's' } : []);
    },
  }),
}));
vi.mock('../contexts/RoleContext', async (orig) => ({
  ...(await orig()),
  useRole: () => ({ myRole: 'employee', myEmail: 'pat@greensglobal.com', isExternal: false, actingAs: null,
    can: () => false, canAccessModule: () => true, myGrantedModules: new Map([['tasks', 'editor']]) }),
}));

const { TasksProvider, useTasks } = await import('./TasksContext');

afterEach(() => { cleanup(); vi.useRealTimers(); });

let store;
function Probe() { store = useTasks(); return null; }
const FIVE_MIN = 5 * 60 * 1000;
const ids = () => store.projects.map((p) => p.id);

describe('the module stays current while it is open', () => {
  it('picks up a project a colleague created, without leaving Tasks', async () => {
    vi.useFakeTimers();
    net.projects = () => Promise.resolve([{ id: 'p1', name: 'Ops' }]);
    await act(async () => { render(<TasksProvider><Probe /></TasksProvider>); });
    expect(ids()).toEqual(['p1']);

    net.projects = () => Promise.resolve([{ id: 'p1', name: 'Ops' }, { id: 'p2', name: 'Roof Repair' }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(FIVE_MIN); });
    expect(ids()).toEqual(['p1', 'p2']);
  });

  it('keeps the same list, untouched, when nothing changed', async () => {
    vi.useFakeTimers();
    net.projects = () => Promise.resolve([{ id: 'p1', name: 'Ops' }]);
    await act(async () => { render(<TasksProvider><Probe /></TasksProvider>); });
    const held = store.projects;
    await act(async () => { await vi.advanceTimersByTimeAsync(FIVE_MIN); });
    expect(store.projects).toBe(held);
  });

  it('the projects of a deleted portfolio are on none at once (01/01/2027)', async () => {
    net.projects = () => Promise.resolve([{ id: 'p1', name: 'Ops', portfolioId: 'pf' }, { id: 'p2', name: 'Roof', portfolioId: 'pf2' }]);
    await act(async () => { render(<TasksProvider><Probe /></TasksProvider>); });
    await act(async () => { await store.deletePortfolio('pf'); });
    expect(store.projects.map((p) => p.portfolioId)).toEqual([null, 'pf2']);
  });

  it("drops an answer that was on its way when the person's own change landed", async () => {
    vi.useFakeTimers();
    net.projects = () => Promise.resolve([{ id: 'p1', name: 'Ops' }]);
    await act(async () => { render(<TasksProvider><Probe /></TasksProvider>); });

    let answer;
    net.projects = () => new Promise((r) => { answer = r; });
    await act(async () => { await vi.advanceTimersByTimeAsync(FIVE_MIN); });   // the re-read is on the wire
    await act(async () => { await store.createProject({ name: 'Mine' }); });
    expect(ids()).toContain('mine');
    await act(async () => { answer([{ id: 'p1', name: 'Ops' }]); });           // read before the create
    expect(ids()).toContain('mine');
  });

  it('keeps what is held when the re-read fails', async () => {
    vi.useFakeTimers();
    net.projects = () => Promise.resolve([{ id: 'p1', name: 'Ops' }]);
    await act(async () => { render(<TasksProvider><Probe /></TasksProvider>); });
    net.projects = () => Promise.reject(new Error('offline'));
    await act(async () => { await vi.advanceTimersByTimeAsync(FIVE_MIN); });
    expect(ids()).toEqual(['p1']);
  });
});
