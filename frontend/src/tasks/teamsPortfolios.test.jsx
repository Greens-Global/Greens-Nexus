// Teams, Portfolios and the Share panel (the Tasks review, 12/22/2026): Edit
// works on the detail page, a refusal says why, a portfolio's numbers count
// the portfolios under it everywhere, and putting a team on a project never
// changes the role it has on its others unless somebody picked one.
import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined
    : () => Promise.resolve(k === 'getTaskTablePrefs' ? { prefs: {} } : [])) }),
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, canAccessModule: () => true, myGrantedModules: new Map(), myLevel: 3, myEmail: 'me@greensglobal.com' }) }));
vi.mock('./TaskDetailDrawer', () => ({ default: () => null }));
let store;
vi.mock('./TasksContext', async (importOriginal) => ({ ...(await importOriginal()), useTasks: () => store }));

const { default: TeamsView } = await import('./TeamsView');
const { default: PortfoliosView } = await import('./PortfoliosView');
const { ProjectModal } = await import('./ProjectsView');
const { ProjectAccessButton } = await import('./components');
const { projectToForm } = await import('./lib');
const { dialog } = await import('../ui/dialog');
const { __setTablePrefsCache } = await import('./tableCols');

const ME = 'me@greensglobal.com';
const refuse = () => Promise.reject(new Error("Only a manager or the team's creator can change this team."));
const projects = ['p1', 'p2', 'p3'].map((id) => ({ id, name: `Project ${id}`, ownerId: ME, memberIds: [], memberRoles: {}, accessLevel: 'restricted' }));
const crew = { id: 'team1', name: 'Site Crew', memberIds: ['ana@greensglobal.com'], projectIds: ['p1', 'p2'], accessRole: 'viewer' };
const task = (id, projectId, completed = false) => ({ id, title: id, projectId, completed, status: completed ? 'completed' : 'not_started', assigneeIds: [], subtaskIds: [], tags: [] });

let say;
beforeEach(() => {
  __setTablePrefsCache({});
  say = vi.spyOn(dialog, 'alert').mockImplementation(() => Promise.resolve());
  store = {
    teams: [crew], projects, tasks: [task('t1', 'p1'), task('t2', 'p2', true), task('t3', 'p2')], memberRequests: [], customFields: [], myEmail: ME,
    portfolios: [{ id: 'top', name: 'West Coast', projectIds: ['p1'], ownerId: ME }, { id: 'sub', name: 'Oregon', parentId: 'top', projectIds: ['p2'], ownerId: ME }],
    nameOf: (e) => e, teamName: () => '', projectById: (id) => projects.find((p) => p.id === id), refresh() {},
    updateTeam: vi.fn(() => Promise.resolve({})), updateProject: vi.fn((id, d) => Promise.resolve({ id, ...d })),
  };
});

describe('Edit on a detail page', () => {
  it('opens the team', async () => {
    await act(async () => { render(<TeamsView />); });
    fireEvent.click(screen.getByText('Site Crew'));
    fireEvent.click(screen.getByTitle('Edit Team'));
    expect(within(screen.getByRole('dialog')).getByDisplayValue('Site Crew')).toBeTruthy();
  });

  it('opens the portfolio', async () => {
    await act(async () => { render(<PortfoliosView />); });
    fireEvent.click(screen.getAllByTitle('Open Portfolio')[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Portfolio' }));
    expect(within(screen.getByRole('dialog')).getByPlaceholderText('Portfolio Name').value).toBeTruthy();
  });
});

describe('a refused team change says why', () => {
  it('removing a member', async () => {
    store.updateTeam = vi.fn(refuse);
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    await act(async () => { render(<TeamsView />); });
    fireEvent.click(screen.getByText('Site Crew'));
    fireEvent.click(screen.getByRole('button', { name: 'Members' }));
    await act(async () => { fireEvent.click(screen.getByTitle('Remove From Team')); });
    expect(say).toHaveBeenCalledWith("Only a manager or the team's creator can change this team.");
    dialog.confirm.mockRestore();
  });

  it('the Teams part of Edit Project, by name, with the project saved', async () => {
    store.updateTeam = vi.fn(refuse);
    const onSaved = vi.fn();
    function Harness() {
      const [form, setForm] = useState(() => projectToForm(projects[2]));
      return <ProjectModal form={form} setForm={setForm} people={[]} portfolios={[]} onClose={() => {}} onSaved={onSaved} />;
    }
    await act(async () => { render(<Harness />); });
    fireEvent.click(screen.getByText('Site Crew'));
    await act(async () => { fireEvent.click(screen.getByText('Save Changes')); });
    expect(store.updateTeam).toHaveBeenCalled();
    expect(say.mock.calls[0][0]).toContain('The project was saved, but its teams did not change (Site Crew): Only a manager');
    expect(onSaved).toHaveBeenCalled();
  });
});

describe("a portfolio's numbers take in its sub-portfolios", () => {
  it('on its card and on its own page, as in the list', async () => {
    __setTablePrefsCache({ portfolios: { view: 'grid' } });
    await act(async () => { render(<PortfoliosView />); });
    expect(screen.getByText(/1 project, 1 more in sub-portfolios · 1\/3 tasks done/)).toBeTruthy();
    fireEvent.click(screen.getByTitle('West Coast'));
    expect(screen.getByText(/1 more in sub-portfolios · 3 tasks · 33% complete/)).toBeTruthy();
  });
});

describe('adding a team in the Share panel', () => {
  const LINE = 'The role applies to every project Site Crew is on.';
  const openShare = async () => {
    await act(async () => { render(<ProjectAccessButton project={projects[2]} teams={store.teams} people={[]} />); });
    fireEvent.click(screen.getByTitle('Share - manage who has access'));
    fireEvent.click(screen.getByText('Search teams…'));
    fireEvent.click(screen.getByText('Site Crew'));
  };
  const add = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });

  it('leaves the role the team has alone', async () => {
    await openShare();
    expect(screen.getByRole('button', { name: 'Viewer' })).toBeTruthy();
    expect(screen.queryByText(LINE)).toBeNull();
    await add();
    expect(store.updateTeam).toHaveBeenCalledWith('team1', { project_ids: ['p1', 'p2', 'p3'], base_project_ids: ['p1', 'p2'] });
  });

  it('changes it only when picked, and says how far that reaches', async () => {
    await openShare();
    fireEvent.click(screen.getByRole('button', { name: 'Viewer' }));
    fireEvent.click(screen.getAllByText('Editor').at(-1));
    expect(screen.getByText(LINE)).toBeTruthy();
    await add();
    expect(store.updateTeam).toHaveBeenCalledWith('team1', { project_ids: ['p1', 'p2', 'p3'], base_project_ids: ['p1', 'p2'], access_role: 'editor' });
  });
});

// The Tasks review, 01/01/2027: the panel sent the whole list it held, so the
// one opened first dropped whoever had been added since.
describe('the Share panel changes one person at a time', () => {
  const ana = 'ana@greensglobal.com';
  const open = async () => {
    const project = { ...projects[2], memberIds: [ana], memberRoles: { [ana]: 'viewer' } };
    Object.assign(store, { setProjectMember: vi.fn(() => Promise.resolve({})), removeProjectMember: vi.fn(() => Promise.resolve({})) });
    await act(async () => { render(<ProjectAccessButton project={project} teams={[]} people={[{ email: ana, name: 'Ana Ruiz' }]} />); });
    fireEvent.click(screen.getByTitle('Share - manage who has access'));
  };

  it('a new role', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Viewer' }));
    await act(async () => { fireEvent.click(screen.getAllByText('Commenter').at(-1)); });
    expect(store.setProjectMember).toHaveBeenCalledWith('p3', ana, 'commenter');
    expect(store.updateProject).not.toHaveBeenCalled();
  });

  it('taken off', async () => {
    await open();
    await act(async () => { fireEvent.click(screen.getByTitle('Remove Access')); });
    expect(store.removeProjectMember).toHaveBeenCalledWith('p3', ana);
    expect(store.updateProject).not.toHaveBeenCalled();
  });
});
