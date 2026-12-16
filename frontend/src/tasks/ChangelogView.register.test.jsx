import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// What's New > Latest on a computer (Neil, 12/16/2026): the week in one
// sentence whose phrases narrow the list, a lead story, the days under it
// and a side column - the fortnight as a picture, where the work went and
// what is being built. A phone keeps its cards (the other test files).

const who = vi.hoisted(() => ({ isExternal: false }));
vi.mock('../api', () => ({
  api: {
    getTaskChangelog: vi.fn(), getTaskChangelogAutoStatus: vi.fn(), getRolesDirectory: vi.fn(),
    getPeopleDirectory: vi.fn(), markTaskChangelogSeen: vi.fn(), getTaskChangelogComments: vi.fn(),
    recordTaskChangelogViews: vi.fn(), getTaskChangelogMe: vi.fn(), nexusMapPulls: vi.fn(),
  },
}));
vi.mock('../contexts/RoleContext', () => ({
  MODULES: [{ id: 'tickets', label: 'Tickets' }, { id: 'tasks', label: 'Tasks' }],
  useRole: () => ({ myEmail: 'reader@greensglobal.com', can: () => false, myGrantedModules: new Map(), isExternal: who.isExternal }),
}));

import { api } from '../api';
import Changelog from './ChangelogView';
import { onComputer } from './changelogTestWindow';

// Today, a few seconds after midnight, and whole days before it.
const day = (back, sec = 0) => { const d = new Date(); d.setHours(0, 0, sec, 0); d.setDate(d.getDate() - back); return d.toISOString(); };
const rel = (id, title, extra = {}) => ({
  id, title, description: `${title} in plain words.`, type: 'Bug Fix', module: 'Tickets', status: 'Released',
  releasedAt: day(0), authorId: 'dev@greensglobal.com', reactions: {}, myReactions: [], commentCount: 0, ...extra,
});
const WEEK = [
  rel('f1', 'Ticket Fix', { releasedAt: day(0, 30) }),
  rel('n1', 'Board View', { type: 'New Feature', module: 'Tasks', releasedAt: day(1), whatsChanged: ['Drag a card to move it', 'Group by person'] }),
  rel('f2', 'Tasks Fix', { module: 'Tasks', releasedAt: day(2) }),
  rel('o1', 'Old Thing', { type: 'Improvement', releasedAt: day(30) }),
];
const rows = () => [...document.querySelectorAll('[data-latest-row]')].map((r) => r.textContent);
const sentence = () => document.querySelector('[data-wn-sentence]');

beforeEach(() => {
  vi.clearAllMocks();
  onComputer();
  who.isExternal = false;
  window.history.replaceState(null, '', '/whats-new');
  api.getTaskChangelog.mockResolvedValue(WEEK);
  api.getTaskChangelogMe.mockResolvedValue({ sinceAt: day(60), subscription: { modules: [], categories: [], digest: false } });
  api.getTaskChangelogAutoStatus.mockResolvedValue({ enabled: true });
  api.getRolesDirectory.mockResolvedValue([]);
  api.getPeopleDirectory.mockResolvedValue([]);
  api.markTaskChangelogSeen.mockResolvedValue({});
  api.recordTaskChangelogViews.mockResolvedValue({});
  api.getTaskChangelogComments.mockResolvedValue([]);
  api.nexusMapPulls.mockResolvedValue({ enabled: false, pulls: [] });
});

describe('the lead story', () => {
  it('is the newest new feature of the week, given room, and is not repeated below', async () => {
    render(<Changelog />);
    const lead = await waitFor(() => { const l = document.querySelector('[data-latest-lead]'); expect(l).toBeTruthy(); return l; });
    expect(lead.textContent).toContain('Board View');
    expect(lead.textContent).toContain('Drag a card to move it');
    expect(lead.textContent).toContain('Read the Full Update');
    expect(rows().some((t) => t.includes('Board View'))).toBe(false);
    // Its day still counts it.
    const itsDay = [...document.querySelectorAll('[data-latest-day]')].find((d) => !d.querySelector('[data-latest-row]'));
    expect(itsDay.textContent).toContain('1 update');
    // It opens like any row.
    fireEvent.click(lead);
    expect(await screen.findByRole('button', { name: /^Comments/ })).toBeTruthy();
  });

  it('is simply the newest update in a week with no new feature', async () => {
    api.getTaskChangelog.mockResolvedValue(WEEK.filter((e) => e.id !== 'n1'));
    render(<Changelog />);
    const lead = await waitFor(() => { const l = document.querySelector('[data-latest-lead]'); expect(l).toBeTruthy(); return l; });
    expect(lead.textContent).toContain('Ticket Fix');
  });
});

describe('the week in a sentence', () => {
  it('counts the week by kind, most first, and each phrase narrows the list to it', async () => {
    render(<Changelog />);
    await screen.findByText('Ticket Fix');
    expect(sentence().textContent).toBe('3 updates this week - 2 bug fixes, 1 new feature');
    // A quiet week still shows older updates under it.
    expect(rows().some((t) => t.includes('Old Thing'))).toBe(true);
    expect(document.querySelector('[data-latest-clear]')).toBeNull();

    fireEvent.click(within(sentence()).getByRole('button', { name: '2 bug fixes' }));
    expect(rows().map((t) => (t.includes('Ticket Fix') ? 'Ticket Fix' : t.includes('Tasks Fix') ? 'Tasks Fix' : t))).toEqual(['Ticket Fix', 'Tasks Fix']);
    expect(document.querySelector('[data-latest-lead]')).toBeNull();          // a narrowed list has no lead
    expect(within(sentence()).getByRole('button', { name: '2 bug fixes' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Show Everything' }));
    expect(document.querySelector('[data-latest-lead]').textContent).toContain('Board View');
    expect(document.querySelector('[data-latest-clear]')).toBeNull();
  });

  it('says so when nothing was published this week', async () => {
    api.getTaskChangelog.mockResolvedValue([rel('o1', 'Old Thing', { releasedAt: day(30) })]);
    render(<Changelog />);
    await screen.findByText('Old Thing');
    expect(sentence().textContent).toBe('Nothing new this week.');
  });
});

describe('a long day', () => {
  it('opens on its first rows and shows the rest when asked', async () => {
    api.getTaskChangelog.mockResolvedValue(Array.from({ length: 11 }, (_, i) => rel(`d${i}`, `Fix Number ${i + 1}`, { releasedAt: day(0, 40 - i) })));
    render(<Changelog />);
    await waitFor(() => expect(document.querySelector('[data-latest-lead]')).toBeTruthy());
    const today = document.querySelector('[data-latest-day]');
    expect(today.textContent).toContain('11 updates');                          // the lead is one of them
    expect(today.querySelectorAll('[data-latest-row]')).toHaveLength(6);
    fireEvent.click(within(today).getByRole('button', { name: 'Show 4 More From Today' }));
    expect(today.querySelectorAll('[data-latest-row]')).toHaveLength(10);
    expect(today.querySelector('[data-latest-more]')).toBeNull();
  });
});

describe('the side column', () => {
  it('draws the last 14 days, one column a day, a day on the page a button to it', async () => {
    render(<Changelog />);
    await screen.findByText('Ticket Fix');
    const chart = document.querySelector('[data-latest-chart]');
    expect(chart.textContent).toContain('Last 14 Days');
    expect(chart.textContent).toContain('3 updates');
    expect(within(chart).getAllByRole('button')).toHaveLength(3);
    expect(within(chart).getAllByRole('button').every((b) => /1 update$/.test(b.getAttribute('aria-label')))).toBe(true);
  });

  it('says where the week\'s work went, and a place narrows the list to it', async () => {
    render(<Changelog />);
    await screen.findByText('Ticket Fix');
    const places = document.querySelector('[data-latest-places]');
    const tasks = within(places).getAllByRole('button').find((b) => /^Tasks/.test(b.textContent));
    expect(tasks.textContent).toMatch(/^Tasks2$/);
    fireEvent.click(tasks);
    expect(rows()).toHaveLength(2);
    expect(rows().every((t) => /Board View|Tasks Fix/.test(t))).toBe(true);
    expect(tasks.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(tasks);
    expect(document.querySelector('[data-latest-clear]')).toBeNull();
  });

  it('lists what is being built, never a release to production, and opens the Map on it', async () => {
    api.nexusMapPulls.mockResolvedValue({ enabled: true, pulls: [
      { number: 41, title: 'Tickets: a waiting ticket comes back', author: 'Jordan Avery', base: 'dev' },
      { number: 40, title: 'Release to production', author: 'Sam Lee', base: 'main' },
    ] });
    render(<Changelog />);
    const coming = await waitFor(() => { const c = document.querySelector('[data-latest-coming]'); expect(c).toBeTruthy(); return c; });
    expect(coming.textContent).toContain('1 being built');
    expect(coming.textContent).toContain('Tickets: a waiting ticket comes back');
    expect(coming.textContent).not.toContain('Release to production');
    fireEvent.click(within(coming).getByRole('button', { name: /See Them on the Map/ }));
    await waitFor(() => expect(document.querySelector('.module-tabs-inline .module-tab-inline-btn.active').textContent).toContain('Map'));
    expect(window.location.search).toContain('show=changes');
  });

  it('is not drawn when the server has no answer about what is being built', async () => {
    render(<Changelog />);
    await screen.findByText('Ticket Fix');
    expect(document.querySelector('[data-latest-rail]')).toBeTruthy();
    expect(document.querySelector('[data-latest-coming]')).toBeNull();
  });

  it('never asks what is being built for an outside guest', async () => {
    who.isExternal = true;
    render(<Changelog />);
    await screen.findByText('Ticket Fix');
    expect(api.nexusMapPulls).not.toHaveBeenCalled();
    expect(document.querySelector('[data-latest-coming]')).toBeNull();
  });
});

describe('a row says in words what a card said with chips', () => {
  it('names a breaking change and what the reader has to do, with no pill', async () => {
    api.getTaskChangelog.mockResolvedValue([...WEEK, rel('b1', 'Sign-In Change', { releasedAt: day(3), breaking: true, actionRequired: 'Sign in again', version: 'v2.0.0' })]);
    render(<Changelog />);
    const row = (await screen.findByText('Sign-In Change')).closest('[data-latest-row]');
    expect(row.textContent).toContain('Breaking Change');
    expect(row.textContent).toContain('v2.0.0');
    expect(within(row).getByRole('note').textContent).toBe('Action Required: Sign in again');
    expect(row.querySelector('[style*="border-radius: 999"]')).toBeNull();
  });

  it('leaves out a version that only repeats the release day', async () => {
    api.getTaskChangelog.mockResolvedValue([...WEEK, rel('v1', 'Dated Thing', { releasedAt: day(3), version: '12/13/2026' })]);
    render(<Changelog />);
    const row = (await screen.findByText('Dated Thing')).closest('[data-latest-row]');
    expect(row.textContent).not.toContain('12/13/2026');
  });
});
