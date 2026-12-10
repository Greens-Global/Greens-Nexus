// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { readNexusMap } from '../../scripts/nexus-map/read.mjs';
import { homesOf } from '../../scripts/nexus-map/homes.mjs';
import { NOTE_MARK, DATA_MARK, TIE_FLOOR, weightOf, namesFrom, previewHost, mapChanges, writeNote } from '../../scripts/nexus-map/note.mjs';
import { weightOf as screenWeightOf } from './model';
import { MAP } from './mapFixture';

// The map note on a pull request (Neil, 12/09/2026: "a map note posted on
// each pull"): which modules it touches and what it changes on the map, in
// plain words, by rules.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const names = namesFrom(readFileSync(join(here, '..', 'components', 'Sidebar.jsx'), 'utf8'));
const copy = (x) => JSON.parse(JSON.stringify(x));
const nameOf = (k) => ({ tasks: 'Tasks', tickets: 'Tickets', hr: 'People', dashboard: 'Dashboard', ops: 'Construction' }[k] || k);

describe('the words it uses', () => {
  it('names modules as the left menu does', () => {
    expect(names.get('hr')).toBe('People');
    expect(names.get('myhr')).toBe('Workday');
    expect(names.get('shifts')).toBe('Team');
    expect(names.get('property-asset')).toBe('Asset Management');
    expect(names.get('nexus')).toBe('Across Nexus');
    expect(names.get('whats-new')).toBe("What's New");
  });
  it('weighs a tie the way the screen does', () => {
    for (const l of MAP.links) expect(weightOf(l)).toBe(screenWeightOf(l));
    expect(TIE_FLOOR).toBe(4);
  });
  it('builds the preview address Cloudflare gives a branch', () => {
    expect(previewHost('claude/sweet-lamport-22z7gn')).toBe('claude-sweet-lamport-22z7gn.greens-nexus-dev.pages.dev');
    expect(previewHost('Feat/A_Very_Long_Branch_Name_That_Goes_On')).toBe('feat-a-very-long-branch-name.greens-nexus-dev.pages.dev');
    expect(previewHost('')).toBe('');
  });
});

describe('what changes on the map', () => {
  it('is nothing when the code is the same', () => {
    expect(mapChanges(MAP, copy(MAP), nameOf)).toEqual([]);
  });
  it('says a tie that is new or gone, only when the screen would list it', () => {
    const after = copy(MAP);
    after.links.push({ a: 'dashboard', b: 'tickets', screens: 2, asks: 0, server: 0, records: 0 });
    after.links.push({ a: 'dashboard', b: 'hr', screens: 0, asks: 1, server: 0, records: 0 });   // one shared call: noise
    after.links = after.links.filter((l) => !(l.a === 'hr' && l.b === 'tasks'));
    expect(mapChanges(MAP, after, nameOf)).toEqual(['Dashboard now works with Tickets.', 'People no longer works with Tasks.']);
  });
  it('says what a module gained, lost and runs by itself', () => {
    const after = copy(MAP);
    after.modules.tickets.routes += 2;
    after.modules.tickets.records += 1;
    after.modules.tasks.routes -= 1;
    after.modules.tickets.jobs.push('Ticket Follow-Ups');
    after.modules.hr.jobs = [];
    expect(mapChanges(MAP, after, nameOf)).toEqual([
      'Tasks: 1 route fewer.',
      'Tickets: 2 routes more and 1 kind of record more.',
      'A new job runs by itself in Tickets: Ticket Follow-Ups.',
      'A job no longer runs in People: Probation.',
    ]);
  });
  it('says a new module, and an outside system a module starts or stops talking to', () => {
    const after = copy(MAP);
    after.modules.ops = { files: 3, lines: 200, routes: 4, records: 1, jobs: [] };
    after.systems.find((s) => s.key === 'teams').used = ['tasks', 'hr'];
    after.systems.push({ key: 'egnyte', name: 'Egnyte', kind: 'talks', about: '', used: ['ops'] });
    expect(mapChanges(MAP, after, nameOf)).toEqual([
      'Construction is new on the map.',
      'People now talks to Microsoft Teams.',
      'Tickets no longer talks to Microsoft Teams.',
      'Nexus now talks to Egnyte.',
    ]);
  });
});

describe('the note', () => {
  const real = readNexusMap({ repoRoot, debug: true });
  const homes = homesOf(real);
  it('says what the pull request touches and that nothing moved', () => {
    const { body, touched, changes } = writeNote({
      before: real, after: real, homes, names, branch: 'feat/tickets-follow-up',
      changed: ['frontend/src/tickets/move.js', 'backend/routers/tickets.py', 'frontend/src/components/Sidebar.jsx', 'CLAUDE.md'],
    });
    expect(body.startsWith(`${NOTE_MARK}\n### Nexus Map\n`)).toBe(true);
    expect(touched).toEqual([{ key: 'tickets', files: 2 }, { key: 'nexus', files: 1 }]);
    expect(changes).toEqual([]);
    expect(body).toContain('This pull request touches **Tickets** and **Across Nexus** (3 files).');
    expect(body).toContain('Nothing changes on the map: the same modules, connections and outside systems.');
    expect(body).toContain('(https://feat-tickets-follow-up.greens-nexus-dev.pages.dev/whats-new?tab=map&at=tickets)');
    expect(body).toMatch(/With this merged: 20 modules, [\d,]+ routes, \d+ kinds of records, \d+ jobs that run by themselves\./);
  });
  it('lists the changes, one line each', () => {
    const after = copy(real);
    after.modules.tickets.routes += 3;
    const { body } = writeNote({ before: real, after, homes, names, changed: ['backend/routers/tickets.py'] });
    expect(body).toContain('What changes on the map:\n\n- Tickets: 3 routes more.\n');
  });
  it('ends with the same, as data What\'s New reads back when it publishes the update', () => {
    const after = copy(real);
    after.modules.tickets.routes += 3;
    const { body } = writeNote({ before: real, after, homes, names, changed: ['backend/routers/tickets.py'] });
    const line = body.trim().split('\n').pop();
    expect(line.startsWith(DATA_MARK)).toBe(true);
    expect(line.endsWith(' -->')).toBe(true);
    const data = JSON.parse(line.slice(DATA_MARK.length, -4));
    expect(data).toEqual({ v: 1, touched: [{ key: 'tickets', files: 1 }], changes: ['Tickets: 3 routes more.'] });
    // A word can never close the comment early.
    const odder = copy(real);
    odder.modules.zz = { files: 1, lines: 10, routes: 0, records: 0, jobs: [] };
    const odd = writeNote({ before: real, after: odder, homes, names: new Map([['zz', 'A --> B']]), changed: ['backend/routers/tickets.py'] });
    expect(odd.changes).toContain('A --> B is new on the map.');
    const last = odd.body.trim().split('\n').pop();
    expect(last.indexOf('-->')).toBe(last.length - 3);
    expect(JSON.parse(last.slice(DATA_MARK.length, -4)).changes).toContain('A --> B is new on the map.');
  });
  it('says so when a pull request changes no screen and no server file', () => {
    const { body } = writeNote({ before: real, after: real, homes, names, changed: ['docs/Offline.md', '.github/workflows/ci.yml'], branch: 'docs/x' });
    expect(body).toContain('This pull request changes no screen and no server file.');
    expect(body).not.toContain('pages.dev');
  });
  it('places a file the pull request deleted by where it used to live', () => {
    const fewer = { ...homes, server: { ...homes.server } };
    delete fewer.server['routers/tickets.py'];
    delete fewer.families.ticket;
    const { touched } = writeNote({ before: real, after: real, homes: fewer, homesBefore: homes, names, changed: ['backend/routers/tickets.py'] });
    expect(touched.map((t) => t.key)).toContain('tickets');
  });
  it('writes plain hyphens, American words and no private names it was not asked for', () => {
    const { body } = writeNote({ before: real, after: real, homes, names, changed: ['backend/routers/tickets.py'], branch: 'x' });
    expect(body).not.toMatch(/—|colour|behaviour/);
    expect(body).not.toMatch(/\.py\b|task_tickets/);
  });
});

describe('the workflow that posts it', () => {
  const text = readFileSync(join(repoRoot, '.github', 'workflows', 'nexus-map-note.yml'), 'utf8');
  it('rewrites one comment, found by the note\'s own mark', () => {
    expect(text).toContain(`startswith("${NOTE_MARK}")`);
    expect(text).toContain('-X PATCH');
  });
  it('is a note, never a check that can fail a pull request', () => {
    expect(text).toContain('continue-on-error: true');
    expect(text).toMatch(/permissions:\n {2}contents: read\n {2}pull-requests: write\n/);
  });
  it('hands the token only to the step that posts', () => {
    const read = text.slice(text.indexOf('Read the map before and after'), text.indexOf('Post the note'));
    expect(read).not.toContain('GH_TOKEN');
    expect(read).not.toContain('github.token');
  });
});
