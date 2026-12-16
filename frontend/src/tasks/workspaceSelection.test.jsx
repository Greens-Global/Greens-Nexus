import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// A project list's bulk bar acts only on rows still in the list (12/16/2026).
// Ticked rows that a search or a filter then hid stayed in the batch: the bar
// went on saying "2 selected" and Delete, Status or Move To reached tasks
// nobody could see. My Tasks was fixed for this on 11/17/2026; this is the
// project / workspace list.

vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined
    : () => Promise.resolve(k === 'getTaskTablePrefs' ? { prefs: {} } : [])) }),
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: () => false }) }));
vi.mock('./TaskDetailDrawer', () => ({ default: () => null }));

const ME = 'me@greensglobal.com';
const base = { status: 'not_started', priority: 'medium', assigneeIds: [], followerIds: [], subtaskIds: [], commentIds: [], attachmentIds: [], tags: [], completed: false, customFieldValues: {}, projectId: 'p1', startOn: '', dueOn: '' };
const tasks = [
  { ...base, id: 't1', code: 'T-1', title: 'Order gate parts' },
  { ...base, id: 't2', code: 'T-2', title: 'Call the roofer' },
];
const p = { id: 'p1', name: 'Ops', ownerId: ME, accessLevel: 'restricted', memberIds: [ME], memberRoles: { [ME]: 'owner' } };
const statusMeta = { not_started: { label: 'Not Started', color: '#888' }, in_progress: { label: 'In Progress', color: '#48f' }, completed: { label: 'Completed', color: '#4a4' } };
const store = {
  tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])), projects: [p], teams: [], portfolios: [], sections: [],
  customFields: [], customStatuses: [], savedViews: [], templates: [], intakeForms: [], bookmarks: new Set(), loading: false, myEmail: ME,
  statusMeta, statusOrder: ['not_started', 'in_progress', 'completed'], statusOrderFor: () => ['not_started', 'in_progress', 'completed'],
  nameOf: (e) => e, projectName: () => 'Ops', teamName: () => '', teamById: () => null,
  projectById: (id) => (id === 'p1' ? p : null), portfolioById: () => null,
  toggleComplete: () => {}, toggleBookmark: () => Promise.resolve(), updateTask: () => Promise.resolve({}), createTask: () => Promise.resolve({}),
  setStatus: () => {}, updateProject: () => Promise.resolve(p),
};
vi.mock('./TasksContext', async (importOriginal) => ({ ...(await importOriginal()), useTasks: () => store }));

const { default: TasksWorkspace } = await import('./TasksWorkspace');
const { __setTablePrefsCache } = await import('./tableCols');

beforeEach(() => { __setTablePrefsCache({}); });

const tick = (title) => fireEvent.click(screen.getByText(title).closest('[data-task-row]').querySelector('button'));

describe('A project list: the batch is the rows on screen', () => {
  it('drops a ticked row from the batch once a search hides it', () => {
    render(<TasksWorkspace lockedProjectId="p1" />);
    tick('Order gate parts');
    tick('Call the roofer');
    expect(screen.getByText('2 selected')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search tasks…'), { target: { value: 'roofer' } });
    expect(screen.queryByText('Order gate parts')).toBeNull();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('shows no bar at all when every ticked row is hidden', () => {
    render(<TasksWorkspace lockedProjectId="p1" />);
    tick('Order gate parts');
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search tasks…'), { target: { value: 'roofer' } });
    expect(screen.queryByText(/ selected$/)).toBeNull();
  });
});
