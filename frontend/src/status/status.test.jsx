import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';

// Nexus Status (Neil, 12/10/2026): the rules the screens share, the Status
// tab, the line on a module, the Help panel / ticket form notice and Me Too.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
const role = { isExternal: false, can: () => false, myGrantedModules: new Set(), myEmail: 'me@example.com' };
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => role,
}));

const calls = { meToo: [], post: [], update: [], audience: [] };
const state = { snap: null, places: { sites: [], jobs: [], systems: [] } };
vi.mock('../api', () => {
  const named = {
    status: () => Promise.resolve(state.snap),
    statusMeToo: (id, on) => { calls.meToo.push({ id, on }); return Promise.resolve({ id, meToo: on ? 3 : 2, mine: on }); },
    statusPost: (d) => { calls.post.push(d); return Promise.resolve(state.snap); },
    statusAddUpdate: (id, d) => { calls.update.push({ id, ...d }); return Promise.resolve(state.snap); },
    statusPlaces: () => Promise.resolve(state.places),
    statusAudience: (d) => { calls.audience.push(d); return Promise.resolve({ count: 14 }); },
    getPeopleDirectory: () => Promise.resolve([{ email: 'dm@example.com', name: 'Dana Manager' }]),
  };
  return { api: new Proxy({}, { get: (_, k) => named[k] || (() => Promise.resolve([])) }) };
});

const model = await import('./statusModel');
const { __resetStatus, loadStatus } = await import('./statusStore');
const { StatusLine, StatusNotice, StatusSummary } = await import('./StatusNotice');
const { default: StatusTab } = await import('./StatusTab');
const { default: StatusSheet } = await import('./StatusSheet');

const INCIDENT = {
  id: 'i1', kind: 'incident', title: 'Time Clock Is Not Loading', impact: 'down', modules: ['myhr'], stage: 'identified', phase: 'open',
  updates: [{ id: 'u1', at: '2026-12-10T17:00:00Z', by: 'it@example.com', stage: 'investigating', body: 'We are looking into it.' },
    { id: 'u2', at: '2026-12-10T17:30:00Z', by: 'it@example.com', stage: 'identified', body: 'A database is slow.\nMore later.' }],
  nextUpdateAt: '2026-12-10T18:30:00Z', startsAt: '2026-12-10T17:00:00Z', endsAt: '', resolvedAt: '', rev: 3, meToo: 2, mine: false,
};
const WINDOW = {
  id: 'p1', kind: 'planned', title: 'Accounting Upgrade', impact: 'maintenance', modules: ['accounting'], stage: 'investigating', phase: 'in_progress',
  updates: [], nextUpdateAt: '', startsAt: '2026-12-10T16:00:00Z', endsAt: '2026-12-10T20:00:00Z', resolvedAt: '', rev: 1, meToo: 0, mine: false,
};
const snapOf = (over = {}) => ({
  open: [INCIDENT], planned: [WINDOW], recent: [], historyDays: 90, today: '2026-12-10', now: '2026-12-10T18:00:00Z',
  history: { myhr: { days: { '2026-12-10': 'down', '2026-12-01': 'slow' }, downMinutes: 60 }, '*': { days: { '2026-11-20': 'maintenance' }, downMinutes: 0 } },
  canPost: false, canRemove: false, ...over,
});

beforeEach(() => {
  calls.meToo = []; calls.post = []; calls.update = []; calls.audience = [];
  state.places = { sites: [], jobs: [], systems: [] };
  state.snap = snapOf();
  role.isExternal = false;
  __resetStatus();
  localStorage.clear();
});
afterEach(cleanup);

describe('statusModel', () => {
  it('lists the left menu modules and reads a view the app opens under another name', () => {
    expect(model.COMPONENTS.some((c) => c.key === 'tickets')).toBe(true);
    expect(model.COMPONENTS.some((c) => c.key === 'myhr' && c.label === 'Workday')).toBe(true);
    expect(model.componentOf('timeclock')).toBe('myhr');
    expect(model.labelOf('*')).toBe('All of Nexus');
  });

  it("works out a module's state from the live posts, worst first", () => {
    const snap = snapOf();
    expect(model.stateOf('myhr', snap)).toBe('down');
    expect(model.stateOf('accounting', snap)).toBe('maintenance');
    expect(model.stateOf('tickets', snap)).toBe('ok');
    const all = snapOf({ open: [{ ...INCIDENT, modules: ['*'], impact: 'slow' }] });
    expect(model.stateOf('tickets', all)).toBe('slow');
  });

  it('draws 90 days ending on the company today, All of Nexus folded in', () => {
    const days = model.daysFor('myhr', snapOf());
    expect(days).toHaveLength(90);
    expect(days.at(-1)).toEqual({ day: '2026-12-10', level: 'down' });
    expect(days.find((d) => d.day === '2026-12-01').level).toBe('slow');
    expect(days.find((d) => d.day === '2026-11-20').level).toBe('maintenance');
    expect(days[0].day).toBe('2026-09-12');
    expect(model.daysWords(days)).toBe('down 1 day, slow 1 day, planned work on 1 day');
  });

  it('counts only Down time against the share up', () => {
    expect(model.uptime('myhr', snapOf())).toBe('99.95%');
    expect(model.uptime('tickets', snapOf())).toBe('100%');
  });

  it('shows a window on its modules from a day before it starts', () => {
    const now = Date.parse('2026-12-10T18:00:00Z');
    const soon = { ...WINDOW, id: 'p2', phase: 'upcoming', startsAt: '2026-12-11T06:00:00Z', endsAt: '2026-12-11T08:00:00Z' };
    const later = { ...soon, id: 'p3', startsAt: '2026-12-14T06:00:00Z', endsAt: '2026-12-14T08:00:00Z' };
    const snap = snapOf({ planned: [soon, later] });
    expect(model.forView('accounting', snap, now).map((p) => p.id)).toEqual(['p2']);
    expect(model.forView('timeclock', snap, now).map((p) => p.id)).toEqual(['i1']);
  });
});

describe('the Status tab', () => {
  it('reads in sentences and shows every module with its words', async () => {
    render(<StatusTab />);
    expect(await screen.findByText('2 things in Nexus are being worked on.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Happening Now' })).toBeTruthy();
    expect(screen.getByText('Time Clock Is Not Loading')).toBeTruthy();
    expect(screen.getByText(/A database is slow/)).toBeTruthy();
    expect(screen.queryByText(/We are looking into it/)).toBeNull();   // latest update first; the rest one press away
    fireEvent.click(screen.getByRole('button', { name: 'All 2 Updates' }));
    expect(screen.getByText(/We are looking into it/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Every Module' })).toBeTruthy();
    expect(screen.getByRole('img', { name: /Workday, the last 90 days: down 1 day/ })).toBeTruthy();
    // No posting controls without the grant.
    expect(screen.queryByRole('button', { name: /New/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Post Update' })).toBeNull();
  });

  it('says so when everything is working', async () => {
    state.snap = snapOf({ open: [], planned: [] });
    render(<StatusTab />);
    expect(await screen.findByText('Everything in Nexus is working.')).toBeTruthy();
  });

  it('offers + New and Post Update to the Status grant', async () => {
    state.snap = snapOf({ canPost: true });
    render(<StatusTab />);
    expect(await screen.findByRole('button', { name: /New/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Post Update' }).length).toBeGreaterThan(0);
  });
});

describe('Me Too', () => {
  it('counts the person in and lets them take it back', async () => {
    render(<StatusNotice />);
    expect(await screen.findByText(/Known Issue: Time Clock Is Not Loading/)).toBeTruthy();
    expect(screen.getByText('2 people have this too.')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Me Too' })); });
    expect(calls.meToo).toEqual([{ id: 'i1', on: true }]);
    expect(await screen.findByText(/You are counted/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo' })); });
    expect(calls.meToo[1]).toEqual({ id: 'i1', on: false });
  });

  it('is never shown to an outside guest', async () => {
    role.isExternal = true;
    const { container } = render(<StatusNotice />);
    await act(async () => {});
    expect(container.textContent).toBe('');
  });
});

describe('the line on a module', () => {
  it('shows on a module a live post names and hides until the next update', async () => {
    const onOpen = vi.fn();
    render(<StatusLine view="timeclock" onOpen={onOpen} />);
    expect(await screen.findByText('Time Clock Is Not Loading')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(onOpen).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Hide until the next update/ }));
    expect(screen.queryByText('Time Clock Is Not Loading')).toBeNull();
    // A new update brings it back.
    cleanup();
    state.snap = snapOf({ open: [{ ...INCIDENT, updates: [...INCIDENT.updates, { id: 'u3', at: '2026-12-10T18:00:00Z', stage: 'monitoring', body: 'Fixed, watching it.' }] }] });
    await loadStatus(true);
    render(<StatusLine view="myhr" />);
    expect(await screen.findByText('Time Clock Is Not Loading')).toBeTruthy();
  });

  it('stays off a module nothing names', async () => {
    const { container } = render(<StatusLine view="tickets" />);
    await act(async () => { await loadStatus(true); });
    expect(container.textContent).toBe('');
  });

  it("What's New > Latest says what is being worked on", async () => {
    const onOpen = vi.fn();
    render(<StatusSummary onOpen={onOpen} />);
    expect(await screen.findByText(/Time Clock Is Not Loading; Accounting Upgrade/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'See Status' }));
    expect(onOpen).toHaveBeenCalled();
  });
});

describe('the post sheet', () => {
  it('posts an incident with its impact, modules and next update', async () => {
    const onClose = vi.fn();
    render(<StatusSheet mode="new" kind="incident" onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Tickets Is Slow' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Tickets' }));
    fireEvent.change(screen.getByLabelText('What People Should Know'), { target: { value: 'We are on it.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Post' })); });
    await waitFor(() => expect(calls.post).toHaveLength(1));
    expect(calls.post[0]).toMatchObject({ kind: 'incident', title: 'Tickets Is Slow', impact: 'down', modules: ['tickets'], body: 'We are on it.' });
    expect(calls.post[0].nextUpdateAt).toMatch(/Z$/);
  });

  it('needs words before an update goes out, and sends the rev it was read with', async () => {
    render(<StatusSheet mode="update" post={INCIDENT} onClose={() => {}} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Post Update' })); });
    expect(screen.getByText('Say what changed.')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Resolved' }));
    fireEvent.change(screen.getByLabelText('What Changed'), { target: { value: 'Fixed.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Post and Resolve' })); });
    await waitFor(() => expect(calls.update).toHaveLength(1));
    expect(calls.update[0]).toMatchObject({ id: 'i1', rev: 3, stage: 'resolved', body: 'Fixed.', nextUpdateAt: '' });
  });
});

// ── locations, systems and jobs (Neil, 12/10/2026) ─────────────────────────
const PLACE = {
  ...INCIDENT, id: 'x1', title: 'Internet Is Out', impact: 'down', modules: [], scope: 'place', siteIds: ['s1'], jobId: '',
  systems: ['internet', 'phones'], notify: 'bell', forMe: true, canEdit: false, canRemove: false,
};
describe('locations and jobs', () => {
  it('names the place and the systems, and keeps Nexus words to Nexus', () => {
    const snap = snapOf({ open: [INCIDENT, PLACE], planned: [], places: { s1: 'Austin North' } });
    expect(model.whereWords(PLACE, snap)).toBe('At Austin North - Internet, Phones');
    expect(model.whereWords({ ...PLACE, scope: 'job', siteIds: [], jobId: 'j1', systems: ['power'] }, { jobs: { j1: 'Smith Remodel' } }))
      .toBe('On Smith Remodel - Power');
    expect(model.headline(snap).text).toBe('1 thing in Nexus is being worked on: Time Clock Is Not Loading. 1 known issue at locations and jobs.');
    expect(model.headline(snapOf({ open: [PLACE], planned: [] })).text).toBe('Everything in Nexus is working. 1 known issue at locations and jobs.');
    expect(model.stateOf('myhr', snapOf({ open: [PLACE], planned: [] }))).toBe('ok');
  });

  it('shows a place post on every screen of the people told, and nowhere else', () => {
    const snap = snapOf({ open: [PLACE], planned: [] });
    expect(model.forView('tickets', snap).map((p) => p.id)).toEqual(['x1']);
    expect(model.forView('tickets', snapOf({ open: [{ ...PLACE, forMe: false }], planned: [] }))).toEqual([]);
  });

  it('the line says where', async () => {
    state.snap = snapOf({ open: [PLACE], planned: [], places: { s1: 'Austin North' } });
    await act(async () => { await loadStatus(true); });
    render(<StatusLine view="tasks" onOpen={() => {}} />);
    expect(await screen.findByText(/At Austin North - Internet, Phones/)).toBeTruthy();
  });

  it("a job's manager posts a known issue on the job and sees how many it tells", async () => {
    render(<StatusSheet mode="new" scope="job" jobId="j1" canNexus={false}
      places={{ sites: [], jobs: [{ id: 'j1', name: 'Smith Remodel' }] }} onClose={() => {}} />);
    expect(screen.getByText(/On Smith Remodel/)).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: 'Where' })).toBeNull();     // a job's manager posts on the job only
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Power Is Off on Site' } });
    fireEvent.click(screen.getByRole('button', { name: 'Power' }));
    expect(await screen.findByText(/It tells 14 people: the job's managers, crew and executives/)).toBeTruthy();
    expect(calls.audience.at(-1)).toMatchObject({ scope: 'job', jobId: 'j1' });
    fireEvent.click(screen.getByRole('radio', { name: 'Bell and Teams' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Post' })); });
    await waitFor(() => expect(calls.post).toHaveLength(1));
    expect(calls.post[0]).toMatchObject({ scope: 'job', jobId: 'j1', systems: ['power'], notify: 'teams', title: 'Power Is Off on Site' });
    expect(calls.post[0].modules).toBeUndefined();
  });

  it('IT picks locations; a post with none is refused before it is sent', async () => {
    render(<StatusSheet mode="new" scope="place" canNexus places={{ sites: [{ id: 's1', name: 'Austin North' }, { id: 's2', name: 'Dallas East' }], jobs: [] }} onClose={() => {}} />);
    expect(screen.getByText('Post a Known Issue')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Gate Is Stuck' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Post' })); });
    expect(await screen.findByText('Pick at least one location.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Austin North' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Post' })); });
    await waitFor(() => expect(calls.post).toHaveLength(1));
    expect(calls.post[0]).toMatchObject({ scope: 'place', siteIds: ['s1'], notify: 'bell' });
  });

  it("offers + New to a job's manager without the Status grant", async () => {
    state.places = { sites: [], jobs: [{ id: 'j1', name: 'Smith Remodel' }], systems: [] };
    await act(async () => { await loadStatus(true); });
    render(<StatusTab />);
    expect(await screen.findByRole('button', { name: /New/ })).toBeTruthy();
  });
});
