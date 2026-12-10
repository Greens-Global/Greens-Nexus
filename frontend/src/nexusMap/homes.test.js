// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { readNexusMap } from '../../scripts/nexus-map/read.mjs';
import { homesOf, homeOf, touchedBy, familyOf } from '../../scripts/nexus-map/homes.mjs';
import { buildDetail, DETAIL_VERSION } from '../../scripts/nexus-map/detail.mjs';

// Which module a changed file belongs to (the Nexus Map, Neil 12/09/2026).
// ONE rule in two languages: homes.mjs for the note CI writes on a pull
// request, backend/nexus_map.py for the open pull requests the map shows.
// Both run backend/nexus_map_home_cases.json (test_nexus_map.py is the other
// side) - change the rule, add the case, change both.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const cases = JSON.parse(readFileSync(join(repoRoot, 'backend', 'nexus_map_home_cases.json'), 'utf8'));
const debugMap = readNexusMap({ repoRoot, debug: true, buildId: 'abc1234', builtAt: '2026-12-09T18:05:00.000Z' });
const homes = homesOf(debugMap);

describe('the shared cases', () => {
  it.each(cases.cases)('%s -> %s', (path, want) => {
    expect(homeOf(path, cases.homes)).toBe(want);
  });
  it('knows nothing with no table', () => {
    expect(homeOf('backend/routers/tickets.py', null)).toBe(null);
  });
  it('reads a server file\'s family from its first word or its folder', () => {
    expect(familyOf('ticket_sla.py')).toBe('ticket');
    expect(familyOf('routers/tickets.py')).toBe('ticket');
    expect(familyOf('workflows/packs/tickets.py')).toBe('workflow');
    expect(familyOf('test_kb_graph.py')).toBe('kb');
  });
});

describe('the small table against this repository', () => {
  it('gives every screen file and every server file the module the reader gave it', () => {
    const wrong = [];
    for (const [rel, owner] of Object.entries(debugMap.debug.screenOwner)) {
      if (homeOf(`frontend/src/${rel}`, homes) !== owner) wrong.push(rel);
    }
    for (const [rel, owner] of Object.entries(debugMap.debug.serverOwner)) {
      if (homeOf(`backend/${rel}`, homes) !== owner) wrong.push(rel);
    }
    expect(wrong).toEqual([]);
  });
  it('is far smaller than a line per file', () => {
    expect(Object.keys(homes.screens).length).toBeLessThan(Object.keys(debugMap.debug.screenOwner).length / 2);
  });
  it('counts the modules a pull request touches, most files first', () => {
    const got = touchedBy([
      'frontend/src/tickets/TicketDrawer.jsx', 'frontend/src/tickets/move.js', 'backend/routers/tickets.py',
      'frontend/src/tasks/TaskCreate.jsx', 'CLAUDE.md', 'docs/Offline.md',
    ], homes);
    expect(got).toEqual([{ key: 'tickets', files: 3 }, { key: 'tasks', files: 1 }]);
  });
  it('places the map\'s own server files with What\'s New', () => {
    expect(homeOf('backend/routers/nexus_map.py', homes)).toBe('whats-new');
    expect(homeOf('backend/test_nexus_map.py', homes)).toBe(homeOf('backend/nexus_map.py', homes));
  });
});

// Under the Hood: the server's own copy (detail.mjs), for IT only.
// 12/09/2026: the first map note ever posted said "Across Nexus: 5 routes
// fewer, What's New: 7 routes more" - the map's own files had pulled their
// neighbors in. A file is not What's New's because its name starts with the
// app's name, nor because the map reads it.
describe('what the map reads is not the map\'s', () => {
  it('leaves a server file named for the app with Across Nexus', () => {
    expect(homeOf('backend/routers/nexus_mcp.py', homes)).toBe('nexus');
    expect(homeOf('backend/nexus_mcp_tools.py', homes)).toBe('nexus');
    expect(homeOf('backend/nexus_brand_new.py', homes)).toBe('nexus');
    expect(debugMap.debug.recordHome.nexus_mcp_tokens).toBe('nexus');
    expect(Object.keys(homes.families)).not.toContain('nexu');
    expect(Object.keys(homes.families)).not.toContain('nexus');
  });
  it('leaves the left menu with Across Nexus', () => {
    for (const f of ['Sidebar.jsx', 'MobileMenu.jsx', 'navOrder.js']) expect(homeOf(`frontend/src/components/${f}`, homes)).toBe('nexus');
  });
});

describe('the server-side detail', () => {
  const detail = buildDetail(debugMap);
  it('has every module of the map, with its server files, routes and tables', () => {
    expect(detail.v).toBe(DETAIL_VERSION);
    expect(Object.keys(detail.modules).sort()).toEqual(Object.keys(debugMap.modules).sort());
    const routes = Object.values(detail.modules).reduce((n, m) => n + m.server.reduce((k, f) => k + f.routes.length, 0), 0);
    const tables = Object.values(detail.modules).reduce((n, m) => n + m.records.length, 0);
    expect(routes).toBe(debugMap.totals.routes);
    expect(tables).toBe(debugMap.totals.records);
    for (const [key, m] of Object.entries(detail.modules)) {
      expect(m.server.reduce((k, f) => k + f.routes.length, 0), key).toBe(debugMap.modules[key].routes);
      expect(m.records.length, key).toBe(debugMap.modules[key].records);
      expect(m.jobs.map((j) => j.label).sort(), key).toEqual(debugMap.modules[key].jobs);
    }
  });
  it('names real things: a route as its file writes it, a table, a folder, an entry screen', () => {
    const t = detail.modules.tickets;
    expect(t.server.find((f) => f.file === 'routers/tickets.py').routes).toContainEqual(['GET', '/task-tickets']);
    expect(t.records).toContain('task_tickets');
    expect(t.folders).toContain('tickets');
    expect(t.opens).toContainEqual({ view: 'tickets', file: 'views/Tickets.jsx' });
    expect(t.screens[0].lines).toBeGreaterThan(t.screens[t.screens.length - 1].lines);
  });
  it('says why two modules are tied, a few examples each', () => {
    const why = detail.why['property-asset|tickets'];
    expect(why.records).toContain('task_tickets');
    for (const list of Object.values(why)) expect(list.length).toBeLessThanOrEqual(5);
    expect(Object.keys(detail.why).length).toBe(debugMap.links.length);
  });
  it('lists the files that reach each outside system', () => {
    expect(detail.systems.github).toEqual(expect.arrayContaining(['backend/changelog_prs.py', 'backend/nexus_map.py']));
    // AI is off, and IT can see where the switched-off code lives - the switch itself first of all.
    expect(detail.systems.claude).toContain('backend/ai_switch.py');
  });
  it('carries the homes table the server places pull requests with', () => {
    expect(detail.homes).toEqual(homes);
    expect(JSON.stringify(detail).length).toBeLessThan(600_000);
  });
});

// Both server deploys must draw it, and neither may fail because of it.
describe('the deploys that write it', () => {
  const workflows = join(repoRoot, '.github', 'workflows');
  it.each(['dev_greens-nexus-api-dev.yml', 'main_greens-nexus-api.yml'])('%s draws the detail before the server is packed, and may fail quietly', (name) => {
    const text = readFileSync(join(workflows, name), 'utf8').replace(/\r\n/g, '\n');
    const step = text.indexOf('node frontend/scripts/nexus-map/detail.mjs backend/nexus_map_detail.json');
    expect(step).toBeGreaterThan(0);
    expect(text.slice(step - 80, step)).toContain('continue-on-error: true');
    expect(step).toBeLessThan(text.indexOf('Upload artifact for deployment jobs'));
  });
  it('the file is never committed', () => {
    expect(readFileSync(join(repoRoot, '.gitignore'), 'utf8')).toContain('backend/nexus_map_detail.json');
  });
});
