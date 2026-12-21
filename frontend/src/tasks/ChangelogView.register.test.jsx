import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// What's New > Latest on a computer (Neil, 12/16/2026): the week in one
// sentence whose phrases narrow the list, the week's biggest changes, then
// every update as one row that starts with its kind and says where it landed,
// who built it and its pull request, and a side column - the fortnight as a
// picture, who built the week's work, where it went and what is being built.
// A phone keeps its cards (the other test files).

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
  useRole: () => ({ myEmail: 'reader@greensglobal.com', can: () => false, myGrantedModules: new Map(), isExternal: who.isExternal, myLevel: who.level || 1 }),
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
  window.localStorage.removeItem('nx-wn-latest-group');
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

// The list is on the page (a title now stands twice when it is also one of
// the week's biggest changes, so a test waits on the rows, not on a title).
const ready = () => waitFor(() => expect(document.querySelector('[data-latest-row]')).toBeTruthy());
const stories = () => [...document.querySelectorAll('[data-latest-story]')];
const built = (extra = {}) => ({ developers: [{ login: 'javery', name: 'Jordan Avery', email: 'jordan.avery@greensglobal.com', url: 'https://github.com/javery' }],
  prRef: '#77', prNumber: 77, prUrl: 'https://github.com/Greens-Global/Greens-Nexus/pull/77', ...extra });

describe("the week's biggest changes", () => {
  it('lead the page by rule: new features first, then the most files changed, three at most - never a copy to production', async () => {
    api.getTaskChangelog.mockResolvedValue([...WEEK,
      rel('big', 'Big Rework', { type: 'Improvement', releasedAt: day(2), mapModules: [{ key: 'tasks', files: 40 }] }),
      rel('copy', 'Board View reaches production (prod copy of #7)', { type: 'New Feature', releasedAt: day(0, 50), mapModules: [{ key: 'tasks', files: 90 }] })]);
    render(<Changelog />);
    await ready();
    expect(stories().map((x) => x.querySelector('[data-latest-open]').textContent)).toEqual(['Board View', 'Big Rework', 'Ticket Fix']);
  });

  it('each says its kind, who built it and its pull request, and stays in the list below', async () => {
    api.getTaskChangelog.mockResolvedValue(WEEK.map((e) => (e.id === 'n1' ? { ...e, ...built() } : e)));
    render(<Changelog />);
    await ready();
    const first = stories()[0];
    expect(first.firstElementChild.textContent).toBe('New Feature');                 // the kind leads
    expect(first.querySelector('[data-latest-who]').lastElementChild.textContent).toBe('Jordan Avery');
    expect(first.querySelector('[data-latest-pr] a').getAttribute('href')).toBe('https://github.com/Greens-Global/Greens-Nexus/pull/77');
    // The simple version: no change list, no second link.
    expect(first.textContent).not.toContain('Drag a card to move it');
    expect(first.textContent).not.toContain('Read the Full Update');
    // Every Update is every update.
    expect(rows().some((t) => t.includes('Board View'))).toBe(true);
    // It opens like any row.
    fireEvent.click(first);
    expect(await screen.findByRole('button', { name: /^Comments/ })).toBeTruthy();
  });

  it('are not drawn over a short list', async () => {
    api.getTaskChangelog.mockResolvedValue(WEEK.slice(0, 3));
    render(<Changelog />);
    await ready();
    expect(document.querySelector('[data-latest-headlines]')).toBeNull();
  });
});

describe('one update is one row', () => {
  it('starts with what kind of change it is, then says where, who built it and its pull request', async () => {
    api.getTaskChangelog.mockResolvedValue([...WEEK, rel('p1', 'Pay Fix', { releasedAt: day(3), module: 'Tickets',
      ...built({ developers: [{ login: 'javery', name: 'Jordan Avery', email: 'jordan.avery@greensglobal.com' }, { login: 'slee', name: 'Sam Lee' }] }) })]);
    render(<Changelog />);
    const row = (await screen.findByText('Pay Fix')).closest('[data-latest-row]');
    expect(row.firstElementChild.matches('[data-latest-kind]')).toBe(true);
    expect(row.firstElementChild.textContent).toBe('Bug Fix');
    expect(row.querySelector('[data-latest-where]').textContent).toBe('Tickets');
    expect(row.querySelector('[data-latest-who]').lastElementChild.textContent).toBe('Jordan Avery and Sam Lee');
    const pr = row.querySelector('[data-latest-pr] a');
    expect(pr.textContent).toBe('#77');
    expect(pr.getAttribute('href')).toBe('https://github.com/Greens-Global/Greens-Nexus/pull/77');
    expect(pr.getAttribute('target')).toBe('_blank');
  });

  it('an update written by hand names the person who wrote it', async () => {
    api.getRolesDirectory.mockResolvedValue([{ email: 'dev@greensglobal.com', name: 'Dana Kim' }]);
    render(<Changelog />);
    await ready();
    const row = [...document.querySelectorAll('[data-latest-row]')].find((r) => r.textContent.includes('Tasks Fix'));
    expect(row.querySelector('[data-latest-who]')).toBeTruthy();
    expect(row.querySelector('[data-latest-pr]')).toBeNull();
  });

  it('marks what is new since the last visit with one small mark, not a word', async () => {
    api.getTaskChangelogMe.mockResolvedValue({ sinceAt: day(1, 10), subscription: { modules: [], categories: [], digest: false } });
    render(<Changelog />);
    await ready();
    const fresh = [...document.querySelectorAll('[data-latest-row]')].filter((r) => r.querySelector('[data-latest-new]'));
    expect(fresh).toHaveLength(1);
    expect(fresh[0].textContent).toContain('Ticket Fix');
    expect(fresh[0].querySelector('[data-latest-new]').getAttribute('aria-label')).toBe('New since your last visit');
  });
});

describe('the Show switch', () => {
  it('is one control beside the module\'s buttons: All Updates, For You, or what is new since the last visit', async () => {
    api.getTaskChangelogMe.mockResolvedValue({ sinceAt: day(1, 10), subscription: { modules: [], categories: [], digest: false } });
    render(<Changelog />);
    await ready();
    const show = screen.getByRole('radiogroup', { name: 'Show' });
    expect(within(show).getAllByRole('radio').map((r) => r.textContent)).toEqual(['All Updates', 'For You', '1New']);
    expect(within(show).getByRole('radio', { name: 'All Updates' }).getAttribute('aria-checked')).toBe('true');
    // It is not part of the sentence.
    expect(sentence().contains(show)).toBe(false);

    fireEvent.click(within(show).getByRole('radio', { name: '1 New Since Your Last Visit' }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain('Ticket Fix');
    expect(document.querySelector('[data-latest-tools]').textContent).toContain('New Since Your Last Visit');

    fireEvent.click(within(show).getByRole('radio', { name: 'All Updates' }));
    expect(rows().length).toBeGreaterThan(1);
  });

  it('offers no New choice when nothing is new', async () => {
    api.getTaskChangelogMe.mockResolvedValue({ sinceAt: new Date(Date.now() + 60000).toISOString(), subscription: { modules: [], categories: [], digest: false } });
    render(<Changelog />);
    await ready();
    expect(within(screen.getByRole('radiogroup', { name: 'Show' })).getAllByRole('radio')).toHaveLength(2);
  });
});

describe('what the list is narrowed to', () => {
  it('is named beside the list\'s title, each with its own way out', async () => {
    render(<Changelog />);
    await ready();
    fireEvent.click(within(sentence()).getByRole('button', { name: '2 bug fixes' }));
    fireEvent.click(within(document.querySelector('[data-latest-places]')).getAllByRole('button').find((b) => /^Tasks/.test(b.textContent)));
    const tools = document.querySelector('[data-latest-tools]');
    expect(tools.textContent).toContain('Matching Updates');
    expect([...tools.querySelectorAll('[data-latest-pick]')].map((b) => b.textContent)).toEqual(['Bug Fixes', 'Tasks']);
    expect(rows()).toHaveLength(1);
    fireEvent.click(tools.querySelector('[data-latest-pick="kind"]'));
    expect([...tools.querySelectorAll('[data-latest-pick]')].map((b) => b.textContent)).toEqual(['Tasks']);
    expect(rows()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show Everything' }));
    expect(tools.querySelector('[data-latest-pick]')).toBeNull();
    expect(tools.textContent).toContain('Every Update');
  });
});

describe('group by', () => {
  const titles = () => [...document.querySelectorAll('[data-latest-section]')].map((x) => x.firstElementChild.textContent);
  it('cuts the list by day at first, then by kind, place or developer, and remembers the choice', async () => {
    api.getTaskChangelog.mockResolvedValue(WEEK.map((e) => (e.id === 'n1' ? { ...e, ...built() } : e)));
    const { unmount } = render(<Changelog />);
    await ready();
    const by = screen.getByRole('radiogroup', { name: 'Group by' });
    expect(within(by).getByRole('radio', { name: 'Day' }).getAttribute('aria-checked')).toBe('true');
    expect(document.querySelectorAll('[data-latest-day]').length).toBeGreaterThan(1);

    fireEvent.click(within(by).getByRole('radio', { name: 'Kind' }));
    expect(titles()).toEqual(['New Features1 update', 'Improvements1 update', 'Bug Fixes2 updates']);
    expect(document.querySelector('[data-latest-day]')).toBeNull();

    fireEvent.click(within(by).getByRole('radio', { name: 'Place' }));
    expect(titles()).toEqual(['Tasks2 updates', 'Tickets2 updates']);

    fireEvent.click(within(by).getByRole('radio', { name: 'Developer' }));
    expect(titles().some((t) => /Jordan Avery1 update$/.test(t))).toBe(true);      // the photo's initials come first

    unmount();
    render(<Changelog />);
    await ready();
    expect(within(screen.getByRole('radiogroup', { name: 'Group by' })).getByRole('radio', { name: 'Developer' }).getAttribute('aria-checked')).toBe('true');
  });
});

describe('the week in a sentence', () => {
  it('counts the week by kind, most first, and each phrase narrows the list to it', async () => {
    render(<Changelog />);
    await ready();
    expect(sentence().textContent).toBe('3 updates this week - 2 bug fixes, 1 new feature');
    // A quiet week still shows older updates under it.
    expect(rows().some((t) => t.includes('Old Thing'))).toBe(true);
    expect(document.querySelector('[data-latest-clear]')).toBeNull();

    fireEvent.click(within(sentence()).getByRole('button', { name: '2 bug fixes' }));
    expect(rows().map((t) => (t.includes('Ticket Fix') ? 'Ticket Fix' : t.includes('Tasks Fix') ? 'Tasks Fix' : t))).toEqual(['Ticket Fix', 'Tasks Fix']);
    expect(document.querySelector('[data-latest-headlines]')).toBeNull();     // a narrowed list is just the list
    expect(within(sentence()).getByRole('button', { name: '2 bug fixes' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Show Everything' }));
    expect(document.querySelector('[data-latest-headlines]').textContent).toContain('Board View');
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
    await ready();
    const today = document.querySelector('[data-latest-day]');
    expect(today.textContent).toContain('11 updates');
    expect(today.querySelectorAll('[data-latest-row]')).toHaveLength(6);
    fireEvent.click(within(today).getByRole('button', { name: 'Show 5 More From Today' }));
    expect(today.querySelectorAll('[data-latest-row]')).toHaveLength(11);
    expect(today.querySelector('[data-latest-more]')).toBeNull();
  });
});

describe('the side column', () => {
  it('draws the last 14 days, one column a day, a day on the page a button to it', async () => {
    render(<Changelog />);
    await ready();
    const chart = document.querySelector('[data-latest-chart]');
    expect(chart.textContent).toContain('Last 14 Days');
    expect(chart.textContent).toContain('3 updates');
    expect(within(chart).getAllByRole('button')).toHaveLength(3);
    expect(within(chart).getAllByRole('button').every((b) => /1 update$/.test(b.getAttribute('aria-label')))).toBe(true);
  });

  it('says where the week\'s work went, and a place narrows the list to it', async () => {
    render(<Changelog />);
    await ready();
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

  it('says who built the week\'s work as a name and a number, and a name narrows the list to theirs', async () => {
    api.getTaskChangelog.mockResolvedValue(WEEK.map((e) => (e.id === 'n1' || e.id === 'f2' ? { ...e, ...built() } : e)));
    render(<Changelog />);
    await ready();
    const who_ = document.querySelector('[data-latest-builders]');
    const jordan = within(who_).getAllByRole('button').find((b) => /Jordan Avery/.test(b.textContent));
    expect(jordan.textContent).toMatch(/Jordan Avery2$/);
    fireEvent.click(jordan);
    expect(rows()).toHaveLength(2);
    expect(rows().every((t) => /Board View|Tasks Fix/.test(t))).toBe(true);
    expect(jordan.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Show Everything' }));
    expect(rows().length).toBeGreaterThan(2);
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

  it('says how many updates are not in production yet', async () => {
    api.nexusMapPulls.mockResolvedValue({ enabled: true, pulls: [], testingTotal: 41 });
    render(<Changelog />);
    await waitFor(() => expect(document.querySelector('[data-latest-coming]')?.textContent).toContain('41 not in production yet'));
  });

  // The dev bar's "Updates Not in Production" opens /whats-new/release.
  it('opens the Map on what is not in production for someone with no Release tab', async () => {
    render(<Changelog activeSub="release" onSubChange={() => {}} />);
    await waitFor(() => expect(document.querySelector('.module-tabs-inline .module-tab-inline-btn.active').textContent).toContain('Map'));
    expect(window.location.search).toContain('show=changes');
    expect(document.querySelector('.module-tabs-inline').textContent).not.toContain('Release');
  });

  it('is not drawn when the server has no answer about what is being built', async () => {
    render(<Changelog />);
    await ready();
    expect(document.querySelector('[data-latest-rail]')).toBeTruthy();
    expect(document.querySelector('[data-latest-coming]')).toBeNull();
  });

  it('never asks what is being built for an outside guest', async () => {
    who.isExternal = true;
    render(<Changelog />);
    await ready();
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
