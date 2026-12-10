// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { readNexusMap, MAP_VERSION, HOW_ORDER } from '../../scripts/nexus-map/read.mjs';
import { FOLDS, NOT_MODULES, SHELL, SYSTEMS, JOB_HOMES } from '../../scripts/nexus-map/config.mjs';
import { ABOUT, KEEPS, EXTRA_MODULES, FOUNDATION, RUNS_ON, SHELL as UI_SHELL, SYSTEM_ICONS } from './about';

// The Nexus Map (What's New > Map, Neil 12/09/2026) is READ from the code on
// every build. These run the reader on the real repository, so a change that
// breaks the map - a new module with no sentence, a private name leaking into
// the public file - fails here, in the pull request that made it.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const map = readNexusMap({ repoRoot, buildId: 'abc1234', builtAt: '2026-12-09T18:05:00.000Z', branch: 'dev' });
const debug = readNexusMap({ repoRoot, debug: true }).debug;
const text = JSON.stringify(map);
const moduleKeys = Object.keys(map.modules).filter((k) => k !== SHELL);

// The left menu's views, read from its source (importing the component would
// pull the whole shell into a node test).
const sidebar = readFileSync(join(here, '..', 'components', 'Sidebar.jsx'), 'utf8');
const navStart = sidebar.indexOf('export const NAV = [');
const navBlock = sidebar.slice(navStart, sidebar.indexOf('\n];', navStart));
// (A tab inside a module is a `subview`, which this does not match.)
const navViews = [...new Set([...navBlock.matchAll(/(?<![A-Za-z])view:\s*["']([\w-]+)["']/g)].map((m) => m[1]))];

describe('the map file the build writes', () => {
  it('has the shape the screen reads', () => {
    expect(map.v).toBe(MAP_VERSION);
    expect(map.buildId).toBe('abc1234');
    expect(map.branch).toBe('dev');
    expect(map.server).toBe(true);
    expect(Object.keys(map).sort()).toEqual(['branch', 'buildId', 'builtAt', 'folds', 'links', 'modules', 'server', 'systems', 'totals', 'v']);
    for (const m of Object.values(map.modules)) expect(Object.keys(m).sort()).toEqual(['files', 'jobs', 'lines', 'records', 'routes']);
  });

  it('counts a real application, not an empty folder', () => {
    expect(moduleKeys.length).toBeGreaterThanOrEqual(15);
    expect(map.totals.routes).toBeGreaterThan(1000);
    expect(map.totals.records).toBeGreaterThan(200);
    expect(map.totals.lines).toBeGreaterThan(300000);
    expect(map.totals.jobs).toBeGreaterThan(20);
    for (const k of moduleKeys) expect(map.modules[k].files, k).toBeGreaterThan(0);
    // The parts no one module owns are a minority, not where everything fell.
    expect(map.modules[SHELL].lines).toBeLessThan(map.totals.lines * 0.4);
  });

  it('stays small: it is fetched by every person who opens the tab', () => {
    expect(text.length).toBeLessThan(40000);
  });

  it('puts every left-menu module on the map', () => {
    expect(navViews.length).toBeGreaterThan(15);
    const lost = navViews.filter((v) => !map.modules[v] && !FOLDS[v] && !NOT_MODULES.has(v));
    expect(lost).toEqual([]);
    // A folded view lands in a module that is there.
    for (const [from, to] of Object.entries(FOLDS)) expect(map.modules[to], `${from} -> ${to}`).toBeTruthy();
  });

  it('has one plain sentence for every module, and none for a module that is gone', () => {
    expect(UI_SHELL).toBe(SHELL);
    expect(moduleKeys.filter((k) => !ABOUT[k])).toEqual([]);
    // ...and what it keeps, for "Gets From" and "Gives To" (Round 2).
    expect(moduleKeys.filter((k) => !KEEPS[k])).toEqual([]);
    expect(Object.keys(ABOUT).filter((k) => !map.modules[k])).toEqual([]);
    // A module the left menu does not list is named here.
    expect(moduleKeys.filter((k) => !navViews.includes(k) && !EXTRA_MODULES[k])).toEqual([]);
  });

  it('gives every folder of screens a home on the map', () => {
    const homeless = Object.entries(debug.dirHome).filter(([, home]) => home !== SHELL && !map.modules[home]);
    expect(homeless).toEqual([]);
  });

  it('ties only modules that are on the map, never the shared parts', () => {
    expect(map.links.length).toBeGreaterThan(30);
    for (const l of map.links) {
      expect(moduleKeys).toContain(l.a);
      expect(moduleKeys).toContain(l.b);
      expect(l.a).not.toBe(l.b);
      expect(l.screens + l.asks + l.server + l.records).toBeGreaterThan(0);
    }
    const pairs = map.links.map((l) => [l.a, l.b].sort().join('|'));
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it('keeps which way each tie flows, and the two ways add up to the whole', () => {
    expect(HOW_ORDER).toEqual(['screens', 'asks', 'server', 'records']);
    for (const l of map.links) {
      expect(l.ab).toHaveLength(4);
      expect(l.ba).toHaveLength(4);
      HOW_ORDER.forEach((how, i) => expect(l.ab[i] + l.ba[i], `${l.a}|${l.b} ${how}`).toBe(l[how]));
    }
    // People keeps the people every other module reads: most modules get
    // something from it, and it is never the only side that gets.
    const fromPeople = map.links.filter((l) => (l.a === 'hr' ? l.ba : l.b === 'hr' ? l.ab : [0]).some((n) => n > 0));
    expect(fromPeople.length).toBeGreaterThan(8);
  });

  it('names the outside systems, each used by modules that exist', () => {
    const keys = map.systems.map((s) => s.key);
    expect(keys).toEqual(expect.arrayContaining(['microsoft-365', 'intacct', 'cubby', 'egnyte', 'supabase', 'azure', 'cloudflare']));
    for (const s of map.systems) {
      expect(['talks', 'runs']).toContain(s.kind);
      expect(s.about.length).toBeGreaterThan(10);
      for (const k of s.used) expect(moduleKeys, `${s.key} used by ${k}`).toContain(k);
      if (s.kind === 'talks') expect(SYSTEM_ICONS[s.key], `${s.key} has a glyph`).toBeTruthy();
    }
    // What each part under every module runs on is a system the file names.
    for (const key of Object.values(RUNS_ON)) expect(keys).toContain(key);
    for (const f of FOUNDATION) if (f.count) expect(map.totals[f.count], f.key).toBeGreaterThan(0);
  });

  it('says AI is off and ties it to nothing', () => {
    const ai = map.systems.find((s) => s.key === 'claude');
    expect(ai.off).toBe(true);
    expect(ai.used).toEqual([]);
    expect(ai.about.startsWith('Off.')).toBe(true);
  });

  it('keeps every job override pointed at a job and a module that exist', () => {
    const auto = readFileSync(join(repoRoot, 'backend', 'workflows', 'automations.py'), 'utf8');
    for (const [job, home] of Object.entries(JOB_HOMES)) {
      expect(auto.includes(`_job("${job}"`), job).toBe(true);
      expect(map.modules[home], `${job} -> ${home}`).toBeTruthy();
    }
    const labels = Object.values(map.modules).flatMap((m) => m.jobs);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('detects each outside system from a file that is still there', () => {
    // The reader names a server file backend/<path> and a screen file frontend/src/<path>.
    const serverFiles = Object.keys(debug.serverOwner).map((f) => `backend/${f}`);
    const screenFiles = Object.keys(debug.screenOwner).map((f) => `frontend/src/${f}`);
    for (const s of SYSTEMS) {
      for (const re of s.clients || []) {
        const found = serverFiles.some((f) => re.test(f)) || screenFiles.some((f) => re.test(f));
        expect(found, `${s.key}: ${re}`).toBe(true);
      }
    }
  });
});

describe('the map file is public, so it names nothing private', () => {
  it('carries no table name, server file name or server address', () => {
    // Names with an underscore cannot be a module key or an English word.
    const tables = Object.keys(debug.recordHome).filter((t) => t.includes('_'));
    const files = Object.keys(debug.serverOwner).map((f) => f.split('/').pop().replace(/\.py$/, '')).filter((f) => f.includes('_'));
    expect(tables.length).toBeGreaterThan(100);
    expect(files.length).toBeGreaterThan(100);
    expect(tables.filter((t) => text.includes(t))).toEqual([]);
    expect(files.filter((f) => text.includes(f))).toEqual([]);
    expect(text).not.toMatch(/\.py\b|\.jsx?\b|__tablename__/);
    // Addresses: nothing that reads as a route.
    expect(text).not.toMatch(/"\/[a-z]/);
    expect(map.debug).toBeUndefined();
  });
});

describe('a checkout with no server beside it', () => {
  it('still draws the screens and says there is no server', () => {
    const root = mkdtempSync(join(tmpdir(), 'nxmap-'));
    mkdirSync(join(root, 'frontend'));
    symlinkSync(join(repoRoot, 'frontend', 'src'), join(root, 'frontend', 'src'), 'dir');
    const alone = readNexusMap({ repoRoot: root });
    expect(alone.server).toBe(false);
    expect(alone.totals.routes).toBe(0);
    expect(Object.keys(alone.modules).length).toBeGreaterThanOrEqual(15);
  });
});
