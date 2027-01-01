import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

// Render-smoke for the person page - a new top-level surface, so per CLAUDE.md
// it gets a test that catches a crash-on-render before merge.

const profile = {
  person: {
    email: 'ashley@greensglobal.com', name: 'Ashley Vizcarra', displayName: '',
    jobTitle: 'Operations Manager', department: 'Operations', location: 'Redwood City, CA',
    photoUrl: '', identityType: 'internal', status: 'active', inDirectory: true,
  },
  stats: { open: 3, completed: 5, overdue: 1 },
  tasks: {
    assigned: [
      { id: 't1', code: 'TASK-1', title: 'Rebrand the footer', completed: false,
        status: 'not_started', dueOn: '2026-09-01', assigneeId: 'ashley@greensglobal.com',
        projectId: 'p1', projectName: 'Marketing Site' },
      { id: 't2', code: 'TASK-2', title: 'Old finished thing', completed: true,
        status: 'completed', dueOn: '', assigneeId: 'ashley@greensglobal.com',
        projectId: '', projectName: '' },
    ],
    created: [
      { id: 't3', code: 'TASK-3', title: 'Handed to someone else', completed: false,
        status: 'not_started', dueOn: '', assigneeId: 'other@greensglobal.com',
        projectId: '', projectName: '' },
    ],
    assignedByYou: [
      { id: 't4', code: 'TASK-4', title: 'Thing I gave them', completed: false,
        status: 'not_started', dueOn: '', assigneeId: 'ashley@greensglobal.com',
        projectId: '', projectName: '' },
    ],
    collaboratingWithYou: [
      { id: 't5', code: 'TASK-5', title: 'Shared with me', completed: false,
        status: 'not_started', dueOn: '', assigneeId: 'other@greensglobal.com',
        projectId: '', projectName: '' },
    ],
  },
  projects: [{ id: 'p1', name: 'Marketing Site', color: '#2563eb' }],
  teams: [{ id: 'tm1', name: 'Operations', color: '#0d9488' }],
};

const getPersonProfile = vi.fn(() => Promise.resolve(profile));
// Avatar resolves photos through the people directory, so the mock has to
// answer that too or every render throws inside the avatar.
vi.mock('../api', () => ({
  api: {
    getPersonProfile: (...a) => getPersonProfile(...a),
    getPeopleDirectory: () => Promise.resolve([]),
  },
}));
vi.mock('../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => true, myGrantedModules: [], myLevel: 3, myEmail: 'me@greensglobal.com' }),
}));
vi.mock('./CreateTaskModal', () => ({ default: () => <div data-testid="create-modal" /> }));
vi.mock('./TaskDetailDrawer', () => ({ default: ({ taskId }) => <div data-testid="drawer">{taskId}</div> }));

const PersonView = (await import('./PersonView')).default;

const props = { email: 'ashley@greensglobal.com', name: 'Ashley Vizcarra', onBack: () => {} };

describe('PersonView render-smoke', () => {
  beforeEach(() => { getPersonProfile.mockClear(); });

  it('shows who the person is, not just their tasks', async () => {
    render(<PersonView {...props} />);

    // Same instant-paint caveat as below: wait on the data-dependent field,
    // not the name (which paints from the prop before the fetch resolves).
    expect(await screen.findByText(/Operations Manager/)).toBeInTheDocument();
    expect(screen.getByText('Ashley Vizcarra')).toBeInTheDocument();
    expect(screen.getByText('ashley@greensglobal.com')).toBeInTheDocument();
  });

  it('rolls up open, overdue and completed', async () => {
    render(<PersonView {...props} />);

    // 'Ashley Vizcarra' paints instantly from the name prop, before the
    // mocked fetch resolves - waiting on it doesn't prove data has loaded.
    // The stat rollup only renders once data has, so wait on that instead.
    expect(await screen.findByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Overdue')).toBeInTheDocument();
    // Two now: the stat card, and the collapsed Completed section below the
    // list. Both are meant to be there.
    expect(screen.getAllByText('Completed')).toHaveLength(2);
  });

  it('keeps Cubby tasks in a section of their own, folded under the other work (Neil, 12/14/2026)', async () => {
    const t = profile.tasks.assigned[0];
    const cubby = { ...t, id: 'tc', title: '10th - Call Past Due Tenants - B123', cubbyTaskId: 'task_1' };
    getPersonProfile.mockResolvedValueOnce({ ...profile, tasks: { ...profile.tasks, assigned: [cubby, ...profile.tasks.assigned] } });
    render(<PersonView {...props} />);
    const head = await screen.findByRole('button', { name: /From Cubby\s*1/ });
    expect(screen.getByText('Rebrand the footer')).toBeInTheDocument();
    expect(screen.queryByTitle(cubby.title)).toBeNull();
    fireEvent.click(head);
    expect(screen.getByTitle(cubby.title)).toBeInTheDocument();
  });

  it('every task row carries the whole-row hover class (Neil, 10/10)', async () => {
    const { container } = render(<PersonView {...props} />);
    expect(await screen.findByText('Open')).toBeInTheDocument();
    // The same .nx-row-hover the Accounting ledger and the ticket list use:
    // the brand tint fills the whole line so the eye can follow it across a
    // wide screen - not an inline gray that stops at the text.
    expect(container.querySelectorAll('.nx-row-hover').length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector('[onmouseenter]')).toBeNull();
  });

  it('keeps finished work out of the way, in a collapsed Completed section', async () => {
    // 24 completed tasks used to push a person's open ones off the screen
    // (Neil, Sept 7). Open work is the list; done work is one line you can open.
    render(<PersonView {...props} />);

    expect(await screen.findByText('Rebrand the footer')).toBeInTheDocument();
    expect(screen.queryByText('Old finished thing')).not.toBeInTheDocument();

    // `expanded` picks the disclosure apart from the Completed STAT card, which
    // is also a button reading "Completed".
    fireEvent.click(screen.getByRole('button', { name: /Completed/, expanded: false }));

    const done = await screen.findByText('Old finished thing');
    expect(done).toHaveStyle({ textDecoration: 'line-through' });
  });

  it('switches to what they handed out', async () => {
    render(<PersonView {...props} />);
    await screen.findByText('Rebrand the footer');

    fireEvent.click(screen.getByText('Assigned By Them'));

    expect(await screen.findByText('Handed to someone else')).toBeInTheDocument();
    expect(screen.queryByText('Rebrand the footer')).not.toBeInTheDocument();
  });

  it('separates what you gave them from what they hold', async () => {
    render(<PersonView {...props} />);
    await screen.findByText('Rebrand the footer');

    fireEvent.click(screen.getByText('Assigned By You'));

    expect(await screen.findByText('Thing I gave them')).toBeInTheDocument();
    expect(screen.queryByText('Handed to someone else')).not.toBeInTheDocument();
  });

  it('shows where the two of you overlap', async () => {
    render(<PersonView {...props} />);
    await screen.findByText('Rebrand the footer');

    fireEvent.click(screen.getByText('Collaborating With You'));

    expect(await screen.findByText('Shared with me')).toBeInTheDocument();
  });

  it('shows their projects and teams', async () => {
    render(<PersonView {...props} />);
    // The name header renders straight from the prop, so findByText('Ashley
    // Vizcarra') can resolve before the profile load finishes. The Projects /
    // Teams cards live inside AsyncSection, so wait on one of THEM (not the
    // header) before asserting - otherwise this races the async load and flakes.
    expect(await screen.findByText('Projects')).toBeInTheDocument();
    expect(screen.getByText('Teams')).toBeInTheDocument();
    // Twice over: the task row's project chip and the Projects card.
    expect(screen.getAllByText('Marketing Site').length).toBeGreaterThan(0);
    expect(screen.getByText('Operations')).toBeInTheDocument();
  });

  it('opens the drawer when a task row is clicked', async () => {
    render(<PersonView {...props} />);

    fireEvent.click(await screen.findByText('Rebrand the footer'));

    expect(await screen.findByTestId('drawer')).toHaveTextContent('t1');
  });

  it('renders somebody with no directory record without throwing', async () => {
    getPersonProfile.mockResolvedValueOnce({
      ...profile,
      person: { ...profile.person, name: 'guest@partner.com', email: 'guest@partner.com',
                jobTitle: '', department: '', identityType: 'external', inDirectory: false },
      tasks: { assigned: [], assignedByYou: [], created: [], collaboratingWithYou: [] },
      projects: [], teams: [],
    });

    render(<PersonView {...props} email="guest@partner.com" name="guest@partner.com" />);

    expect(await screen.findByText(/Not in the Nexus people directory/)).toBeInTheDocument();
    expect(screen.getByText('External')).toBeInTheDocument();
  });

  it('surfaces a load failure instead of rendering an empty shell', async () => {
    getPersonProfile.mockRejectedValueOnce(new Error('nope'));

    render(<PersonView {...props} />);

    await waitFor(() => expect(screen.queryByText('Projects')).not.toBeInTheDocument());
  });

  it('shows the deadline record when the server sends one', async () => {
    getPersonProfile.mockResolvedValueOnce({ ...profile, deadlineRecord: {
      windowDays: 90, completedWithDueDate: 10, completedLate: 4, onTimePct: 60, openOverdue: 2,
      tasksExtended: 1, totalExtensions: 3, selfExtensions: 3, awaitingConfirmation: 1,
      mostExtended: [{ id: 't9', title: 'Stale thing', extensions: 3, completed: false }],
      flags: ['Finished 40% of dated tasks late'],
    } });

    render(<PersonView {...props} />);

    expect(await screen.findByText('Deadline Record')).toBeInTheDocument();
    expect(screen.getByText('60%')).toBeInTheDocument();
    expect(screen.getByText('Finished 40% of dated tasks late')).toBeInTheDocument();
    expect(screen.getByText('extended 3 times')).toBeInTheDocument();
  });

  // Oct 27 2026: the lists used to stop at 25, so 150 completed showed as 9
  // and the tabs said 25. The whole list comes now, 25 at a time.
  it('counts what it lists and pages a long list with Show More', async () => {
    const row = (i, completed) => ({ id: `b${i}`, code: '', title: `${completed ? 'Done' : 'Open'} task ${i}`, completed,
      status: completed ? 'completed' : 'not_started', dueOn: completed ? '' : '2099-01-01',
      assigneeId: 'ashley@greensglobal.com', projectId: '', projectName: '' });
    const assigned = [...Array.from({ length: 16 }, (_, i) => row(i, false)),
      ...Array.from({ length: 60 }, (_, i) => row(100 + i, true))];
    getPersonProfile.mockResolvedValueOnce({ ...profile, stats: { open: 1, completed: 1, overdue: 1 },
      tasks: { ...profile.tasks, assigned } });
    render(<PersonView {...props} />);
    const completedStat = await screen.findByTitle('Show completed tasks');
    expect(completedStat.textContent).toContain('60');                       // from the list, not stale stats
    expect(screen.getByTitle('Show overdue tasks').textContent).toContain('0');
    expect(screen.getByRole('button', { name: /^All/ }).textContent).toContain('76');
    fireEvent.click(completedStat);
    expect(screen.getAllByText(/^Done task/)).toHaveLength(25);
    fireEvent.click(screen.getByRole('button', { name: /Show 25 More/ }));
    expect(screen.getAllByText(/^Done task/)).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: /Show 10 More/ }));
    expect(screen.getAllByText(/^Done task/)).toHaveLength(60);
    expect(screen.queryByRole('button', { name: /Show \d+ More/ })).toBeNull();
  });

  it("a Cubby team's task is listed but in none of the person's figures", async () => {
    const row = (id, over) => ({ id, code: '', title: id, completed: false, status: 'not_started', dueOn: '2020-01-01',
      assigneeId: 'ashley@greensglobal.com', projectId: '', projectName: '', cubbyTaskId: id, ...over });
    getPersonProfile.mockResolvedValueOnce({ ...profile, tasks: { ...profile.tasks, assigned: [
      row('mine', {}), row('team open', { teamsWork: true }), row('team done', { teamsWork: true, completed: true })] } });
    render(<PersonView {...props} />);
    const overdue = await screen.findByTitle('Show overdue tasks');
    expect(overdue.textContent).toContain('1');
    expect(screen.getByTitle('Show open tasks').textContent).toContain('1');
    expect(screen.getByTitle('Show completed tasks').textContent).toContain('0');
    expect(screen.getByText('team open')).toBeInTheDocument();
    fireEvent.click(overdue);                                    // the number clicked is the number listed
    expect(screen.getByText('mine')).toBeInTheDocument();
    expect(screen.queryByText('team open')).toBeNull();
  });

  // Sagar, Oct 27: the Open / Overdue / Completed filter cascades into the
  // tabs - their counts follow it and switching tabs keeps it.
  it('carries the status filter into every tab and its count', async () => {
    const t = (id, completed, dueOn) => ({ id, code: '', title: id, completed, status: completed ? 'completed' : 'not_started',
      dueOn, assigneeId: 'ashley@greensglobal.com', projectId: '', projectName: '' });
    getPersonProfile.mockResolvedValueOnce({ ...profile, tasks: {
      assigned: [t('late-a', false, '2020-01-01'), t('late-b', false, '2020-01-02'), t('ahead', false, '2099-01-01'), t('done', true, '')],
      assignedByYou: [t('late-a', false, '2020-01-01'), t('ahead', false, '2099-01-01')],
      created: [t('handed-done', true, '')],
      collaboratingWithYou: [],
    } });
    render(<PersonView {...props} />);
    fireEvent.click(await screen.findByTitle('Show overdue tasks'));
    const tab = (re) => screen.getByRole('button', { name: re });
    expect(tab(/^All/).textContent).toContain('2');
    expect(tab(/^Assigned By You/).textContent).toContain('1');
    expect(tab(/^Assigned By Them/).textContent).toContain('0');
    fireEvent.click(tab(/^Assigned By You/));
    expect(screen.getByText('Overdue only')).toBeInTheDocument();      // still filtered
    expect(screen.getByText('late-a')).toBeInTheDocument();
    expect(screen.queryByText('ahead')).toBeNull();
    fireEvent.click(tab(/^Assigned By Them/));
    expect(screen.getByText('No overdue tasks here.')).toBeInTheDocument();
  });

  // 12/31/2026: an occurrence nobody did is closed as Missed, never done work.
  it('does not count a Missed task as Completed', async () => {
    const t = (id, status) => ({ id, code: '', title: id, completed: true, status, dueOn: '', assigneeId: 'ashley@greensglobal.com', projectId: '', projectName: '' });
    getPersonProfile.mockResolvedValueOnce({ ...profile, tasks: {
      assigned: [t('did it', 'completed'), t('nobody did', 'missed'), t('nor this', 'missed')], assignedByYou: [], created: [], collaboratingWithYou: [],
    } });
    render(<PersonView {...props} />);
    const done = await screen.findByTitle('Show completed tasks');
    expect(done.textContent).toContain('1');
    const section = screen.getByRole('button', { expanded: false, name: /Missed/ });
    expect(section.textContent.replace(/\s/g, '')).toBe('Completed1Missed2');
    fireEvent.click(section);
    expect(screen.getAllByLabelText('Missed')).toHaveLength(2);
    fireEvent.click(done);
    expect(screen.getByText('did it')).toBeInTheDocument();
    expect(screen.queryByText('nobody did')).toBeNull();
  });

  it('leaves the deadline record out for a peer', async () => {
    render(<PersonView {...props} />);
    await screen.findByText('Projects');
    expect(screen.queryByText('Deadline Record')).not.toBeInTheDocument();
  });
});
