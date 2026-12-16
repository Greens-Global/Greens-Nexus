// A first load that could not be read is not an empty module (12/16/2026).
// When the tasks or the projects call failed, the provider still said
// "loaded", so Projects read "No Projects Yet - Create your first project"
// and My Tasks "You're all caught up" for lists that simply had not arrived.
// The provider now says the load failed and the Tasks screen says so, with
// Try Again - the same words the Tickets desk has used since 11/17/2026.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';

const net = vi.hoisted(() => ({ projects: () => Promise.resolve([]) }));
vi.mock('../lib/supabase', () => ({ supabase: null }));
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_, k) => () => (k === 'getTaskProjects' ? net.projects()
      : Promise.resolve(k === 'getTasksDelta' ? { tasks: [], serverTime: 's' } : [])),
  }),
}));
vi.mock('../contexts/RoleContext', async (orig) => ({
  ...(await orig()),
  useRole: () => ({ myRole: 'employee', myEmail: 'pat@greensglobal.com', isExternal: false, actingAs: null,
    can: () => false, canAccessModule: () => true, myGrantedModules: new Map([['tasks', 'editor']]) }),
}));

const { TasksProvider, useTasks } = await import('./TasksContext');
const { TasksLoadFailed } = await import('./TasksLoading');
const { firstLoadFailed } = await import('./taskStore');

afterEach(cleanup);

let store;
function Probe() { store = useTasks(); return <p>{store.loading ? 'loading' : store.loadFailed ? 'failed' : 'ready'}</p>; }

describe('the provider', () => {
  it('says the first load failed when the projects did not arrive, and clears it once they do', async () => {
    net.projects = () => Promise.reject(new Error('offline'));
    await act(async () => { render(<TasksProvider><Probe /></TasksProvider>); });
    expect(screen.getByText('failed')).toBeTruthy();
    expect(firstLoadFailed(store)).toBe(true);

    net.projects = () => Promise.resolve([{ id: 'p1', name: 'Ops' }]);
    await act(async () => { await store.refresh(); });
    expect(screen.getByText('ready')).toBeTruthy();
    expect(store.projects.map((p) => p.id)).toEqual(['p1']);
  });
});

describe('firstLoadFailed', () => {
  const t = [{ id: 't1' }], p = [{ id: 'p1' }];
  it('is only for a failed load with nothing to show', () => {
    expect(firstLoadFailed({ loadFailed: true, tasks: [], projects: p })).toBe(true);
    expect(firstLoadFailed({ loadFailed: true, tasks: t, projects: [] })).toBe(true);
    // What was held from an earlier visit stays on screen.
    expect(firstLoadFailed({ loadFailed: true, tasks: t, projects: p })).toBe(false);
    // An empty workspace that WAS read is just empty.
    expect(firstLoadFailed({ loadFailed: false, tasks: [], projects: [] })).toBe(false);
  });
});

describe('TasksLoadFailed', () => {
  it('says the tasks could not be loaded, never "No Tasks", and tries again', async () => {
    let done;
    const onRetry = vi.fn(() => new Promise((r) => { done = r; }));
    render(<TasksLoadFailed onRetry={onRetry} />);
    expect(screen.getByRole('alert').textContent).toContain('Tasks Could Not Be Loaded');
    expect(screen.queryByText(/No Tasks|No Projects/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    // While it reads again: the loading screen, not the notice.
    expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
    await act(async () => { done(); });
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});
