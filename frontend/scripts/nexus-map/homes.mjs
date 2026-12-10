// Which module a changed file belongs to (the Nexus Map, Neil 12/09/2026).
//
// The reader (read.mjs) works out every file's module from the code. This is
// that answer made small enough to carry - the folders with one home, the
// files that are exceptions, every server file and the server file families -
// and the ONE rule that reads it. A pull request's changed files go through
// `homeOf`: in CI for the note on the pull request (note.mjs), and on the
// server for the open pull requests the map shows (backend/nexus_map.py,
// `home_of` - the same rule in Python). Both run
// backend/nexus_map_home_cases.json; change the rule, add the case, change
// both.
import { SHELL } from './config.mjs';

const SRC = 'frontend/src/';
const SERVER = 'backend/';
// Not screens, but the website's own: what every module is served with.
const SITE_PARTS = ['frontend/public/', 'frontend/functions/'];

// The homes table, from a map read with `debug: true`.
export function homesOf(map) {
  const d = map.debug || {};
  const bags = new Set(d.grabBags || []);
  const dirs = { ...(d.dirHome || {}) };
  const screens = {};
  for (const [rel, owner] of Object.entries(d.screenOwner || {})) {
    const top = rel.includes('/') ? rel.split('/')[0] : '';
    if (top && !bags.has(top) && dirs[top] === owner) continue;   // the folder says it
    screens[rel] = owner;
  }
  return { shell: SHELL, dirs, screens, server: { ...(d.serverOwner || {}) }, families: { ...(d.families || {}) } };
}

// A server file's family: the first word of its name, or its folder.
export function familyOf(rel) {
  const parts = rel.split('/');
  const stem = parts.pop().replace(/\.py$/, '').replace(/^test_/, '');
  const dir = parts[0] || '';
  const head = (dir && dir !== 'routers' && dir !== 'services' ? dir : stem.split('_')[0]).toLowerCase();
  return head.length > 3 && head.endsWith('s') ? head.slice(0, -1) : head;
}

// The module a path belongs to; the shell for a shared file; null for a file
// that is no part of the app (docs, CI, a seed, a picture).
export function homeOf(path, homes) {
  const p = String(path || '');
  if (!homes) return null;
  if (p.startsWith(SRC)) {
    // A test stands with the file it tests.
    const isTest = /\.test\.[jt]sx?$/.test(p);
    const rel = p.slice(SRC.length).replace(/\.test(\.[jt]sx?)$/, '$1');
    // ...and "Thing.phone.test.jsx" with Thing.jsx.
    const tries = isTest ? [rel, rel.replace(/\.[\w-]+(\.[jt]sx?)$/, '$1')] : [rel];
    for (const r of tries) {
      const known = homes.screens[r] || (r.endsWith('.js') ? homes.screens[`${r}x`] : '');
      if (known) return known;
    }
    const top = rel.includes('/') ? rel.split('/')[0] : '';
    return (top && homes.dirs[top]) || homes.shell;
  }
  if (p.startsWith(SERVER)) {
    if (!p.endsWith('.py')) return null;
    const rel = p.slice(SERVER.length);
    if (homes.server[rel]) return homes.server[rel];
    const name = rel.split('/').pop();
    if (name.startsWith('test_')) {
      const tested = name.slice(5);
      for (const c of [tested, `routers/${tested}`]) if (homes.server[c]) return homes.server[c];
    }
    return homes.families[familyOf(rel)] || homes.shell;
  }
  if (SITE_PARTS.some((part) => p.startsWith(part))) return homes.shell;
  return null;
}

// The modules a list of changed paths touches, most files first. `before` is
// the table from the base branch: a file the pull request deleted is no
// longer in `homes`, so where it used to live is asked there.
export function touchedBy(paths, homes, before = null) {
  const count = new Map();
  for (const p of paths) {
    let home = homeOf(p, homes);
    if (before && (!home || home === homes.shell)) home = homeOf(p, before) || home;
    if (home) count.set(home, (count.get(home) || 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, files]) => ({ key, files }));
}
