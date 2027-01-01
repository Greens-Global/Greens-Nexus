// The Tasks walkthrough opens by itself on a first visit, and its first step
// goes to Overview - so it dropped the page or task a link asked for (phone
// review, 01/01/2027). It waits for a plain visit; the Tour button still runs it.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';

const seen = vi.hoisted(() => ({ value: {} }));
const pendingOpen = vi.hoisted(() => ({ value: {} }));
vi.mock('../api', () => ({ api: { getToursSeen: async () => ({ seen: seen.value }), markTourSeen: async () => {} } }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'me@x.com', canAccessModule: () => false }) }));
vi.mock('../lib/pendingOpen', () => ({ takePendingOpen: (k) => { const v = pendingOpen.value[k]; delete pendingOpen.value[k]; return v || null; } }));
vi.mock('../tasks/TasksContext', () => ({ useTasks: () => ({ loading: false, tasks: [] }) }));
vi.mock('../components/GuidedTour', () => ({ default: () => <div>walkthrough</div> }));
vi.mock('../components/ModuleTabs', () => ({ default: () => null, useNarrow: () => false }));
vi.mock('../components/PageTrail', () => ({ default: () => null }));
vi.mock('../tasks/TasksWorkspace', () => ({ default: () => null }));
vi.mock('../tasks/HomeView', () => ({ default: () => null }));
vi.mock('../tasks/MyTasksView', () => ({ default: () => null }));
vi.mock('../tasks/ProjectsView', () => ({ default: () => null }));
vi.mock('../tasks/PortfoliosView', () => ({ default: () => null }));
vi.mock('../tasks/TemplatesView', () => ({ default: () => null }));
vi.mock('../tasks/TeamsView', () => ({ default: () => null }));
vi.mock('../tasks/ManageView', () => ({ default: () => null }));
vi.mock('../tasks/PersonView', () => ({ default: () => null }));
vi.mock('../tasks/CreateMenu', () => ({ default: () => null }));
vi.mock('../tasks/RunningTimerChip', () => ({ default: () => null }));
vi.mock('../tasks/TaskDetailDrawer', () => ({ default: () => null }));
import Tasks from './Tasks';

const open = async (sub, url = '/tasks') => {
  window.history.replaceState({}, '', url);
  await act(async () => { render(<Tasks activeSub={sub} onSubChange={() => {}} />); });
};
beforeEach(() => { seen.value = {}; pendingOpen.value = {}; });

describe('the Tasks walkthrough on a first visit', () => {
  it('opens by itself on the plain module', async () => {
    await open('home');
    expect(screen.getByText('walkthrough')).toBeTruthy();
  });
  it.each([
    ['a page by its address', 'mine', '/tasks/mine', {}],
    ['a task link', 'home', '/tasks?task=t1', {}],
    ['a project link', 'home', '/tasks?project=p1', {}],
    ['a task a bell left behind', 'home', '/tasks', { task: 't1' }],
  ])('waits when they came for %s', async (_w, sub, url, left) => {
    pendingOpen.value = left;
    await open(sub, url);
    expect(screen.queryByText('walkthrough')).toBeNull();
    // ...and the button still runs it.
    act(() => { window.dispatchEvent(new CustomEvent('nexus:tasks-tour')); });
    expect(screen.getByText('walkthrough')).toBeTruthy();
  });
  it('never opens again once seen', async () => {
    seen.value = { task: '2026-12-01' };
    await open('home');
    expect(screen.queryByText('walkthrough')).toBeNull();
  });
});
