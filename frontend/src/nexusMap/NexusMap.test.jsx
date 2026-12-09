import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { readNexusMap } from '../../scripts/nexus-map/read.mjs';
import { placeOf as realPlaceOf } from '../lib/changelogPlaces';

// What's New > Map (Neil, 12/09/2026): the render-smoke test. It draws the
// map of THIS repository, read the way the build reads it, so a module, a
// system or a count the screen cannot draw fails here and never reaches a
// person as a blank tab.
let role = { isExternal: false, can: () => true, myGrantedModules: new Set() };
vi.mock('../contexts/RoleContext', () => ({
  MODULES: [],
  useRole: () => role,
}));

// What only the server knows: open pull requests, and Under the Hood for IT.
let serverPulls;
let serverDetail;
vi.mock('../api', () => ({
  api: {
    nexusMapPulls: vi.fn(() => (serverPulls ? Promise.resolve(serverPulls) : Promise.reject(new Error('offline')))),
    nexusMapDetail: vi.fn(() => (serverDetail ? Promise.resolve(serverDetail) : Promise.reject(new Error('forbidden')))),
  },
}));

import NexusMap from './NexusMap';
import { stampWords } from './model';
import { api } from '../api';
import { PULLS, DETAIL } from './mapFixture';

const here = dirname(fileURLToPath(import.meta.url));
const REAL = readNexusMap({ repoRoot: resolve(here, '..', '..', '..'), buildId: 'abc1234def5', builtAt: '2026-12-09T18:05:00.000Z', branch: 'dev' });

const NOW = Date.now();
const ago = (days) => new Date(NOW - days * 86400000).toISOString();
const ENTRIES = [
  { id: 'e1', title: 'Whose Move Is It', module: 'Tickets', releasedAt: ago(1) },
  { id: 'e2', title: 'A Waiting Ticket Comes Back', module: 'Tickets', releasedAt: ago(2) },
  { id: 'e3', title: 'One Door for New Task', module: 'Tasks', releasedAt: ago(20) },
];
const whenOf = (e) => Date.parse(e.releasedAt) || 0;

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 404, json: () => Promise.resolve(body) });
let query;
let written;
const mount = (props = {}) => render(
  <NexusMap entries={ENTRIES} whenOf={whenOf} query={query} flash={props.flash || vi.fn()} {...props} />,
);
const node = (key) => document.querySelector(`[data-node="${key}"]`);

beforeEach(() => {
  role = { isExternal: false, can: () => true, myGrantedModules: new Set() };
  written = [];
  query = { read: () => new URLSearchParams(), write: (patch) => written.push(patch) };
  globalThis.fetch = vi.fn(() => answer(REAL));
  serverPulls = null;
  serverDetail = null;
  api.nexusMapPulls.mockClear();
  api.nexusMapDetail.mockClear();
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the map of this repository', () => {
  it('asks for this build\'s file, never a kept copy, and draws every module as a button', async () => {
    mount();
    expect(await screen.findByRole('group', { name: 'Map of Nexus' })).toBeTruthy();
    expect(globalThis.fetch).toHaveBeenCalledWith('/nexus-map.json', expect.objectContaining({ cache: 'no-cache' }));
    for (const key of Object.keys(REAL.modules).filter((k) => k !== 'nexus')) expect(node(key), key).toBeTruthy();
    for (const s of REAL.systems.filter((x) => x.kind === 'talks')) expect(node(`sys:${s.key}`), s.key).toBeTruthy();
    for (const key of ['nexus', 'server', 'database', 'storage', 'jobs']) expect(node(key), key).toBeTruthy();
    // Under the left menu's own names.
    expect(node('hr').textContent).toContain('People');
    expect(node('documents').textContent).toContain('Files');
    expect(document.querySelector('[data-nxmap-size]').textContent).toMatch(/^Nexus is \d+ modules and \d+ pages, on one server with [\d,]+ routes/);
    expect(screen.getByText(/^Drawn from build abc1234 on 12\/09\/2026 at \d{1,2}:\d{2} (AM|PM)\. It redraws itself with every release\.$/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'How to Read This Map' })).toBeTruthy();
  });

  it('opens what is picked in words, keeps it in the address and lets go on Close', async () => {
    mount();
    await screen.findByRole('group', { name: 'Map of Nexus' });
    fireEvent.click(node('tickets'));
    expect(node('tickets').getAttribute('aria-pressed')).toBe('true');
    expect(written).toContainEqual({ at: 'tickets' });
    const panel = screen.getByRole('complementary', { name: 'Tickets' });
    expect(within(panel).getByRole('heading', { name: 'Tickets' })).toBeTruthy();
    expect(within(panel).getByText(/Where people ask for help/)).toBeTruthy();
    for (const title of ['Pages', 'Works With', 'Changed Lately', 'Behind It']) expect(within(panel).getByRole('heading', { name: title })).toBeTruthy();
    expect(within(panel).getByText('2 updates in the last 30 days.')).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Open Tickets' })).toBeTruthy();
    // A row of Works With moves the map to that module.
    fireEvent.click(within(panel).getAllByRole('button').find((b) => /^Tasks/.test(b.textContent)));
    expect(node('tasks').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(written[written.length - 1]).toEqual({ at: '' });
    expect(screen.getByRole('heading', { name: 'How to Read This Map' })).toBeTruthy();
  });

  it('opens an update and hands the Timeline the module\'s own places', async () => {
    const onOpenEntry = vi.fn();
    const onSeeAll = vi.fn();
    query.read = () => new URLSearchParams('at=tickets');
    mount({ onOpenEntry, onSeeAll });
    const panel = await screen.findByRole('complementary', { name: 'Tickets' });
    fireEvent.click(within(panel).getByText('Whose Move Is It'));
    expect(onOpenEntry).toHaveBeenCalledWith('e1');
    fireEvent.click(within(panel).getByRole('button', { name: /See All .*in the Timeline/ }));
    expect(onSeeAll).toHaveBeenCalledWith(expect.arrayContaining(['tickets']));
    expect(realPlaceOf(ENTRIES[0]).sectionKey).toBe('tickets');
  });

  it('opens the module itself only for someone the left menu would let in', async () => {
    const heard = vi.fn();
    window.addEventListener('nexus:navigate', heard);
    query.read = () => new URLSearchParams('at=accounting');
    const first = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Accounting' }));
    expect(heard.mock.calls[0][0].detail).toEqual({ view: 'accounting' });
    window.removeEventListener('nexus:navigate', heard);
    first.unmount();
    role = { isExternal: false, can: () => false, myGrantedModules: new Set() };
    mount();
    await screen.findByRole('complementary', { name: 'Accounting' });
    expect(screen.queryByRole('button', { name: 'Open Accounting' })).toBeNull();
  });

  it('shows what changed lately on the map, for the span picked', async () => {
    mount();
    await screen.findByRole('group', { name: 'Map of Nexus' });
    fireEvent.click(screen.getByRole('button', { name: 'Changed Lately' }));
    expect(written).toContainEqual({ show: 'changed', span: 30 });
    // Over the map for the span picked, and in How to Read This Map for the month.
    expect(screen.getAllByText('3 updates in the last 30 days, most in Tickets and Tasks.')).toHaveLength(2);
    expect(node('tickets').textContent).toContain('2 updates in 30 days');
    expect(node('tickets').className).toContain('is-changed');
    expect(node('accounting').className).toContain('is-dim');
    fireEvent.click(screen.getByRole('button', { name: '7 Days' }));
    expect(node('tickets').textContent).toContain('2 updates this week');
    expect(screen.getByText('2 updates in the last 7 days, most in Tickets.')).toBeTruthy();
    expect(node('tasks').className).toContain('is-dim');
  });

  it('finds a module by a page inside it and says so on the node', async () => {
    mount();
    await screen.findByRole('group', { name: 'Map of Nexus' });
    fireEvent.change(screen.getByLabelText('Find on the Map'), { target: { value: 'time sheet' } });
    expect(node('myhr').className).not.toContain('is-dim');
    expect(node('myhr').textContent).toContain('Has Time Sheet');
    expect(node('accounting').className).toContain('is-dim');
    expect(screen.getByRole('status').textContent).toMatch(/match(es)? "time sheet"\.$/);
    fireEvent.change(screen.getByLabelText('Find on the Map'), { target: { value: 'zzzz' } });
    expect(screen.getByRole('status').textContent).toBe('Nothing on the map matches "zzzz".');
  });

  it('says AI is off, and what an outside system is used by', async () => {
    query.read = () => new URLSearchParams('at=sys:claude');
    const first = mount();
    const ai = await screen.findByRole('complementary', { name: 'Claude (AI)' });
    expect(within(ai).getByText(/^Off\. Nexus spends nothing on AI/)).toBeTruthy();
    expect(within(ai).queryByRole('heading', { name: 'Used By' })).toBeNull();
    expect(node('sys:claude').textContent).toContain('Off');
    first.unmount();
    query.read = () => new URLSearchParams('at=sys:cubby');
    mount();
    const cubby = await screen.findByRole('complementary', { name: 'Cubby' });
    expect(within(cubby).getByRole('heading', { name: 'Used By' })).toBeTruthy();
    expect(within(cubby).getAllByRole('button').some((b) => b.textContent === 'Operations')).toBe(true);
  });

  it('lists what runs by itself under the module it runs for', async () => {
    query.read = () => new URLSearchParams('at=jobs');
    mount();
    const panel = await screen.findByRole('complementary', { name: 'Runs by Itself' });
    expect(within(panel).getByText(`This build has ${REAL.totals.jobs} jobs.`)).toBeTruthy();
    expect(within(panel).getByText('Task Notifications')).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Show Tasks on the Map' })).toBeTruthy();
  });

  it('ignores a link to something that is no longer on the map', async () => {
    query.read = () => new URLSearchParams('at=a-module-that-left&show=changed&span=11');
    mount();
    await screen.findByRole('group', { name: 'Map of Nexus' });
    expect(screen.getByRole('heading', { name: 'How to Read This Map' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '30 Days' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('copies the link to what is on screen', async () => {
    const flash = vi.fn();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mount({ flash });
    await screen.findByRole('group', { name: 'Map of Nexus' });
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('menuitem', { name: 'Download as a Picture' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Link' }));
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Link copied.'));
    expect(writeText).toHaveBeenCalledWith(window.location.href);
  });
});

describe('on a phone', () => {
  it('picks on the map first and opens the words from the strip', async () => {
    mount({ isMobile: true });
    await screen.findByRole('group', { name: 'Map of Nexus' });
    expect(document.querySelector('[data-nxmap-size]').textContent).toMatch(/^Nexus is \d+ modules and \d+ pages, about [\d,]+ lines of code\.$/);
    expect(screen.queryByRole('complementary')).toBeNull();
    fireEvent.click(node('tasks'));
    const strip = document.querySelector('[data-nxmap-strip]');
    expect(strip.textContent).toContain('Tasks');
    fireEvent.click(within(strip).getByRole('button', { name: 'Details' }));
    expect(await screen.findByRole('heading', { name: 'Works With' })).toBeTruthy();
    expect(document.querySelector('[data-nxmap-strip]')).toBeNull();
  });

  it('keeps how to read it one tap away', async () => {
    mount({ isMobile: true });
    await screen.findByRole('group', { name: 'Map of Nexus' });
    fireEvent.click(screen.getByRole('button', { name: 'How to Read This Map' }));
    expect(await screen.findByText(/Each circle is a module from the left menu/)).toBeTruthy();
  });
});

describe('when there is no map to draw', () => {
  it('says so in words with a way to try again - never a blank tab', async () => {
    globalThis.fetch = vi.fn(() => answer(null, false));
    mount();
    expect(await screen.findByText('The Map Is Not Here Yet')).toBeTruthy();
    globalThis.fetch = vi.fn(() => answer(REAL));
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByRole('group', { name: 'Map of Nexus' })).toBeTruthy();
  });

  it('reads the site\'s own page (a build with no map) as no map', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('<!doctype')) }));
    mount();
    expect(await screen.findByText('The Map Is Not Here Yet')).toBeTruthy();
  });

  it('draws the screens of a build that had no server beside it', async () => {
    const { routes, records, jobs, ...totals } = REAL.totals;   // eslint-disable-line no-unused-vars
    globalThis.fetch = vi.fn(() => answer({ ...REAL, server: false, totals: { ...totals, routes: 0, records: 0, jobs: 0 } }));
    mount();
    await screen.findByRole('group', { name: 'Map of Nexus' });
    expect(document.querySelector('[data-nxmap-size]').textContent).not.toContain('routes');
  });
});

// Neil, 12/09/2026: "Add open pull requests to the map".
describe('being built', () => {
  const open = (detail = false) => { serverPulls = { enabled: true, pulls: PULLS, asOf: '2026-12-09T20:00:00Z', detail }; };

  it('is not offered when the server does not read GitHub, and the map is as it was', async () => {
    serverPulls = { enabled: false, pulls: [] };
    mount();
    await screen.findByRole('group', { name: 'Map of Nexus' });
    await waitFor(() => expect(api.nexusMapPulls).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Being Built' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Being Built Now' })).toBeNull();
  });

  it('is not offered when the server does not answer, and a link that asks for it shows Connections', async () => {
    query = { read: () => new URLSearchParams('show=building'), write: (patch) => written.push(patch) };
    mount();
    await screen.findByRole('group', { name: 'Map of Nexus' });
    await waitFor(() => expect(api.nexusMapPulls).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Being Built' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Connections' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('lights the modules with open pull requests and says so in a sentence', async () => {
    open();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Being Built' }));
    expect(written).toContainEqual({ show: 'building', span: '' });
    expect(screen.getAllByText(/^4 changes are being built right now, most in /).length).toBeGreaterThan(0);
    expect(node('tickets').className).toContain('is-building');
    expect(node('tickets').textContent).toContain('2 being built');
    expect(node('tasks').textContent).toContain('2 being built');
    expect(node('hr').className).toContain('is-dim');
    expect(node('hr').className).not.toContain('is-building');
    // A module this site's map does not have is Across Nexus's.
    expect(node('nexus').textContent).toContain('2 being built');
  });

  it('lists them when nothing is picked, each a link to GitHub in a new tab', async () => {
    open();
    mount();
    const overview = await screen.findByRole('complementary', { name: 'How to Read This Map' });
    await within(overview).findByRole('heading', { name: 'Being Built Now' });
    const link = within(overview).getByRole('link', { name: /Tickets: a waiting ticket comes back/ });
    expect(link.getAttribute('href')).toBe('https://github.com/x/y/pull/41');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.textContent).toMatch(/#41 - Pranshu Pandey - opened \d{2}\/\d{2}\/\d{4} - Tickets, Tasks, Across Nexus$/);
    expect(within(overview).getByText(/Being Built shows, in orange/)).toBeTruthy();
  });

  it('shows a module its own open pull requests', async () => {
    open();
    query = { read: () => new URLSearchParams('at=tasks'), write: (patch) => written.push(patch) };
    mount();
    const panel = await screen.findByRole('complementary', { name: 'Tasks' });
    await within(panel).findByRole('heading', { name: 'Being Built Now' });
    expect(within(panel).getByText('2 pull requests that touch Tasks are open on GitHub.')).toBeTruthy();
    expect(within(panel).getAllByRole('link').map((a) => a.getAttribute('data-pull'))).toEqual(['41', '42']);
    expect(within(panel).getByText(/#42 - Sagar Shoundik - opened .* - Draft$/)).toBeTruthy();
  });
});

// Neil, 12/09/2026: "Server side detail for IT".
describe('under the hood', () => {
  it('is not asked for and not drawn unless the server says this person may see it', async () => {
    serverPulls = { enabled: true, pulls: [], detail: false };
    serverDetail = DETAIL;
    query = { read: () => new URLSearchParams('at=tickets'), write: () => {} };
    mount();
    await screen.findByRole('complementary', { name: 'Tickets' });
    await waitFor(() => expect(api.nexusMapPulls).toHaveBeenCalled());
    expect(api.nexusMapDetail).not.toHaveBeenCalled();
    expect(document.querySelector('[data-nxmap-hood]')).toBeNull();
  });

  it('shows IT a module\'s server files, routes, tables, jobs and why it is tied, folded until asked', async () => {
    serverPulls = { enabled: false, pulls: [], detail: true };
    serverDetail = DETAIL;
    query = { read: () => new URLSearchParams('at=tickets'), write: () => {} };
    mount();
    const panel = await screen.findByRole('complementary', { name: 'Tickets' });
    await within(panel).findByRole('heading', { name: 'Under the Hood' });
    expect(api.nexusMapDetail).toHaveBeenCalledTimes(1);
    expect(within(panel).getByText(/^2 server files with 2 routes, 2 tables and 1 job\. Only the IT team sees this\. Read from server build fedcba9 on 12\/09\/2026\.$/)).toBeTruthy();
    // Folded: no name from the code is on screen until its group is opened.
    expect(within(panel).queryByText('task_tickets')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: /^Tables/ }));
    expect(within(panel).getByText('task_tickets')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: /^Server Files/ }));
    fireEvent.click(within(panel).getByRole('button', { name: /routers\/tickets\.py/ }));
    expect(within(panel).getByText('/task-tickets/{ticket_id}/seen')).toBeTruthy();
    expect(within(panel).getByText('ticket_sla.py')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: /^Why It Is Tied/ }));
    fireEvent.click(within(panel).getByRole('button', { name: /^Tasks.*3 examples/ }));
    expect(within(panel).getByText('Both use task_events')).toBeTruthy();
  });

  it('shows the files that reach an outside system', async () => {
    serverPulls = { enabled: false, pulls: [], detail: true };
    serverDetail = DETAIL;
    query = { read: () => new URLSearchParams('at=sys:teams'), write: () => {} };
    mount();
    const panel = await screen.findByRole('complementary', { name: 'Microsoft Teams' });
    await within(panel).findByRole('heading', { name: 'Under the Hood' });
    expect(within(panel).getByText('backend/teams_post.py')).toBeTruthy();
  });

  it('draws nothing when the server shipped without its copy', async () => {
    serverPulls = { enabled: false, pulls: [], detail: true };
    serverDetail = { available: false };
    query = { read: () => new URLSearchParams('at=tickets'), write: () => {} };
    mount();
    await screen.findByRole('complementary', { name: 'Tickets' });
    await waitFor(() => expect(api.nexusMapDetail).toHaveBeenCalled());
    expect(document.querySelector('[data-nxmap-hood]')).toBeNull();
  });
});

describe('the words under the map', () => {
  it('says where a laptop\'s map and a preview\'s map come from', () => {
    expect(stampWords({ buildId: 'dev' })).toBe('Drawn from the code on this computer. It redraws itself every time Nexus is built.');
    expect(stampWords({ buildId: 'abc1234def', builtAt: '2026-12-09T18:05:00.000Z', branch: 'claude/some-work' }))
      .toMatch(/^Drawn from build abc1234 on 12\/09\/2026 at .* It redraws itself with every release\. This is a preview of claude\/some-work\.$/);
  });
});

// The 11/17/2026 design rule (Neil): hierarchy from type and hairlines, a
// state as words. Reads every file of the map so a banned look cannot come in.
describe('the map carries nothing the 11/17 rule bans', () => {
  const sources = readdirSync(here).filter((f) => /\.(jsx|js|css)$/.test(f) && !/\.test\./.test(f));
  const read = (f) => readFileSync(join(here, f), 'utf8');
  const offenders = (re) => sources.filter((f) => re.test(read(f)));

  it('finds the files it is meant to read', () => {
    expect(sources).toEqual(expect.arrayContaining(['NexusMap.jsx', 'MapCanvas.jsx', 'MapPanel.jsx', 'UnderTheHood.jsx', 'nexusMap.css', 'about.js']));
  });
  it('has no uppercase eyebrow', () => {
    expect(offenders(/textTransform:\s*['"]uppercase['"]|text-transform:\s*uppercase/)).toEqual([]);
  });
  it('has no colored bar down the side or across the top of anything', () => {
    expect(offenders(/border(Left|Top):\s*`[2-9]px solid|border-(left|top):\s*[2-9]px solid/)).toEqual([]);
  });
  it('writes no em dash', () => {
    expect(offenders(/—/)).toEqual([]);
  });
  it('never asks an AI anything', () => {
    expect(offenders(/anthropic|api\.openai|\/ai\//i)).toEqual([]);
  });
});
