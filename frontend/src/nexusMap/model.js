// The Nexus Map's model (What's New > Map, Neil 12/09/2026): the map file
// (/nexus-map.json, read from the code at build), the left menu and What's
// New's own updates, joined into the nodes and links the screen draws.
//
// Pure functions, no React: the drawing, the panel and the tests read the
// same answers. Nothing here is stored - a node's place is worked out by
// layout.js every time, and "changed lately" is read from the updates the
// page already holds, through the ONE place list (lib/changelogPlaces.js).
import { formatDate, formatTime } from '../lib/datetime';
import { ABOUT, KEEPS, EXTRA_MODULES, PLACE_HOMES, FOUNDATION, RUNS_ON, SHELL, EVERYWHERE_AT, SYSTEM_ICONS, SYSTEM_ICON } from './about';

export const DAY_MS = 24 * 60 * 60 * 1000;

// How strong a tie is: sharing screens says more than one request for data.
export const weightOf = (l) => l.screens * 3 + l.asks + l.server * 2 + l.records;

export const plural = (n, one, many) => `${Number(n).toLocaleString('en-US')} ${n === 1 ? one : many}`;

// How two modules are tied, in words: what they share MOST. A kind of tie
// that is under a quarter of the whole is left out, so the line says
// "Shares screens" or "Shares data and records" instead of the same three
// words on every row.
export function howWords(link) {
  const parts = [
    { word: 'screens', w: link.screens * 3 },
    { word: 'data', w: link.asks },
    { word: 'records', w: link.server * 2 + link.records },
  ].filter((p) => p.w > 0);
  if (!parts.length) return '';
  const total = parts.reduce((n, p) => n + p.w, 0);
  const top = Math.max(...parts.map((p) => p.w));
  const kept = parts.filter((p) => p.w === top || p.w >= total / 4).map((p) => p.word);
  if (kept.length === 1) return `Shares ${kept[0]}`;
  return `Shares ${kept.slice(0, -1).join(', ')} and ${kept[kept.length - 1]}`;
}

// What one way of a tie weighs: [screens, asks, server, records] (HOW_ORDER
// in the reader), weighed like a whole tie.
export const partsWeight = (p) => (p ? p[0] * 3 + p[1] + p[2] * 2 + p[3] : 0);

// The modules an update touched, as What's New stored them when it published
// it from a pull request ([{key, files}]); [] when it did not.
export function touchedKeys(entry, onMap) {
  const list = Array.isArray(entry?.mapModules) ? entry.mapModules : [];
  const keys = [];
  for (const m of list) {
    const k = typeof m === 'string' ? m : m?.key;
    if (!k) continue;
    const key = onMap.has(k) ? k : SHELL;
    if (!keys.includes(key)) keys.push(key);
  }
  // A change to the shared parts AND to modules is about the modules.
  return keys.length > 1 ? keys.filter((k) => k !== SHELL) : keys;
}

// What an update changed on the map, as the pull request note said it.
export const mapChangesOf = (entry) => (Array.isArray(entry?.mapChanges) ? entry.mapChanges.filter((c) => typeof c === 'string' && c.trim()).slice(0, 12) : []);

// The left menu's groups, in its order, with only the modules on the map.
// `rail` is Sidebar's railSections(orderNav(NAV), KICKERS): items with
// dividers that carry the group's name.
export function menuGroups(rail, firstLabel, has) {
  const groups = [];
  let current = { label: firstLabel, items: [] };
  for (const item of rail) {
    if (item.divider) {
      if (current.items.length) groups.push(current);
      current = { label: item.kicker || '', items: [] };
    } else if (has(item.view)) current.items.push(item);
  }
  if (current.items.length) groups.push(current);
  // Two groups with one name (a divider with no label of its own) are one.
  const merged = [];
  for (const g of groups) {
    const prior = merged.find((m) => m.label === g.label);
    if (prior) prior.items.push(...g.items); else merged.push(g);
  }
  return merged;
}

// Which module on the map a What's New place belongs to.
export function moduleOfPlace(map, sectionKey) {
  if (!sectionKey) return SHELL;
  if (map.modules[sectionKey]) return sectionKey;
  const folded = map.folds?.[sectionKey] || PLACE_HOMES[sectionKey];
  if (folded && (map.modules[folded] || folded === SHELL)) return folded;
  return SHELL;
}

// A module's pages: the left menu's tabs first, then What's New's place list.
function pagesOf(navItem, sections) {
  const out = [];
  const seen = new Set();
  const add = (label) => {
    const k = String(label || '').trim().toLowerCase();
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(String(label).trim());
  };
  for (const s of navItem?.sub || []) add(s.label);
  for (const sec of sections) {
    if (sec.asPage) add(sec.label);
    for (const p of sec.pages || []) add(p.label);
  }
  return out;
}

// Build everything the screen needs.
//   map      the map file
//   nav      Sidebar NAV (every item, dividers included)
//   rail     railSections(orderNav(NAV...), KICKERS)
//   firstGroup  KICKERS[0]
//   site     changelogPlaces SITE
//   placeOf  changelogPlaces placeOf
//   entries  published What's New updates; whenOf(entry) -> ms
//   pulls    the pull requests open on GitHub (GET /nexus-map/pulls), newest first
//   stageOf  changelogLifecycle stageOf: where an update is (Production = live)
//   testing  pull requests merged to the dev site and not in production yet
//            (GET /nexus-map/pulls `testing`); null = the server does not say,
//            and an update still on the dev site counts as testing instead
export function buildModel({ map, nav = [], rail = [], firstGroup = '', site = [], placeOf, entries = [], whenOf = () => 0, pulls = [], stageOf = null, testing = null }) {
  const navByView = new Map(nav.filter((n) => !n.divider).map((n) => [n.view, n]));
  const moduleKeys = Object.keys(map.modules).filter((k) => k !== SHELL);
  const onMap = new Set(moduleKeys);

  // Places that fold into each module, for its pages.
  const sectionsOf = new Map();
  for (const sec of site) {
    if (sec.key === SHELL) continue;
    const home = moduleOfPlace(map, sec.key);
    if (home === SHELL) continue;
    if (!sectionsOf.has(home)) sectionsOf.set(home, []);
    sectionsOf.get(home).push({ ...sec, asPage: sec.key !== home });
  }

  // What's New's places that belong to each node - the Timeline's own filter
  // keys, so "See All in the Timeline" lands on exactly these updates.
  const placesOf = new Map();
  for (const sec of site) {
    const home = moduleOfPlace(map, sec.key);
    if (!placesOf.has(home)) placesOf.set(home, []);
    placesOf.get(home).push(sec.key);
  }

  const nodes = new Map();
  for (const key of moduleKeys) {
    const item = navByView.get(key);
    const extra = EXTRA_MODULES[key];
    const m = map.modules[key];
    const pages = pagesOf(item, sectionsOf.get(key) || []);
    // Folded-in menu items (Passwords, Workforce Analytics) are pages too.
    for (const [from, to] of Object.entries(map.folds || {})) {
      const folded = to === key ? navByView.get(from) : null;
      if (folded && !pages.some((p) => p.toLowerCase() === String(folded.label).toLowerCase())) pages.push(folded.label);
    }
    nodes.set(key, {
      key, kind: 'module',
      label: item?.label || extra?.label || key,
      icon: item?.icon || extra?.icon || null,
      svgPath: item?.svgPath || '',
      navItem: item || null,
      about: ABOUT[key] || '',
      pages, places: placesOf.get(key) || [],
      // The pages the left menu can open (a tab of the module): name -> its tab.
      subs: Object.fromEntries((item?.sub || []).filter((x) => x.subview && x.label).map((x) => [x.label, { sub: x.subview, minRole: x.minRole || '' }])),
      files: m.files, lines: m.lines, routes: m.routes, records: m.records, jobs: m.jobs || [],
    });
  }

  const groups = menuGroups(rail, firstGroup, (view) => onMap.has(view)).map((g) => ({ label: g.label, keys: g.items.map((i) => i.view) }));
  const placed = new Set(groups.flatMap((g) => g.keys));
  for (const key of moduleKeys) {
    if (placed.has(key)) continue;
    const want = EXTRA_MODULES[key]?.group || groups[groups.length - 1]?.label || 'Modules';
    let g = groups.find((x) => x.label === want);
    if (!g) { g = { label: want, keys: [] }; groups.push(g); }
    g.keys.push(key);
  }

  const systemByKey = new Map((map.systems || []).map((s) => [s.key, s]));
  const shell = map.modules[SHELL] || { files: 0, lines: 0, routes: 0, records: 0, jobs: [] };
  for (const f of FOUNDATION) {
    const runs = systemByKey.get(RUNS_ON[f.key]);
    nodes.set(f.key, {
      key: f.key, kind: 'foundation', label: f.label, icon: f.icon, about: f.about,
      count: f.count ? map.totals?.[f.count] || 0 : 0, unit: f.unit || null,
      runsOn: runs ? { name: runs.name, about: runs.about } : null,
      files: f.key === SHELL ? shell.files : 0, lines: f.key === SHELL ? shell.lines : 0,
      pages: [], jobs: [], places: f.key === SHELL ? placesOf.get(SHELL) || [] : [],
    });
  }
  // Every job, under the module that runs it, for the "Runs by Itself" panel.
  const jobsBy = [];
  for (const key of [...moduleKeys, SHELL]) {
    const jobs = map.modules[key]?.jobs || [];
    if (jobs.length) jobsBy.push({ key, label: nodes.get(key)?.label || 'Across Nexus', jobs });
  }

  const systems = (map.systems || []).filter((s) => s.kind === 'talks');
  for (const s of systems) {
    const used = (s.used || []).filter((k) => onMap.has(k));
    nodes.set(`sys:${s.key}`, {
      key: `sys:${s.key}`, kind: 'system', label: s.name, about: s.about, icon: SYSTEM_ICONS[s.key] || SYSTEM_ICON,
      used, off: !!s.off, everywhere: used.length >= EVERYWHERE_AT, pages: [], jobs: [], places: [],
    });
  }

  // Ties: module to module (weighted), module to outside system.
  const links = [];
  // What flows each way (Round 2): `ab` is what a gets from b. A map file
  // from before directions were kept says nothing, and both ways are the whole.
  const flows = new Map();
  const flow = (from, to, w, parts) => {
    if (!flows.has(from)) flows.set(from, []);
    flows.get(from).push({ key: to, w, parts });
  };
  for (const l of map.links || []) {
    if (!onMap.has(l.a) || !onMap.has(l.b)) continue;
    links.push({ a: l.a, b: l.b, w: weightOf(l), how: howWords(l), kind: 'module' });
    const ab = Array.isArray(l.ab) ? l.ab : null;
    const ba = Array.isArray(l.ba) ? l.ba : null;
    const whole = [l.screens, l.asks, l.server, l.records];
    const ga = ab || whole;
    const gb = ba || whole;
    // a gets from b: a's list "Gets From" holds b; b's "Gives To" holds a.
    if (partsWeight(ga) > 0) { flow(`get:${l.a}`, l.b, partsWeight(ga), ga); flow(`give:${l.b}`, l.a, partsWeight(ga), ga); }
    if (partsWeight(gb) > 0) { flow(`get:${l.b}`, l.a, partsWeight(gb), gb); flow(`give:${l.a}`, l.b, partsWeight(gb), gb); }
  }
  for (const list of flows.values()) list.sort((x, y) => y.w - x.w || x.key.localeCompare(y.key));
  for (const s of systems) {
    const node = nodes.get(`sys:${s.key}`);
    if (node.everywhere) continue;   // a line to every module says nothing
    for (const k of node.used) links.push({ a: k, b: node.key, w: 6, how: '', kind: 'system' });
  }
  const neighbors = new Map();
  for (const l of links) {
    for (const [from, to] of [[l.a, l.b], [l.b, l.a]]) {
      if (!neighbors.has(from)) neighbors.set(from, []);
      neighbors.get(from).push({ key: to, w: l.w, how: l.how, kind: l.kind });
    }
  }
  for (const list of neighbors.values()) list.sort((x, y) => y.w - x.w || x.key.localeCompare(y.key));

  // What changed, from the updates the page already has.
  // An update made from a pull request knows every module it touched
  // (`mapModules`, stored when What's New published it - Round 2); any other
  // sits in the one place its wording names, as before.
  const updates = new Map();
  const live = [];
  const devOnly = [];
  for (const e of entries) {
    const at = whenOf(e);
    if (!at) continue;
    const place = placeOf ? placeOf(e) : null;
    const touched = touchedKeys(e, onMap);
    const keys = touched.length ? touched : [moduleOfPlace(map, place?.sectionKey)];
    const stage = stageOf ? stageOf(e)?.key || '' : 'Production';
    const row = {
      id: e.id, title: e.title || 'Update', at, page: place?.pageLabel || '', keys,
      stage, live: stage === 'Production' || !stage, changes: mapChangesOf(e),
    };
    for (const key of keys) {
      if (!updates.has(key)) updates.set(key, []);
      updates.get(key).push(row);
    }
    if (row.live) live.push(row); else if (stage === 'Staging') devOnly.push(row);
  }
  for (const list of updates.values()) list.sort((x, y) => y.at - x.at);

  // What is being built: each open pull request under every module it touches.
  // A module this map does not have (a newer server than this site) is the shell's.
  const building = new Map();
  const open = [];
  for (const p of pulls || []) {
    const keys = Array.isArray(p.modules) ? [...new Set(p.modules.map((m) => (onMap.has(m.key) ? m.key : SHELL)))] : null;
    const row = {
      number: p.number, title: p.title || `Pull request ${p.number}`, author: p.author || '', draft: !!p.draft,
      at: Date.parse(p.openedAt) || 0, base: p.base || '', url: p.url || '',
      placed: keys !== null,
      where: (keys || []).map((k) => nodes.get(k)?.label).filter(Boolean),
    };
    open.push(row);
    for (const k of keys || []) {
      if (!building.has(k)) building.set(k, []);
      building.get(k).push(row);
    }
  }

  // Testing: merged to the dev site, not in production yet. From the server
  // when it reads GitHub; else from the updates still on the dev site.
  const tested = new Map();
  const testingRows = [];
  const place = (row, keys) => {
    testingRows.push(row);
    for (const k of keys) {
      if (!tested.has(k)) tested.set(k, []);
      tested.get(k).push(row);
    }
  };
  if (Array.isArray(testing)) {
    for (const p of testing) {
      const keys = Array.isArray(p.modules) ? [...new Set(p.modules.map((m) => (onMap.has(m.key) ? m.key : SHELL)))] : [];
      place({
        number: p.number, title: p.title || `Pull request ${p.number}`, at: Date.parse(p.mergedAt) || 0,
        url: p.url || '', placed: Array.isArray(p.modules), where: keys.map((k) => nodes.get(k)?.label).filter(Boolean),
      }, keys);
    }
  } else {
    for (const u of devOnly) place({ id: u.id, title: u.title, at: u.at, placed: true, where: u.keys.map((k) => nodes.get(k)?.label).filter(Boolean) }, u.keys);
  }
  for (const list of tested.values()) list.sort((x, y) => y.at - x.at);
  testingRows.sort((x, y) => y.at - x.at);

  // How the map changed: what each update changed in how Nexus fits together
  // (`mapChanges`, the pull request note's lines - Round 2), newest first.
  const history = [];
  const seenHistory = new Set();
  for (const list of updates.values()) {
    for (const u of list) {
      if (!u.changes.length || seenHistory.has(u.id)) continue;
      seenHistory.add(u.id);
      history.push(u);
    }
  }
  history.sort((x, y) => y.at - x.at);

  const pageCount = [...nodes.values()].reduce((n, x) => n + (x.kind === 'module' ? Math.max(1, x.pages.length) : 0), 0);

  return {
    map, nodes, groups, links, neighbors, flows, updates, live, jobsBy, building, open, tested, testing: testingRows,
    testingKnown: Array.isArray(testing), history,
    foundation: FOUNDATION.map((f) => f.key),
    systems: systems.map((s) => `sys:${s.key}`),
    totals: { ...map.totals, modules: moduleKeys.length, pages: pageCount },
  };
}

// A module's strongest ties, strongest first. Ties to modules weaker than a
// tenth of its strongest are noise (one shared helper) and are left out.
export function tiesOf(model, key, limit = 0) {
  const all = model.neighbors.get(key) || [];
  const mods = all.filter((n) => n.kind === 'module');
  const floor = mods.length ? Math.max(4, mods[0].w / 10) : 0;
  const kept = mods.filter((n) => n.w >= floor);
  return limit ? kept.slice(0, limit) : kept;
}

export function systemsOf(model, key) {
  const node = model.nodes.get(key);
  if (!node || node.kind !== 'module') return [];
  return model.systems.map((k) => model.nodes.get(k)).filter((s) => s.used.includes(key));
}

// Nothing is drawn while nothing is picked or hovered (Round 2, Neil
// 12/09/2026: a gray tangle says nothing). Kept for a caller that asks.
export function backbone() {
  return [];
}

// A module's flows, strongest first: what it GETS and from whom, and whom it
// GIVES to. A flow weaker than a twentieth of the strongest that way (one
// shared helper beside a module it is built on) is left out, as is one under
// the floor. (A tenth hid People from Tickets: Tasks is twenty times more.)
const FLOW_FLOOR = 3;
// How many lines a picked module draws each way, and how many modules See on
// the Map outlines for each it touched: the strongest, so the picture reads.
export const LINES_EACH_WAY = 6;
const NEAR_SHOWN = 4;
function kept(list) {
  const mods = (list || []).filter((f) => f.w >= FLOW_FLOOR);
  if (!mods.length) return [];
  const floor = Math.max(FLOW_FLOOR, mods[0].w / 20);
  return mods.filter((f) => f.w >= floor);
}
export function flowsOf(model, key) {
  if (!model.flows) return { gets: [], gives: [] };
  return { gets: kept(model.flows.get(`get:${key}`)), gives: kept(model.flows.get(`give:${key}`)) };
}

// What flows, in a few words: what the giver keeps ("people"), and/or parts
// of its screens. A kind under a quarter of the whole is left out, so a row
// says the main thing.
function flowKinds(giver, parts) {
  if (!parts) return { noun: '', screens: false };
  const data = parts[1] + parts[2] * 2 + parts[3];
  const screens = parts[0] * 3;
  const total = data + screens;
  if (!total) return { noun: '', screens: false };
  const noun = KEEPS[giver] || 'information';
  const hasData = data >= total / 4;
  const hasScreens = screens >= total / 4;
  return { noun: hasData || !hasScreens ? noun : '', screens: hasScreens };
}

export function flowWords(model, giver, parts) {
  const { noun, screens } = flowKinds(giver, parts);
  if (noun && screens) return `${noun}, and parts of its screens`;
  return noun || (screens ? 'parts of its screens' : '');
}

const possessive = (name) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

// One sentence for a flow: "Tickets gets people from People."
export function flowSentence(model, getter, giver, parts) {
  const g = model.nodes.get(getter)?.label || getter;
  const b = model.nodes.get(giver)?.label || giver;
  const { noun, screens } = flowKinds(giver, parts);
  if (noun && screens) return `${g} gets ${noun} from ${b}, and uses parts of its screens.`;
  if (noun) return `${g} gets ${noun} from ${b}.`;
  if (screens) return `${g} uses parts of ${possessive(b)} screens.`;
  return `${g} works with ${b}.`;
}

// The lines for a picked or hovered node, with the way things flow: `into`
// = an arrowhead at a (the node), `out` = one at b.
export function linesFor(model, key) {
  const node = model.nodes.get(key);
  if (!node) return [];
  if (node.kind === 'module') {
    const all = flowsOf(model, key);
    const gets = all.gets.slice(0, LINES_EACH_WAY);
    const gives = all.gives.slice(0, LINES_EACH_WAY);
    const by = new Map();
    for (const f of gets) by.set(f.key, { a: key, b: f.key, w: f.w, kind: 'module', into: true, out: false });
    for (const f of gives) {
      const l = by.get(f.key);
      if (l) { l.out = true; l.w += f.w; } else by.set(f.key, { a: key, b: f.key, w: f.w, kind: 'module', into: false, out: true });
    }
    // An old map file with no flows: the ties as before, no arrowheads.
    const lines = by.size || model.flows?.size ? [...by.values()] : tiesOf(model, key).map((n) => ({ a: key, b: n.key, w: n.w, kind: 'module' }));
    return [
      ...lines,
      ...systemsOf(model, key).filter((s) => !s.everywhere).map((s) => ({ a: key, b: s.key, w: 6, kind: 'system' })),
    ];
  }
  if (node.kind === 'system') return node.everywhere ? [] : node.used.map((k) => ({ a: k, b: key, w: 6, kind: 'system' }));
  return [];
}

// What most of Nexus leans on: the modules others get the most from, all
// flows weighed together. "Most of Nexus leans on People, Tasks and Tickets."
export function leansOn(model, limit = 3) {
  const rows = [...model.nodes.values()]
    .filter((n) => n.kind === 'module')
    .map((n) => ({ key: n.key, label: n.label, n: flowsOf(model, n.key).gives.reduce((sum, f) => sum + f.w, 0) }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  return rows.slice(0, limit);
}

export function leansSentence(model) {
  const top = leansOn(model, 3);
  if (!top.length) return 'Pick a module to see what it gets from the others and what it gives them.';
  return `Most of Nexus leans on ${listed(top.map((r) => r.label))}. Pick any module to see what it gets from the others and what it gives them.`;
}

const listed = (words) => (words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

// Updates in the last `days` days (0 = all), newest first.
export function recentOf(model, key, days, now = Date.now()) {
  const list = model.updates.get(key) || [];
  if (!days) return list;
  const since = now - days * DAY_MS;
  return list.filter((u) => u.at >= since);
}

// "4 updates this week" - the words under a module in Changed Lately.
export function recentWords(n, days) {
  if (!n) return '';
  const span = days === 7 ? 'this week' : days === 30 ? 'in 30 days' : days === 90 ? 'in 90 days' : '';
  return `${plural(n, 'update', 'updates')}${span ? ` ${span}` : ''}`;
}

// One sentence over the whole map for Changed Lately.
export function recentSentence(model, days, now = Date.now()) {
  const rows = [...model.nodes.values()]
    .filter((n) => n.kind === 'module' || n.key === SHELL)
    .map((n) => ({ label: n.label, n: recentOf(model, n.key, days, now).length }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  // An update that touched three modules is one update.
  const ids = new Set();
  for (const n of model.nodes.values()) for (const u of recentOf(model, n.key, days, now)) ids.add(u.id);
  const total = ids.size;
  const span = `the last ${days} days`;
  if (!total) return `Nothing was published in ${span}.`;
  const names = rows.slice(0, 3).map((r) => r.label);
  const most = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${plural(total, 'update', 'updates')} in ${span}, most in ${most}.`;
}

// Find: every word typed must be in a node's name, sentence, pages or jobs.
// Returns Map(key -> the page or job that matched, '' when the name did).
export function find(model, text) {
  const words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
  const hits = new Map();
  if (!words.length) return hits;
  for (const node of model.nodes.values()) {
    const name = `${node.label} ${node.navItem?.aka || ''}`.toLowerCase();
    const extras = [...(node.pages || []), ...(node.jobs || [])];
    // A shared part's sentence explains a word ("show this ticket"); it is not what the part is about.
    const about = node.kind === 'foundation' ? '' : node.about || '';
    const all = `${name} ${about} ${extras.join(' ')}`.toLowerCase();
    if (!words.every((w) => all.includes(w))) continue;
    const inName = words.every((w) => name.includes(w));
    const via = inName ? '' : extras.find((x) => words.some((w) => x.toLowerCase().includes(w))) || '';
    hits.set(node.key, via);
  }
  return hits;
}

// The sentence on top, in words anyone can read (Round 2, Neil 12/09/2026):
// the modules and pages, what they stand on, and the outside systems most of
// Nexus uses. Routes, records, lines and tests are in "Behind It" and under
// The Server and The Database, where they explain something.
export function sizeSentence(model, { short = false } = {}) {
  const t = model.totals;
  const head = `Nexus is ${plural(t.modules, 'module', 'modules')} with ${plural(t.pages, 'page', 'pages')}`;
  const systems = model.systems.map((k) => model.nodes.get(k)).filter((n) => n && !n.off)
    .sort((a, b) => b.used.length - a.used.length || a.label.localeCompare(b.label));
  if (short) return `${head}, connected to ${plural(systems.length, 'outside system', 'outside systems')}.`;
  const stands = model.map.server ? ', on one server and one database' : '';
  const named = systems.slice(0, 3).map((n) => n.label);
  const such = named.length ? `, such as ${listed(named)}` : '';
  return `${head}${stands}. It connects to ${plural(systems.length, 'outside system', 'outside systems')}${such}.`;
}

// The engineering size, for the foot of How to Read This Map.
export function codeSentence(model) {
  const t = model.totals;
  const lines = Math.round((t.lines || 0) / 1000) * 1000;
  return `Behind it: about ${lines.toLocaleString('en-US')} lines of code, checked by ${plural(t.tests, 'test file', 'test files')}.`;
}

// The quiet line under a node's name on the map.
export function metaLine(node) {
  if (node.kind === 'module') return node.pages.length > 1 ? plural(node.pages.length, 'page', 'pages') : '';
  if (node.kind === 'system') {
    if (node.off) return 'Off';
    if (node.everywhere) return 'Used across Nexus';
    return node.used.length ? plural(node.used.length, 'module', 'modules') : '';
  }
  if (node.unit && node.count) return plural(node.count, node.unit[0], node.unit[1]);
  return '';
}

// What a module is made of, in a sentence a person can read.
export function behindSentence(model, node) {
  const total = model.map.totals?.lines || 0;
  const lines = Math.max(100, Math.round((node.lines || 0) / 100) * 100);
  const share = total ? Math.round((node.lines / total) * 100) : 0;
  const size = `${node.label} is ${plural(node.files, 'file', 'files')} and about ${lines.toLocaleString('en-US')} lines of code${share >= 1 ? `, ${share}% of Nexus` : ''}.`;
  if (node.kind !== 'module') return size;
  const parts = [];
  if (node.routes) parts.push(`asks the server through ${plural(node.routes, 'route', 'routes')}`);
  if (node.records) parts.push(`keeps ${plural(node.records, 'kind of record', 'kinds of records')}`);
  if (!parts.length) return size;
  return `${size} It ${parts.join(' and ')}.`;
}

// The newest updates over the whole map, for the panel when nothing is
// picked: each once, with every module it touched.
export function latestOf(model, limit = 6) {
  const byId = new Map();
  for (const list of model.updates.values()) for (const u of list) if (!byId.has(u.id)) byId.set(u.id, u);
  return [...byId.values()]
    .map((u) => ({ ...u, key: u.keys[0], where: u.keys.map((k) => model.nodes.get(k)?.label).filter(Boolean).slice(0, 3).join(', ') }))
    .sort((a, b) => b.at - a.at).slice(0, limit);
}

// "Drawn from build 1a2b3c4 on 12/09/2026 at 1:55 PM." - where this map came from.
export function stampWords(map) {
  const id = String(map?.buildId || '');
  if (!id || id === 'dev') return 'Drawn from the code on this computer. It redraws itself every time Nexus is built.';
  const when = map.builtAt ? ` on ${formatDate(map.builtAt)} at ${formatTime(map.builtAt)}` : '';
  const branch = map.branch && !['main', 'dev'].includes(map.branch) ? ` This is a preview of ${map.branch}.` : '';
  return `Drawn from build ${id.slice(0, 7)}${when}. It redraws itself with every release.${branch}`;
}

// ── Being Built: the pull requests open on GitHub ──────────────────────────

export const builtOf = (model, key) => model.building.get(key) || [];

// "2 being built" - the words under a module in Being Built.
export const builtWords = (n) => (n ? `${Number(n).toLocaleString('en-US')} being built` : '');

// One sentence over the whole map for Being Built.
export function builtSentence(model) {
  const total = model.open.length;
  if (!total) return 'Nothing is being built right now: no pull request is open.';
  const head = `${plural(total, 'change is', 'changes are')} being built right now`;
  const rows = [...model.building]
    .map(([key, list]) => ({ label: model.nodes.get(key)?.label || '', n: list.length }))
    .filter((r) => r.label)
    .sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  if (!rows.length) return `${head}. This server cannot say yet which modules they touch.`;
  const names = rows.slice(0, 3).map((r) => r.label);
  const most = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${head}, most in ${most}. Each is a pull request open on GitHub.`;
}

// The quiet line under a pull request's title: who, when, and what it is.
export function pullLine(pull, { where = false } = {}) {
  const parts = [`#${pull.number}`];
  if (pull.author) parts.push(pull.author);
  if (pull.at) parts.push(`opened ${formatDate(pull.at)}`);
  if (pull.base === 'main') parts.push('a release to production');
  if (pull.draft) parts.push('Draft');
  if (where && pull.where.length) parts.push(pull.where.slice(0, 3).join(', '));
  return parts.join(' - ');
}

// ── Under the Hood: the server's own copy, for IT ──────────────────────────

// The detail for one node, or null when there is nothing to show.
export function hoodOf(detail, node) {
  if (!detail || !node) return null;
  if (node.kind === 'system') {
    const files = detail.systems?.[node.key.replace(/^sys:/, '')] || [];
    return files.length ? { kind: 'system', files } : null;
  }
  if (node.kind !== 'module' && node.key !== SHELL) return null;
  const m = detail.modules?.[node.key];
  if (!m) return null;
  const routes = (m.server || []).reduce((n, f) => n + (f.routes?.length || 0), 0);
  const ties = [];
  for (const [id, why] of Object.entries(detail.why || {})) {
    const [a, b] = id.split('|');
    if (a !== node.key && b !== node.key) continue;
    const lines = [...(why.screens || []), ...(why.asks || []), ...(why.server || [])];
    if (why.records?.length) lines.push(`Both use ${why.records.join(', ')}`);
    if (lines.length) ties.push({ key: a === node.key ? b : a, lines });
  }
  return { kind: 'module', ...m, routes, ties };
}

// "12 server files with 214 routes, 38 tables and 5 jobs."
export function hoodSentence(hood) {
  const parts = [`${plural(hood.server.length, 'server file', 'server files')} with ${plural(hood.routes, 'route', 'routes')}`];
  if (hood.records.length) parts.push(plural(hood.records.length, 'table', 'tables'));
  if (hood.jobs.length) parts.push(plural(hood.jobs.length, 'job', 'jobs'));
  return `${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]}.`;
}

// "Read from server build 1a2b3c4 on 12/09/2026."
export function hoodStamp(detail) {
  const id = String(detail?.buildId || '');
  if (!id || id === 'dev') return 'Read from the code on this computer.';
  return `Read from server build ${id.slice(0, 7)}${detail.builtAt ? ` on ${formatDate(detail.builtAt)}` : ''}.`;
}

// ── Changes: one view of a change from being built to live (Round 2) ───────
// Being built = a pull request open on GitHub; testing = merged to the dev
// site, not in production yet; live = an update published in production.

export const testedOf = (model, key) => model.tested?.get(key) || [];

// Live updates in the last `days` days (0 = all), newest first.
export function liveOf(model, key, days, now = Date.now()) {
  return recentOf(model, key, days, now).filter((u) => u.live);
}

export function changesOf(model, key, days, now = Date.now()) {
  return { built: builtOf(model, key).length, testing: testedOf(model, key).length, live: liveOf(model, key, days, now).length };
}

// "1 being built, 2 testing, 3 live" - the words under a module.
export function changesWords(c) {
  const parts = [];
  if (c.built) parts.push(`${c.built.toLocaleString('en-US')} being built`);
  if (c.testing) parts.push(`${c.testing.toLocaleString('en-US')} testing`);
  if (c.live) parts.push(`${c.live.toLocaleString('en-US')} live`);
  return parts.join(', ');
}

// The three counts on the strip above the map.
export function stripCounts(model, days, now = Date.now()) {
  const since = days ? now - days * DAY_MS : 0;
  return {
    built: model.open.length,
    testing: model.testing?.length || 0,
    live: (model.live || []).filter((u) => u.at >= since).length,
  };
}

// One sentence under the strip: where most of the work is.
export function changesSentence(model, days, now = Date.now()) {
  const rows = [...model.nodes.values()]
    .filter((n) => n.kind === 'module' || n.key === SHELL)
    .map((n) => { const c = changesOf(model, n.key, days, now); return { label: n.label, n: c.built + c.testing + c.live }; })
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  if (!rows.length) return 'Nothing is on its way and nothing went live in this time.';
  const top = rows.slice(0, 3).map((r) => r.label);
  return `Most of the work is in ${listed(top)}.`;
}

// "Tickets now works with Tasks." - newest changes to how Nexus fits together.
export function historyOf(model, limit = 8) {
  return (model.history || []).slice(0, limit);
}

// The modules an update touched, and the ones that get something from them
// and so may notice it (See on the Map, Round 2).
export function rippleOf(model, entryId) {
  const touched = new Set();
  let title = '';
  for (const [key, list] of model.updates) {
    const u = list.find((x) => x.id === entryId);
    if (u) { touched.add(key); title = u.title; }
  }
  if (!touched.size) return null;
  // Only the modules that lean on it most: a fifth of its strongest flow and
  // up, NEAR_SHOWN at most each - not every module with one shared helper.
  const near = new Set();
  for (const key of touched) {
    const gives = flowsOf(model, key).gives;
    const floor = gives.length ? gives[0].w / 5 : 0;
    gives.filter((f) => f.w >= floor && !touched.has(f.key)).slice(0, NEAR_SHOWN).forEach((f) => near.add(f.key));
  }
  return { title, touched, near };
}

// "map:<key>" among What's New's follows = every update that touched that
// module (Follow on the Map; changelog_reach._matches reads the same words).
export const followKey = (key) => `map:${key}`;
