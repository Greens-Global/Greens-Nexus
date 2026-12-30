// The Nexus Map's reader (What's New > Map, Neil 12/09/2026; plan
// https://claude.ai/artifact/UzreP78WktssPAv7TMBEv3).
//
// Walks the repository this build was cut from and works out, by plain rules
// and with no AI, what Nexus is made of: the modules on the left menu, how
// big each is, which ones are tied together, what the server keeps and runs
// by itself, and which outside systems Nexus reaches. The answer is one small
// JSON file (plugin.mjs emits it as /nexus-map.json on every build), so the
// map a site shows is the map of the code that site is running.
//
// HOW A FILE FINDS ITS MODULE
//   screens  App.jsx names each screen's entry file (its `case`); the reader
//            follows every import from there. A folder goes to the module
//            whose entry brings it in most directly, a file in a shared
//            folder (components/, lib/) to the one module that uses it, and
//            anything several modules bring in is the shell ("Across Nexus").
//   server   a router's addresses are matched to the screens that call them
//            (api.js), which gives the router its module; a helper file goes
//            to the module whose files import it; a kind of record (a table)
//            to the module that uses it most.
// config.mjs holds the few facts the code cannot say.
//
// WHAT NEVER LEAVES THIS FILE. /nexus-map.json is part of the website, so
// anyone can fetch it. It carries module keys, counts, the plain names of
// outside systems and of the jobs Automations already lists - never a table
// name, a server address, or a server file name. `debug: true` adds those:
// for a developer's terminal, for the note CI writes on a pull request
// (note.mjs) and for the server's own copy (detail.mjs - Under the Hood, read
// only by IT, behind sign-in). The plugin never passes it.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { FOLDS, NOT_MODULES, SHELL, GRAB_BAGS, HOME_DIRS, FILE_HOMES, SHARED_AT, SHARED_BAG_AT, SERVER_SKIP, SEGMENT_HOMES, SERVER_FAMILIES, NO_FAMILY, SYSTEMS, JOB_HOMES,
} from './config.mjs';

export const MAP_VERSION = 1;
// The order of the four kinds of tie in a link's `ab` / `ba` (what flows one way).
export const HOW_ORDER = ['screens', 'asks', 'server', 'records'];
const WHY_KEPT = 5;       // examples of one kind of tie, debug only
const SCREENS_KEPT = 8;   // a module's largest screen files, debug only

const posix = (p) => p.split(sep).join('/');
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const lineCount = (text) => (text ? text.split('\n').length : 0);

function walk(dir, keep, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (name === 'node_modules' || name === '__pycache__' || name.startsWith('.')) continue;
    const p = join(dir, name);
    let s;
    try { s = statSync(p); } catch { continue; }
    if (s.isDirectory()) walk(p, keep, out);
    else if (keep(p)) out.push(p);
  }
  return out;
}

const bump = (map, key, by = 1) => map.set(key, (map.get(key) || 0) + by);
// The key with the most votes; a tie is nobody's.
function winner(votes) {
  let best = null; let top = 0; let tied = false;
  for (const [k, n] of votes) {
    if (n > top) { best = k; top = n; tied = false; } else if (n === top) tied = true;
  }
  return tied ? null : best;
}

// ── Screens ────────────────────────────────────────────────────────────────

const IMPORT_RE = /(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const isScreenCode = (p) => /\.(jsx?|mjs)$/.test(p);
const isScreenTest = (p) => /\.test\.[jt]sx?$/.test(p) || /(^|[\\/])(__mocks__|__tests__)[\\/]/.test(p) || /vitest\.setup/.test(p);

function resolveImport(from, spec) {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec);
  for (const c of [base, `${base}.js`, `${base}.jsx`, `${base}.mjs`, join(base, 'index.js'), join(base, 'index.jsx')]) {
    try { if (statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}

// App.jsx is the one place that says which file draws which screen.
export function screensOf(appText, appPath) {
  const comp = new Map();
  for (const m of appText.matchAll(/const\s+(\w+)\s*=\s*lazy\(\s*\(\)\s*=>\s*import\(\s*["']([^"']+)["']\s*\)/g)) comp.set(m[1], resolveImport(appPath, m[2]));
  for (const m of appText.matchAll(/^import\s+(\w+)\s+from\s+["'](\.[^"']+)["']/gm)) if (!comp.has(m[1])) comp.set(m[1], resolveImport(appPath, m[2]));
  const views = new Map();
  for (const m of appText.matchAll(/case\s+["']([\w-]+)["']\s*:\s*return\s+([^\n]+)/g)) {
    const line = m[2].replace(/fallback=\{[^}]*\}/g, '');
    for (const tag of line.matchAll(/<(\w+)/g)) {
      const file = comp.get(tag[1]);
      if (file && tag[1] !== 'Suspense' && tag[1] !== 'TasksProvider') { views.set(m[1], file); break; }
    }
  }
  return views;
}

// api.js: the name of each call and the address it asks - the first part,
// and the second when it is a word ("timeclock/schedule"), never an id.
export function apiSegments(apiText) {
  const out = new Map();
  const start = apiText.indexOf('export const api = {');
  if (start < 0) return out;
  const body = apiText.slice(start);
  // Calls inside the object ("  name: ...") and the ones added after it ("api.name = ...").
  const heads = [...body.matchAll(/^(?: {2}(\w+)\s*:|api\.(\w+)\s*=)/gm)];
  for (let i = 0; i < heads.length; i += 1) {
    const chunk = body.slice(heads[i].index, i + 1 < heads.length ? heads[i + 1].index : heads[i].index + 600);
    const url = chunk.match(/req\w*\(\s*[`"']\/([\w-]+)(?:\/([a-z][\w-]*))?/) || chunk.match(/[`"']\/([\w-]+)(?:\/([a-z][\w-]*))?[/`"'?$]/);
    if (url) out.set(heads[i][1] || heads[i][2], url[2] ? `${url[1]}/${url[2]}` : url[1]);
  }
  return out;
}

function readScreens(srcRoot) {
  const all = walk(srcRoot, isScreenCode);
  const files = all.filter((f) => !isScreenTest(f));
  const tests = all.length - files.length;
  const rel = (f) => posix(relative(srcRoot, f));
  const text = new Map();
  const graph = new Map();
  for (const f of files) {
    const t = read(f);
    text.set(f, t);
    const deps = new Set();
    IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = IMPORT_RE.exec(t))) {
      const r = resolveImport(f, m[1] || m[2]);
      if (r && text.has(r) !== false && isScreenCode(r) && !isScreenTest(r)) deps.add(r);
    }
    graph.set(f, deps);
  }
  for (const deps of graph.values()) for (const d of [...deps]) if (!graph.has(d)) deps.delete(d);

  const appPath = join(srcRoot, 'App.jsx');
  const views = screensOf(text.get(appPath) || '', appPath);
  const moduleOf = (view) => (NOT_MODULES.has(view) ? null : (FOLDS[view] || view));
  const entries = new Map();   // module -> Set(entry file)
  for (const [view, file] of views) {
    const mod = moduleOf(view);
    if (!mod) continue;
    if (!entries.has(mod)) entries.set(mod, new Set());
    entries.get(mod).add(file);
  }

  // How far each file is from each module's entry (number of imports).
  const dist = new Map();   // file -> Map(module -> hops)
  for (const [mod, roots] of entries) {
    let frontier = [...roots];
    const seen = new Set(frontier);
    let hops = 0;
    while (frontier.length) {
      const next = [];
      for (const f of frontier) {
        if (!dist.has(f)) dist.set(f, new Map());
        dist.get(f).set(mod, hops);
        for (const d of graph.get(f) || []) if (!seen.has(d)) { seen.add(d); next.push(d); }
      }
      frontier = next;
      hops += 1;
    }
  }

  // Folders with one home.
  const topDir = (f) => { const r = rel(f); return r.includes('/') ? r.split('/')[0] : ''; };
  const dirScore = new Map();
  for (const f of files) {
    const d = topDir(f);
    if (!d || GRAB_BAGS.has(d)) continue;
    if (!dirScore.has(d)) dirScore.set(d, new Map());
    for (const [mod, hops] of dist.get(f) || []) {
      if (hops === 0) bump(dirScore.get(d), mod, 100);
      else if (hops === 1) bump(dirScore.get(d), mod, 3);
      else if (hops === 2) bump(dirScore.get(d), mod, 1);
    }
  }
  const dirHome = new Map();
  for (const [d, votes] of dirScore) dirHome.set(d, HOME_DIRS[d] || winner(votes) || SHELL);

  const ownerOf = new Map();
  const pinned = new Set();   // files config.mjs FILE_HOMES names: never re-homed
  const entryOwner = new Map();
  for (const [mod, roots] of entries) for (const f of roots) entryOwner.set(f, mod);
  for (const f of files) {
    const r = rel(f);
    const fixed = FILE_HOMES.find(([re]) => re.test(r));
    if (fixed) { ownerOf.set(f, fixed[1]); pinned.add(f); continue; }
    if (entryOwner.has(f)) { ownerOf.set(f, entryOwner.get(f)); continue; }
    const d = topDir(f);
    if (d && !GRAB_BAGS.has(d)) { ownerOf.set(f, dirHome.get(d) || SHELL); continue; }
    // A shared folder: the one module that reaches it, or the one clearly nearest.
    const reach = dist.get(f);
    if (!reach || !reach.size) { ownerOf.set(f, SHELL); continue; }
    if (reach.size === 1) { ownerOf.set(f, [...reach.keys()][0]); continue; }
    const sorted = [...reach].sort((a, b) => a[1] - b[1]);
    ownerOf.set(f, sorted[0][1] < sorted[1][1] && reach.size <= 3 ? sorted[0][0] : SHELL);
  }
  // A part many other modules bring in directly is the shell's.
  const importers = new Map();
  for (const [f, deps] of graph) for (const d of deps) { if (!importers.has(d)) importers.set(d, new Set()); importers.get(d).add(f); }
  const first = new Map(ownerOf);
  for (const f of files) {
    const own = first.get(f);
    if (own === SHELL || entryOwner.has(f) || pinned.has(f)) continue;
    const others = new Set();
    for (const i of importers.get(f) || []) { const o = first.get(i); if (o && o !== own && o !== SHELL) others.add(o); }
    // In a shared folder (components/, lib/) two other modules are enough:
    // the file was put there to be shared, and whoever brings it in most
    // directly is not its owner (WidgetBoundary went to What's New that way).
    const top = topDir(f);
    if (others.size >= (!top || GRAB_BAGS.has(top) ? SHARED_BAG_AT : SHARED_AT)) ownerOf.set(f, SHELL);
  }

  return { files, tests, text, graph, ownerOf, rel, views, entries, dirHome };
}

// ── Server ─────────────────────────────────────────────────────────────────

const ROUTE_RE = /@(\w+)\.(get|post|put|patch|delete)\(\s*(?:path\s*=\s*)?["']([^"']*)["']/g;
const ROUTER_RE = /^(\w+)\s*=\s*APIRouter\(([^)]*)\)/gm;

function readServer(backendRoot) {
  const all = walk(backendRoot, (p) => p.endsWith('.py'));
  const rel = (f) => posix(relative(backendRoot, f));
  const isTest = (f) => /(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/.test(rel(f));
  const tests = all.filter(isTest).length;
  const files = all.filter((f) => !SERVER_SKIP.test(rel(f)));
  const nameOf = (f) => rel(f).replace(/\.py$/, '').replace(/\/__init__$/, '').split('/').join('.');
  const byName = new Map(files.map((f) => [nameOf(f), f]));
  const text = new Map(files.map((f) => [f, read(f)]));

  const graph = new Map();
  const routes = new Map();      // file -> Map(segment -> count)
  const routeList = new Map();   // file -> [[METHOD, address]] as the file writes them
  const jobsIn = new Map();      // file -> Set(job key)
  for (const f of files) {
    const t = text.get(f);
    const deps = new Set();
    const pkg = nameOf(f).includes('.') ? nameOf(f).split('.').slice(0, -1).join('.') : '';
    const add = (name) => {
      const hit = byName.get(name) || (pkg && byName.get(`${pkg}.${name}`));
      if (hit && hit !== f) deps.add(hit);
    };
    for (const m of t.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) {
      for (const part of m[1].split(',')) add(part.trim().split(/\s+as\s+/)[0].trim());
    }
    for (const m of t.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)/gm)) {
      const base = m[1].replace(/^\.+/, '');
      add(base);
      for (const part of m[2].replace(/[()]/g, '').split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0].trim();
        if (name) add(base ? `${base}.${name}` : name);
      }
    }
    graph.set(f, deps);

    const prefixes = new Map();
    ROUTER_RE.lastIndex = 0;
    let r;
    while ((r = ROUTER_RE.exec(t))) prefixes.set(r[1], (r[2].match(/prefix\s*=\s*["']([^"']*)["']/) || [])[1] || '');
    if (/^app\s*=\s*FastAPI\(/m.test(t)) prefixes.set('app', '');
    // A file that adds its routes to another file's router (routers/hr_pay.py
    // and routers/hr.py): the address starts with that router's own prefix.
    for (const [, from, name] of t.matchAll(/^from[ \t]+([\w.]+)[ \t]+import[ \t]+(\w*router)[ \t]*$/gm)) {
      const home = text.get(byName.get(from));
      const own = home && [...home.matchAll(ROUTER_RE)].find((x) => x[1] === name);
      if (own && !prefixes.has(name)) prefixes.set(name, (own[2].match(/prefix\s*=\s*["']([^"']*)["']/) || [])[1] || '');
    }
    if (prefixes.size) {
      const segs = new Map();
      const list = [];
      ROUTE_RE.lastIndex = 0;
      let m;
      while ((m = ROUTE_RE.exec(t))) {
        if (!prefixes.has(m[1])) continue;
        list.push([m[2].toUpperCase(), `${prefixes.get(m[1])}${m[3]}` || '/']);
        const parts = `${prefixes.get(m[1])}${m[3]}`.split('/').filter(Boolean);
        if (!parts.length || parts[0].startsWith('{')) { bump(segs, ''); continue; }
        bump(segs, parts[1] && /^[a-z][\w-]*$/.test(parts[1]) ? `${parts[0]}/${parts[1]}` : parts[0]);
      }
      if (segs.size) routes.set(f, segs);
      if (list.length) routeList.set(f, list);
    }
    const keys = new Set([...t.matchAll(/job_switch\.off\(\s*["']([\w.-]+)["']/g)].map((m) => m[1]));
    if (keys.size) jobsIn.set(f, keys);
  }

  // Kinds of records: every model class with a table.
  const tables = [];   // { cls, table, file }
  for (const f of files) {
    const t = text.get(f);
    if (!t.includes('__tablename__')) continue;
    const classes = [...t.matchAll(/^class\s+(\w+)\s*\(/gm)];
    for (let i = 0; i < classes.length; i += 1) {
      const chunk = t.slice(classes[i].index, i + 1 < classes.length ? classes[i + 1].index : t.length);
      const name = chunk.match(/__tablename__\s*=\s*["'](\w+)["']/);
      if (name) tables.push({ cls: classes[i][1], table: name[1], file: f });
    }
  }

  // The jobs Automations lists (workflows/automations.py), in its own words.
  const jobs = [];
  const auto = text.get(byName.get('workflows.automations')) || '';
  for (const m of auto.matchAll(/_job\(\s*["']([\w.-]+)["']\s*,\s*(?:"([^"]+)"|'([^']+)')/g)) jobs.push({ key: m[1], label: m[2] || m[3] });

  return { files, tests, text, graph, routes, routeList, jobsIn, tables, jobs, rel, nameOf, byName };
}

// ── The map ────────────────────────────────────────────────────────────────

export function readNexusMap({ repoRoot, buildId = 'dev', builtAt = new Date().toISOString(), branch = '', debug = false } = {}) {
  const srcRoot = join(repoRoot, 'frontend', 'src');
  const backendRoot = join(repoRoot, 'backend');
  const fe = readScreens(srcRoot);
  const hasServer = existsSync(join(backendRoot, 'main.py'));
  const be = hasServer ? readServer(backendRoot) : null;

  const modules = new Map();
  const mod = (key) => {
    if (!modules.has(key)) modules.set(key, { files: 0, lines: 0, routes: 0, records: 0, jobs: [] });
    return modules.get(key);
  };
  for (const key of fe.entries.keys()) mod(key);
  mod(SHELL);
  for (const f of fe.files) {
    const m = mod(fe.ownerOf.get(f) || SHELL);
    m.files += 1;
    m.lines += lineCount(fe.text.get(f));
  }

  const links = new Map();
  // `why` is one example of the tie (two file names, an address, a table),
  // kept only for `debug` and only a few per kind.
  const whys = new Map();
  // `a` is always the module that GETS something and `b` the one it gets it
  // from: a's screens bring in b's, ask b's server, a's server files import
  // b's, a uses a kind of record that is b's. The pair is stored once
  // (sorted), with what flows each way in `ab` (a gets from b) and `ba`
  // (Round 2, Neil 12/09/2026: "Gets From" and "Gives To" on the Map).
  const tie = (a, b, how, by = 1, why = null) => {
    if (!a || !b || a === b || a === SHELL || b === SHELL) return;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (!links.has(key)) links.set(key, { screens: 0, asks: 0, server: 0, records: 0, ab: [0, 0, 0, 0], ba: [0, 0, 0, 0] });
    const l = links.get(key);
    l[how] += by;
    l[a < b ? 'ab' : 'ba'][HOW_ORDER.indexOf(how)] += by;
    if (!debug || !why) return;
    if (!whys.has(key)) whys.set(key, { screens: [], asks: [], server: [], records: [] });
    const kept = whys.get(key)[how];
    if (kept.length < WHY_KEPT && !kept.includes(why)) kept.push(why);
  };
  for (const [f, deps] of fe.graph) for (const d of deps) tie(fe.ownerOf.get(f), fe.ownerOf.get(d), 'screens', 1, `${fe.rel(f)} brings in ${fe.rel(d)}`);

  // Which module's screens call each server address.
  const segOf = apiSegments(fe.text.get(join(srcRoot, 'api.js')) || '');
  const calls = new Map();   // segment -> Map(module -> call sites)
  for (const f of fe.files) {
    const owner = fe.ownerOf.get(f) || SHELL;
    const seen = new Set();
    for (const m of (fe.text.get(f) || '').matchAll(/\bapi\.(\w+)\b/g)) {
      const seg = segOf.get(m[1]);
      if (!seg || seen.has(m[1])) continue;
      seen.add(m[1]);
      if (!calls.has(seg)) calls.set(seg, new Map());
      bump(calls.get(seg), owner);
    }
  }
  // An address's home: the module whose screens call it most. A two-part
  // address ("timeclock/schedule") is judged by itself when it has enough
  // callers to say, else by its first part.
  const firstOf = (seg) => seg.split('/')[0];
  const callsFirst = new Map();
  for (const [seg, votes] of calls) {
    const a = firstOf(seg);
    if (!callsFirst.has(a)) callsFirst.set(a, new Map());
    for (const [m, n] of votes) bump(callsFirst.get(a), m, n);
  }
  const judge = (votes, strict) => {
    if (!votes) return null;
    const real = new Map([...votes].filter(([k]) => k !== SHELL));
    const top = winner(real);
    if (!top) return null;
    if (strict && real.get(top) < 2) return null;
    // The shell calls it far more than any one module: it is the shell's.
    return (votes.get(SHELL) || 0) <= real.get(top) * 2 ? top : SHELL;
  };
  const homeCache = new Map();
  const segHomeOf = (seg) => {
    if (homeCache.has(seg)) return homeCache.get(seg);
    const a = firstOf(seg);
    const home = SEGMENT_HOMES[seg]
      || (seg !== a ? judge(calls.get(seg), true) : null)
      || SEGMENT_HOMES[a]
      || judge(callsFirst.get(a), false)
      || SHELL;
    homeCache.set(seg, home);
    return home;
  };
  const segHome = { get: segHomeOf };
  for (const [seg, votes] of calls) {
    const home = segHomeOf(seg);
    for (const [m, n] of votes) tie(m, home, 'asks', n, `${m} screens ask /${seg} in ${n} ${n === 1 ? 'place' : 'places'}`);
  }

  const systems = [];
  const systemFiles = {};
  const jobKeys = {};
  let families = {};
  let serverOwner = new Map();
  let recordHome = new Map();
  if (be) {
    // Server files are named for what they serve (ticket_sla.py, kb_graph.py,
    // construction_money.py). A family config.mjs names is settled first.
    const family = (f) => {
      const stem = be.rel(f).split('/').pop().replace(/\.py$/, '');
      const dir = be.rel(f).includes('/') ? be.rel(f).split('/')[0] : '';
      const head = (dir && dir !== 'routers' && dir !== 'services' ? dir : stem.split('_')[0]).toLowerCase();
      if (NO_FAMILY.has(head)) return '';
      return head.length > 3 && head.endsWith('s') ? head.slice(0, -1) : head;
    };
    for (const f of be.files) {
      const home = SERVER_FAMILIES[family(f)];
      if (home) serverOwner.set(f, home);
    }
    // Then routers: a router belongs to the module its addresses belong to.
    for (const [f, segs] of be.routes) {
      if (serverOwner.has(f)) continue;
      const votes = new Map();
      for (const [seg, n] of segs) { const h = seg ? segHome.get(seg) : SHELL; if (h !== SHELL) bump(votes, h, n); }
      const top = winner(votes);
      if (top) serverOwner.set(f, top);
    }
    // Then by family: a file takes the module most routers of its family have.
    const famVotes = new Map();
    for (const [f, o] of serverOwner) {
      const k = family(f);
      if (!famVotes.has(k)) famVotes.set(k, new Map());
      bump(famVotes.get(k), o);
    }
    const famHome = new Map();
    for (const [k, votes] of famVotes) {
      const top = winner(votes);
      const all = [...votes.values()].reduce((a, b) => a + b, 0);
      if (top && k && votes.get(top) / all >= 0.6) famHome.set(k, top);
    }
    for (const f of be.files) {
      if (serverOwner.has(f)) continue;
      const home = famHome.get(family(f));
      if (home) serverOwner.set(f, home);
    }
    families = { ...Object.fromEntries(famHome), ...SERVER_FAMILIES };
    // Then helpers, a few passes: a file goes to the module whose files import it.
    const importers = new Map();
    for (const [f, deps] of be.graph) for (const d of deps) { if (!importers.has(d)) importers.set(d, new Set()); importers.get(d).add(f); }
    for (let pass = 0; pass < 4; pass += 1) {
      const next = new Map(serverOwner);
      for (const f of be.files) {
        if (serverOwner.has(f)) continue;
        const votes = new Map();
        for (const i of importers.get(f) || []) { const o = serverOwner.get(i); if (o && o !== SHELL) bump(votes, o); }
        if (!votes.size) continue;
        const top = winner(votes);
        next.set(f, votes.size >= SHARED_AT || !top ? SHELL : top);
      }
      if (next.size === serverOwner.size) break;
      serverOwner = next;
    }
    for (const f of be.files) if (!serverOwner.has(f)) serverOwner.set(f, SHELL);

    for (const f of be.files) {
      const m = mod(serverOwner.get(f));
      m.files += 1;
      m.lines += lineCount(be.text.get(f));
      for (const n of (be.routes.get(f) || new Map()).values()) m.routes += n;
    }
    for (const [f, deps] of be.graph) for (const d of deps) tie(serverOwner.get(f), serverOwner.get(d), 'server', 1, `${be.rel(f)} imports ${be.rel(d)}`);

    // A kind of record belongs to the module that uses it most.
    const uses = new Map();   // class -> Map(module -> times named)
    const shared = new Set(be.tables.filter((t) => be.rel(t.file) === 'models.py').map((t) => t.cls));
    for (const f of be.files) {
      const owner = serverOwner.get(f);
      const t = be.text.get(f);
      const named = (cls, by = 1) => {
        if (!shared.has(cls)) return;
        if (!uses.has(cls)) uses.set(cls, new Map());
        bump(uses.get(cls), owner, by);
      };
      for (const m of t.matchAll(/\bmodels\.([A-Z]\w+)/g)) named(m[1]);
      // `from models import Item, ItemCheckout` and then the bare names.
      for (const m of t.matchAll(/^[ \t]*from[ \t]+models[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)/gm)) {
        for (const part of m[1].replace(/[()]/g, '').split(',')) {
          const cls = part.trim().split(/\s+as\s+/)[0].trim();
          if (!shared.has(cls)) continue;
          named(cls, Math.max(1, (t.match(new RegExp(`\\b${cls}\\b`, 'g')) || []).length - 1));
        }
      }
    }
    for (const t of be.tables) {
      let home = serverOwner.get(t.file) || SHELL;
      if (shared.has(t.cls)) {
        const real = new Map([...(uses.get(t.cls) || [])].filter(([k]) => k !== SHELL));
        home = winner(real) || SHELL;
        for (const [m] of real) tie(m, home, 'records', 1, t.table);
      }
      recordHome.set(t.table, home);
      mod(home).records += 1;
    }

    // Jobs that run by themselves, under the module whose file checks the switch.
    const jobHome = new Map();
    for (const [f, keys] of be.jobsIn) for (const k of keys) if (!jobHome.has(k)) jobHome.set(k, serverOwner.get(f));
    for (const j of be.jobs) {
      const home = JOB_HOMES[j.key] || jobHome.get(j.key) || SHELL;
      mod(home).jobs.push(j.label);
      (jobKeys[home] = jobKeys[home] || []).push({ key: j.key, label: j.label });
    }
  }

  // Outside systems: where the code reaches them, and for which modules.
  const sources = [];
  for (const f of fe.files) sources.push({ path: `frontend/src/${fe.rel(f)}`, text: fe.text.get(f), owner: fe.ownerOf.get(f) || SHELL, importers: null, f });
  if (be) for (const f of be.files) sources.push({ path: `backend/${be.rel(f)}`, text: be.text.get(f), owner: serverOwner.get(f), f, server: true });
  const importersOf = (src) => {
    const out = [];
    const graph = src.server ? be.graph : fe.graph;
    const owner = src.server ? serverOwner : fe.ownerOf;
    for (const [f, deps] of graph) if (deps.has(src.f)) out.push(owner.get(f) || SHELL);
    return out;
  };
  for (const sys of SYSTEMS) {
    const used = new Map();
    let found = !!sys.always;
    for (const src of sources) {
      const isClient = sys.clients.some((re) => re.test(src.path));
      const reaches = !isClient && sys.text.some((re) => re.test(src.text));
      if (!isClient && !reaches) continue;
      found = true;
      (systemFiles[sys.key] = systemFiles[sys.key] || []).push(src.path);
      bump(used, src.owner);
      if (isClient) for (const o of importersOf(src)) bump(used, o);
    }
    if (!found) continue;
    const mods = sys.kind === 'runs' ? [] : [...used].filter(([k]) => k !== SHELL).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
    systems.push({ key: sys.key, name: sys.name, kind: sys.kind, about: sys.about, used: sys.off ? [] : mods, ...(sys.off ? { off: true } : {}) });
  }

  const outModules = {};
  for (const [key, m] of [...modules].sort((a, b) => a[0].localeCompare(b[0]))) {
    outModules[key] = { files: m.files, lines: m.lines, routes: m.routes, records: m.records, jobs: m.jobs.sort() };
  }
  const outLinks = [...links].map(([key, how]) => {
    const [a, b] = key.split('|');
    return { a, b, ...how };
  }).sort((x, y) => (x.a + x.b).localeCompare(y.a + y.b));

  const sum = (pick) => Object.values(outModules).reduce((n, m) => n + pick(m), 0);
  const map = {
    v: MAP_VERSION,
    buildId, builtAt, branch,
    server: !!be,
    totals: {
      modules: Object.keys(outModules).length - 1,
      files: sum((m) => m.files),
      lines: sum((m) => m.lines),
      routes: sum((m) => m.routes),
      records: sum((m) => m.records),
      jobs: sum((m) => m.jobs.length),
      tests: fe.tests + (be ? be.tests : 0),
      systems: systems.filter((s) => s.kind === 'talks').length,
    },
    modules: outModules,
    links: outLinks,
    systems,
    folds: { ...FOLDS },
  };
  if (debug) {
    const top = new Map();   // module -> its largest screen files
    for (const f of fe.files) {
      const o = fe.ownerOf.get(f) || SHELL;
      if (!top.has(o)) top.set(o, []);
      top.get(o).push([fe.rel(f), lineCount(fe.text.get(f))]);
    }
    map.debug = {
      dirHome: Object.fromEntries(fe.dirHome),
      segHome: Object.fromEntries([...calls.keys()].sort().map((k) => [k, segHomeOf(k)])),
      screenOwner: Object.fromEntries(fe.files.map((f) => [fe.rel(f), fe.ownerOf.get(f)])),
      serverOwner: be ? Object.fromEntries(be.files.map((f) => [be.rel(f), serverOwner.get(f)])) : {},
      recordHome: Object.fromEntries(recordHome),
      views: Object.fromEntries([...fe.views].map(([v, f]) => [v, fe.rel(f)])),
      families,
      grabBags: [...GRAB_BAGS],
      serverFiles: be ? Object.fromEntries(be.files.map((f) => [be.rel(f), { lines: lineCount(be.text.get(f)), routes: be.routeList.get(f) || [] }])) : {},
      screenTop: Object.fromEntries([...top].map(([k, list]) => [k, list.sort((a, b) => b[1] - a[1]).slice(0, SCREENS_KEPT)])),
      whys: Object.fromEntries(whys),
      systemFiles,
      jobKeys,
    };
  }
  return map;
}

// `node scripts/nexus-map/read.mjs [--debug]` prints the map for this checkout.
if (process.argv[1] && import.meta.url.endsWith(posix(process.argv[1]).split('/').pop())) {
  const repoRoot = resolve(dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const map = readNexusMap({ repoRoot, debug: process.argv.includes('--debug') });
  process.stdout.write(`${JSON.stringify(map, null, process.argv.includes('--debug') ? 1 : 0)}\n`);
}
