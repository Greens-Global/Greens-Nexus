// The map note on a pull request (the Nexus Map, Neil 12/09/2026).
//
// CI reads the map twice - the code as it is on the base branch and as it
// would be with this pull request merged - and says, in plain words, which
// modules the pull request touches and what it changes on the map. One
// comment per pull request, rewritten in place on every push
// (.github/workflows/nexus-map-note.yml). Rules, no AI; a note that cannot be
// written never fails a check.
//
//   node frontend/scripts/nexus-map/note.mjs --before <dir> --after <dir>
//        --changed <file of paths> [--branch <head branch>] [--out note.md]
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNexusMap } from './read.mjs';
import { homesOf, touchedBy } from './homes.mjs';
import { SHELL } from './config.mjs';

export const NOTE_MARK = '<!-- nexus-map-note -->';
export const DATA_MARK = '<!-- nexus-map-data ';
// A pull request's own preview site (backend/build_preview.py DEFAULT_SUFFIX).
const PREVIEW_SUFFIX = '.greens-nexus-dev.pages.dev';
// A tie weaker than this is one shared helper, not two modules working
// together (the screen's own floor - src/nexusMap/model.js tiesOf).
export const TIE_FLOOR = 4;
export const weightOf = (l) => l.screens * 3 + l.asks + l.server * 2 + l.records;

const FALLBACK_NAMES = { [SHELL]: 'Across Nexus', 'whats-new': "What's New" };
const plural = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const listed = (words) => (words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

// The left menu's own names (Sidebar NAV), read as text: view -> label.
export function namesFrom(sidebarText) {
  const names = new Map(Object.entries(FALLBACK_NAMES));
  const start = String(sidebarText || '').indexOf('export const NAV = [');
  if (start < 0) return names;
  const block = sidebarText.slice(start, sidebarText.indexOf('\n];', start));
  for (const m of block.matchAll(/(?<![A-Za-z])view:\s*["']([\w-]+)["'][^{}\n]*?label:\s*["']([^"']+)["']/g)) names.set(m[1], m[2]);
  return names;
}

// Cloudflare Pages' address for a branch: lowercase, anything else a dash, 28 characters.
export function previewHost(branch) {
  const alias = String(branch || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28).replace(/^-+|-+$/g, '');
  return alias ? `${alias}${PREVIEW_SUFFIX}` : '';
}

// What is different on the map, one plain line each.
export function mapChanges(before, after, nameOf = (k) => k) {
  const out = [];
  const b = before?.modules || {};
  const a = after?.modules || {};
  const isModule = (k) => k !== SHELL;
  for (const k of Object.keys(a).filter(isModule)) if (!b[k]) out.push(`${nameOf(k)} is new on the map.`);
  for (const k of Object.keys(b).filter(isModule)) if (!a[k]) out.push(`${nameOf(k)} is no longer on the map.`);

  // Ties between two modules that both stay - the ones the screen would
  // list: at least the floor, and a tenth of either module's strongest tie.
  const strong = (map) => {
    const links = map?.links || [];
    const top = new Map();
    for (const l of links) for (const k of [l.a, l.b]) top.set(k, Math.max(top.get(k) || 0, weightOf(l)));
    const shown = (l) => [l.a, l.b].some((k) => weightOf(l) >= Math.max(TIE_FLOOR, top.get(k) / 10));
    return new Map(links.filter(shown).map((l) => [`${l.a}|${l.b}`, l]));
  };
  const tb = strong(before);
  const ta = strong(after);
  for (const [id, l] of ta) if (!tb.has(id) && b[l.a] && b[l.b]) out.push(`${nameOf(l.a)} now works with ${nameOf(l.b)}.`);
  for (const [id, l] of tb) if (!ta.has(id) && a[l.a] && a[l.b]) out.push(`${nameOf(l.a)} no longer works with ${nameOf(l.b)}.`);

  // Outside systems.
  const sys = (map) => new Map((map?.systems || []).filter((s) => s.kind === 'talks').map((s) => [s.key, s]));
  const sb = sys(before);
  const sa = sys(after);
  for (const [k, s] of sa) {
    if (!sb.has(k)) { out.push(`Nexus now talks to ${s.name}.`); continue; }
    const was = new Set(sb.get(k).used || []);
    const now = new Set(s.used || []);
    const gained = [...now].filter((m) => !was.has(m) && isModule(m));
    const lost = [...was].filter((m) => !now.has(m) && isModule(m));
    if (gained.length) out.push(`${listed(gained.map(nameOf))} now ${gained.length === 1 ? 'talks' : 'talk'} to ${s.name}.`);
    if (lost.length) out.push(`${listed(lost.map(nameOf))} no longer ${lost.length === 1 ? 'talks' : 'talk'} to ${s.name}.`);
  }
  for (const [k, s] of sb) if (!sa.has(k)) out.push(`Nexus no longer talks to ${s.name}.`);

  // What each module is made of.
  for (const k of Object.keys(a)) {
    if (!b[k]) continue;
    const parts = [];
    const say = (n, one, many) => { if (n) parts.push(`${plural(Math.abs(n), one, many)} ${n > 0 ? 'more' : 'fewer'}`); };
    say(a[k].routes - b[k].routes, 'route', 'routes');
    say(a[k].records - b[k].records, 'kind of record', 'kinds of records');
    if (parts.length) out.push(`${nameOf(k)}: ${listed(parts)}.`);
    const had = new Set(b[k].jobs || []);
    const has = new Set(a[k].jobs || []);
    for (const j of has) if (!had.has(j)) out.push(`A new job runs by itself in ${nameOf(k)}: ${j}.`);
    for (const j of had) if (!has.has(j)) out.push(`A job no longer runs in ${nameOf(k)}: ${j}.`);
  }
  return out;
}

// The comment, as Markdown.
export function writeNote({ before, after, changed = [], homes, homesBefore = null, names = new Map(), branch = '' }) {
  const nameOf = (k) => names.get(k) || FALLBACK_NAMES[k] || k;
  const touched = touchedBy(changed, homes, homesBefore);
  const changes = mapChanges(before, after, nameOf);
  const lines = [NOTE_MARK, '### Nexus Map', ''];
  if (touched.length) {
    const counted = touched.reduce((n, t) => n + t.files, 0);
    lines.push(`This pull request touches ${listed(touched.map((t) => `**${nameOf(t.key)}**`))} (${plural(counted, 'file', 'files')}).`);
  } else {
    lines.push('This pull request changes no screen and no server file.');
  }
  lines.push('');
  if (changes.length) {
    lines.push('What changes on the map:', '');
    for (const c of changes) lines.push(`- ${c}`);
  } else {
    lines.push('Nothing changes on the map: the same modules, connections and outside systems.');
  }
  const host = previewHost(branch);
  const first = touched.find((t) => t.key !== SHELL);
  if (host && touched.length) {
    lines.push('', `[See the map on this pull request's preview](https://${host}/whats-new?tab=map${first ? `&at=${first.key}` : ''}) once the preview has built.`);
  }
  const t = after?.totals;
  if (t) lines.push('', `<sub>With this merged: ${plural(t.modules, 'module', 'modules')}, ${plural(t.routes, 'route', 'routes')}, ${plural(t.records, 'kind of record', 'kinds of records')}, ${plural(t.jobs, 'job', 'jobs')} that run by themselves. Read from the code by rules, rewritten on every push.</sub>`);
  // The same, for What's New to read back when it publishes the update
  // (backend/nexus_map.py `map_changes_of` - Round 2, Neil 12/09/2026). A
  // comment line GitHub does not show; ">" escaped so no word can close it.
  const data = JSON.stringify({ v: 1, touched: touched.map((t) => ({ key: t.key, files: t.files })), changes }).replace(/>/g, '\\u003e');
  lines.push('', `${DATA_MARK}${data} -->`);
  return { body: `${lines.join('\n')}\n`, touched, changes };
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : '';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const afterDir = resolve(arg('after') || '.');
  const beforeDir = resolve(arg('before') || '.');
  const changed = arg('changed') ? readFileSync(arg('changed'), 'utf8').split('\n').map((s) => s.trim()).filter(Boolean) : [];
  const after = readNexusMap({ repoRoot: afterDir, debug: true });
  const before = readNexusMap({ repoRoot: beforeDir, debug: true });
  let sidebar = '';
  try { sidebar = readFileSync(join(afterDir, 'frontend', 'src', 'components', 'Sidebar.jsx'), 'utf8'); } catch { /* names fall back to keys */ }
  const note = writeNote({
    before, after, changed, homes: homesOf(after), homesBefore: homesOf(before), names: namesFrom(sidebar), branch: arg('branch'),
  });
  if (arg('out')) writeFileSync(arg('out'), note.body); else process.stdout.write(note.body);
}
