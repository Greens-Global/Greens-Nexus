import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// What an empty list says (12/16/2026). "No ... Yet - create your first one"
// is for a list with nothing in it; a search, a filter or the Archived view
// that simply matches nothing said the same, and My Tasks in its default
// grouping said nothing at all.

vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined
    : () => Promise.resolve(k === 'getTaskTablePrefs' ? { prefs: {} } : [])) }),
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, canAccessModule: () => false, myGrantedModules: new Map(), myLevel: 1, myEmail: 'me@greensglobal.com' }) }));
vi.mock('./TaskDetailDrawer', () => ({ default: () => null }));

const ME = 'me@greensglobal.com';
const base = { status: 'not_started', priority: 'medium', assigneeIds: [], followerIds: [], subtaskIds: [], commentIds: [], attachmentIds: [], tags: [], completed: false, customFieldValues: {}, projectId: 'p1', startOn: '', dueOn: '' };
const tasks = [{ ...base, id: 't1', code: 'T-1', title: 'Order gate parts' }];
const p = { id: 'p1', name: 'Ops', ownerId: ME, accessLevel: 'restricted', memberIds: [ME], memberRoles: { [ME]: 'owner' }, archived: false, portfolioId: '' };
const statusMeta = { not_started: { label: 'Not Started', color: '#888' }, in_progress: { label: 'In Progress', color: '#48f' }, completed: { label: 'Completed', color: '#4a4' } };
const makeStore = (over = {}) => ({
  tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])), projects: [p], teams: [], portfolios: [], sections: [],
  customFields: [], customStatuses: [], savedViews: [], templates: [], intakeForms: [], bookmarks: new Set(), loading: false, myEmail: ME,
  statusMeta, statusOrder: ['not_started', 'in_progress', 'completed'], statusOrderFor: () => ['not_started', 'in_progress', 'completed'],
  nameOf: (e) => e, projectName: () => 'Ops', teamName: () => '', teamById: () => null,
  projectById: (id) => (id === 'p1' ? p : null), portfolioById: () => null,
  toggleComplete: () => {}, toggleBookmark: () => Promise.resolve(), updateTask: () => Promise.resolve({}), createTask: () => Promise.resolve({}),
  setStatus: () => {}, updateProject: () => Promise.resolve(p),
  ...over,
});
let store;
vi.mock('./TasksContext', async (importOriginal) => ({ ...(await importOriginal()), useTasks: () => store }));

const { default: TasksWorkspace } = await import('./TasksWorkspace');
const { default: MyTasksView } = await import('./MyTasksView');
const { default: ProjectsView } = await import('./ProjectsView');
const { default: PortfoliosView } = await import('./PortfoliosView');
const { __setTablePrefsCache } = await import('./tableCols');

beforeEach(() => { __setTablePrefsCache({}); store = makeStore(); });

describe('My Tasks', () => {
  it('says there are no tasks in its default Due Date grouping too', () => {
    store = makeStore({ tasks: [], taskById: {} });
    render(<MyTasksView />);
    expect(screen.getByText('No Tasks')).toBeInTheDocument();
    expect(screen.getByText("You're all caught up.")).toBeInTheDocument();
  });
});

describe('a project list', () => {
  it('says nothing matches when a search hides every task', () => {
    render(<TasksWorkspace lockedProjectId="p1" />);
    fireEvent.change(screen.getByPlaceholderText('Search tasks…'), { target: { value: 'zzz' } });
    expect(screen.getByText('No Matching Tasks')).toBeInTheDocument();
    expect(screen.getByText('Nothing matches your search or filters.')).toBeInTheDocument();
    expect(screen.queryByText('No Tasks Yet')).toBeNull();
  });

  it('names the + New button when the project really is empty', () => {
    store = makeStore({ tasks: [], taskById: {} });
    render(<TasksWorkspace lockedProjectId="p1" />);
    expect(screen.getByText('No Tasks Yet')).toBeInTheDocument();
    expect(screen.getByText('Create your first task with the “+ New” button.')).toBeInTheDocument();
  });
});

describe('Projects', () => {
  it('does not say "No Projects Yet" under Archived Projects', () => {
    render(<ProjectsView />);
    fireEvent.change(screen.getByTitle('Archive filter'), { target: { value: 'archived' } });
    expect(screen.getByText('No Archived Projects')).toBeInTheDocument();
    expect(screen.queryByText('No Projects Yet')).toBeNull();
    expect(screen.queryByText(/Create your first project/)).toBeNull();
  });
});

describe('Portfolios', () => {
  const pf = { id: 'f1', name: 'Storage', projectIds: [], archived: false };
  it('says nothing matches a search, not "No Portfolios Yet"', () => {
    store = makeStore({ portfolios: [pf] });
    render(<PortfoliosView />);
    fireEvent.change(screen.getByPlaceholderText('Search portfolios…'), { target: { value: 'zzz' } });
    expect(screen.getByText('No Matching Portfolios')).toBeInTheDocument();
    expect(screen.queryByText('No Portfolios Yet')).toBeNull();
  });

  it('keeps the unassigned projects that DID match the search on screen', () => {
    store = makeStore({ portfolios: [pf] });
    __setTablePrefsCache({ portfolios: { showUnassigned: true } });
    render(<PortfoliosView />);
    fireEvent.change(screen.getByPlaceholderText('Search portfolios…'), { target: { value: 'ops' } });
    expect(screen.getByText('No Portfolio')).toBeInTheDocument();
    expect(screen.getByText('1 project')).toBeInTheDocument();
  });
});
