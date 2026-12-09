import { describe, it, expect } from 'vitest';
import { orderNav, railSections, KICKERS } from '../components/navOrder';
import { SHELL } from './about';
import { MAP, NAV, SITE, ENTRIES, NOW, PULLS, DETAIL, placeOf, whenOf } from './mapFixture';
import {
  buildModel, tiesOf, systemsOf, backbone, linesFor, recentOf, recentWords, recentSentence, find, sizeSentence,
  howWords, moduleOfPlace, metaLine, behindSentence, latestOf, weightOf,
  builtOf, builtWords, builtSentence, pullLine, hoodOf, hoodSentence, hoodStamp,
} from './model';

// The Nexus Map's model (What's New > Map): the map file, the left menu and
// What's New's updates joined into what the screen draws.
const rail = railSections(orderNav(NAV), KICKERS);
const model = buildModel({ map: MAP, nav: NAV, rail, firstGroup: KICKERS[0], site: SITE, placeOf, entries: ENTRIES, whenOf });

describe('what is on the map', () => {
  it('draws every module of the file, under the left menu\'s own headings and names', () => {
    const modules = [...model.nodes.values()].filter((n) => n.kind === 'module').map((n) => n.key);
    expect(modules.sort()).toEqual(['dashboard', 'hr', 'tasks', 'tickets', 'whats-new']);
    expect(model.nodes.get('hr').label).toBe('People');
    expect(model.nodes.get('whats-new').label).toBe("What's New");
    expect(model.groups.map((g) => g.label)).toEqual(['My Desk', 'Work', 'Company', 'System']);
    expect(model.groups.find((g) => g.label === 'Work').keys).toEqual(['tasks', 'tickets']);
    // A module the menu does not list still has a place.
    expect(model.groups.find((g) => g.label === 'System').keys).toContain('whats-new');
    // Every module is in exactly one group.
    const placed = model.groups.flatMap((g) => g.keys);
    expect(placed.sort()).toEqual(modules.sort());
  });

  it('lists a module\'s pages: its tabs, its places and what folds into it', () => {
    expect(model.nodes.get('dashboard').pages).toEqual(['Approvals', 'Notes', 'Passwords']);
    expect(model.nodes.get('tasks').pages).toEqual(['Home', 'Projects']);
    expect(model.totals.pages).toBe(3 + 2 + 1 + 1 + 1);
    expect(model.totals.modules).toBe(5);
  });

  it('stands the modules on the shared parts and names what each runs on', () => {
    expect(model.foundation).toEqual([SHELL, 'server', 'database', 'storage', 'jobs']);
    expect(model.nodes.get('server').count).toBe(420);
    expect(model.nodes.get('server').runsOn.name).toBe('Microsoft Azure');
    expect(model.nodes.get('database').runsOn.name).toBe('Supabase');
    expect(metaLine(model.nodes.get('server'))).toBe('420 routes');
    expect(metaLine(model.nodes.get('jobs'))).toBe('3 jobs');
    expect(model.jobsBy.map((g) => g.label)).toEqual(['Dashboard', 'Tasks', 'People']);
  });

  it('draws only the systems Nexus talks to; the ones it runs on are not nodes', () => {
    expect(model.systems).toEqual(['sys:teams', 'sys:intacct', 'sys:claude']);
    expect(model.nodes.has('sys:azure')).toBe(false);
    expect(metaLine(model.nodes.get('sys:teams'))).toBe('2 modules');
    expect(metaLine(model.nodes.get('sys:claude'))).toBe('Off');
    expect(systemsOf(model, 'tasks').map((s) => s.key)).toEqual(['sys:teams']);
    // AI is off: it is on the map and tied to nothing.
    expect(linesFor(model, 'sys:claude')).toEqual([]);
    expect(model.links.some((l) => l.a === 'sys:claude' || l.b === 'sys:claude')).toBe(false);
  });
});

describe('ties', () => {
  it('weighs shared screens above a request for data', () => {
    expect(weightOf({ screens: 1, asks: 0, server: 0, records: 0 })).toBeGreaterThan(weightOf({ screens: 0, asks: 2, server: 0, records: 0 }));
  });

  it('says what two modules share most, not the same three words every time', () => {
    expect(howWords({ screens: 6, asks: 4, server: 2, records: 1 })).toBe('Shares screens');
    expect(howWords({ screens: 0, asks: 9, server: 0, records: 0 })).toBe('Shares data');
    expect(howWords({ screens: 0, asks: 3, server: 1, records: 1 })).toBe('Shares data and records');
    expect(howWords({ screens: 1, asks: 3, server: 1, records: 1 })).toBe('Shares screens, data and records');
    expect(howWords({ screens: 0, asks: 0, server: 0, records: 0 })).toBe('');
  });

  it('lists a module\'s ties strongest first and drops the noise', () => {
    expect(tiesOf(model, 'tasks').map((t) => t.key)).toEqual(['tickets', 'dashboard', 'hr']);
    // People's one request to Tickets is under the floor.
    expect(tiesOf(model, 'hr').map((t) => t.key)).toEqual(['tasks']);
    expect(tiesOf(model, 'tasks', 1)).toHaveLength(1);
  });

  it('draws one line per pair when nothing is picked, and every tie of the picked one', () => {
    const rest = backbone(model);
    const ids = rest.map((l) => [l.a, l.b].sort().join('|'));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('tasks|tickets');
    const picked = linesFor(model, 'tasks');
    expect(picked.filter((l) => l.kind === 'module').map((l) => l.b)).toEqual(['tickets', 'dashboard', 'hr']);
    expect(picked.filter((l) => l.kind === 'system').map((l) => l.b)).toEqual(['sys:teams']);
    expect(linesFor(model, 'sys:teams').map((l) => l.a)).toEqual(['tasks', 'tickets']);
    expect(linesFor(model, 'server')).toEqual([]);
    expect(linesFor(model, 'gone')).toEqual([]);
  });
});

describe('changed lately', () => {
  it('files each update under its module through the place list', () => {
    expect(moduleOfPlace(MAP, 'credvault')).toBe('dashboard');
    expect(moduleOfPlace(MAP, 'pfs')).toBe(SHELL);          // its module is not on this small map
    expect(moduleOfPlace(MAP, 'nowhere')).toBe(SHELL);
    expect(moduleOfPlace(MAP, '')).toBe(SHELL);
    expect(recentOf(model, 'dashboard', 0, NOW).map((u) => u.title)).toEqual(['Passkey Unlock']);
    expect(recentOf(model, SHELL, 0, NOW).map((u) => u.title)).toEqual(['Faster Lists']);
    // An update with no date is not counted anywhere.
    expect(recentOf(model, 'hr', 0, NOW).map((u) => u.title)).toEqual(['Probation']);
  });

  it('counts inside the span and words it plainly', () => {
    expect(recentOf(model, 'tasks', 7, NOW)).toHaveLength(1);
    expect(recentOf(model, 'tasks', 30, NOW)).toHaveLength(2);
    expect(recentOf(model, 'hr', 30, NOW)).toHaveLength(0);
    expect(recentWords(1, 7)).toBe('1 update this week');
    expect(recentWords(4, 30)).toBe('4 updates in 30 days');
    expect(recentWords(0, 30)).toBe('');
    expect(recentSentence(model, 7, NOW)).toBe('4 updates in the last 7 days, most in Across Nexus, Dashboard and Tasks.');
    expect(recentSentence({ ...model, updates: new Map() }, 7, NOW)).toBe('Nothing was published in the last 7 days.');
  });

  it('names the newest updates over the whole map with where they are', () => {
    const latest = latestOf(model, 2);
    expect(latest.map((u) => [u.title, u.where])).toEqual([['Whose Move Is It', 'Tickets'], ['Faster Lists', 'Across Nexus']]);
  });

  it('hands the Timeline the places that make up a module', () => {
    expect(model.nodes.get('dashboard').places).toEqual(['dashboard', 'credvault']);
    expect(model.nodes.get(SHELL).places).toEqual(['nexus']);
  });
});

describe('find', () => {
  it('finds by name, by another name, by a page and by a job', () => {
    expect([...find(model, 'tick').keys()]).toEqual(['tickets']);
    expect([...find(model, 'to do').keys()]).toEqual(['tasks']);
    expect(find(model, 'passwords').get('dashboard')).toBe('Passwords');
    expect(find(model, 'probation').get('hr')).toBe('Probation');
    expect([...find(model, 'intacct').keys()]).toEqual(['sys:intacct']);
    expect(find(model, '   ').size).toBe(0);
    expect(find(model, 'zzz').size).toBe(0);
  });
});

describe('the words on the map', () => {
  it('says how big Nexus is in a sentence, shorter on a phone', () => {
    expect(sizeSentence(model)).toBe('Nexus is 5 modules and 8 pages, on one server with 420 routes that keeps 90 kinds of records, runs 3 jobs by itself and talks to 5 outside systems. That is about 100,000 lines of code, checked by 40 test files.');
    expect(sizeSentence(model, { short: true })).toBe('Nexus is 5 modules and 8 pages, about 100,000 lines of code.');
  });

  it('says what is behind a module', () => {
    expect(behindSentence(model, model.nodes.get('tasks'))).toBe('Tasks is 80 files and about 30,000 lines of code, 30% of Nexus. It asks the server through 140 routes and keeps 30 kinds of records.');
  });

  it('writes no em dash and no uppercase label', () => {
    const words = [sizeSentence(model), recentSentence(model, 30, NOW), behindSentence(model, model.nodes.get('hr')),
      ...[...model.nodes.values()].flatMap((n) => [n.label, n.about, metaLine(n)])].join(' ');
    expect(words).not.toMatch(/—/);
  });
});

// Being Built (Neil, 12/09/2026: "Add open pull requests to the map").
describe('what is being built', () => {
  const base = { map: MAP, nav: NAV, rail, firstGroup: KICKERS[0], site: SITE, placeOf, entries: ENTRIES, whenOf };
  const built = buildModel({ ...base, pulls: PULLS });

  it('puts each open pull request under every module it touches', () => {
    expect(builtOf(built, 'tickets').map((p) => p.number)).toEqual([41, 43]);
    expect(builtOf(built, 'tasks').map((p) => p.number)).toEqual([41, 42]);
    expect(builtOf(built, 'hr')).toEqual([]);
    expect(built.open.map((p) => p.number)).toEqual([41, 42, 43, 44]);
  });
  it('gives a module this map does not have to Across Nexus, once', () => {
    expect(builtOf(built, SHELL).map((p) => p.number)).toEqual([41, 43]);
    expect(built.open.find((p) => p.number === 43).where).toEqual(['Tickets', 'Across Nexus']);
  });
  it('lists a pull request the server could not place, under no module', () => {
    const lost = built.open.find((p) => p.number === 44);
    expect(lost.placed).toBe(false);
    expect([...built.building.values()].flat().some((p) => p.number === 44)).toBe(false);
  });
  it('says it in words', () => {
    expect(builtWords(2)).toBe('2 being built');
    expect(builtWords(0)).toBe('');
    expect(builtSentence(built)).toBe('4 changes are being built right now, most in Across Nexus, Tasks and Tickets. Each is a pull request open on GitHub.');
    expect(builtSentence(buildModel({ ...base, pulls: [PULLS[1]] }))).toBe('1 change is being built right now, most in Tasks. Each is a pull request open on GitHub.');
    expect(builtSentence(buildModel({ ...base, pulls: [PULLS[3]] }))).toBe('1 change is being built right now. This server cannot say yet which modules they touch.');
    expect(builtSentence(model)).toBe('Nothing is being built right now: no pull request is open.');
  });
  it('writes who and when under a title, in US dates', () => {
    const [a, b, c, d] = built.open;
    expect(pullLine(a)).toMatch(/^#41 - Pranshu Pandey - opened \d{2}\/\d{2}\/\d{4}$/);
    expect(pullLine(b)).toMatch(/^#42 - Sagar Shoundik - opened \d{2}\/\d{2}\/\d{4} - Draft$/);
    expect(pullLine(c)).toMatch(/ - a release to production$/);
    expect(pullLine(d)).toBe('#44');
    expect(pullLine(a, { where: true })).toMatch(/ - Tickets, Tasks, Across Nexus$/);
  });
  it('is empty with no server answer', () => {
    expect(model.open).toEqual([]);
    expect(model.building.size).toBe(0);
  });
});

// Under the Hood (Neil, 12/09/2026: "Server side detail for IT").
describe('under the hood', () => {
  it('reads a module\'s server files, tables, jobs and why it is tied', () => {
    const hood = hoodOf(DETAIL, model.nodes.get('tickets'));
    expect(hood.kind).toBe('module');
    expect(hood.routes).toBe(2);
    expect(hoodSentence(hood)).toBe('2 server files with 2 routes, 2 tables and 1 job.');
    expect(hood.ties).toEqual([{ key: 'tasks', lines: ['tickets/TicketDrawer.jsx brings in tasks/components.jsx', 'ticket_events.py imports task_events.py', 'Both use task_events'] }]);
  });
  it('reads the shell and an outside system, and nothing for the other parts', () => {
    expect(hoodOf(DETAIL, model.nodes.get(SHELL)).records).toEqual(['nexus_roles']);
    expect(hoodOf(DETAIL, model.nodes.get('sys:teams'))).toEqual({ kind: 'system', files: ['backend/teams_post.py', 'frontend/src/lib/teamsLinks.js'] });
    expect(hoodOf(DETAIL, model.nodes.get('sys:intacct'))).toBe(null);
    expect(hoodOf(DETAIL, model.nodes.get('server'))).toBe(null);
    expect(hoodOf(DETAIL, model.nodes.get('hr'))).toBe(null);     // a module the server's copy does not have
    expect(hoodOf(null, model.nodes.get('tickets'))).toBe(null);
  });
  it('says where it was read from', () => {
    expect(hoodStamp(DETAIL)).toBe('Read from server build fedcba9 on 12/09/2026.');
    expect(hoodStamp({ buildId: 'dev' })).toBe('Read from the code on this computer.');
  });
});
