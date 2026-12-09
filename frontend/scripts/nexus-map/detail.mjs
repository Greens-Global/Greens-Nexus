// The server's own copy of the Nexus Map (What's New > Map > Under the Hood,
// Neil 12/09/2026): the names the public file must never carry - server
// files, routes, tables, and one example of why two modules are tied.
//
// The server's deploy runs this on the commit it ships and keeps the file
// beside the code (backend/nexus_map_detail.json, never committed, never part
// of the website). The server hands it to IT only, behind sign-in
// (backend/routers/nexus_map.py), and uses its `homes` to say which modules
// an open pull request touches. A deploy that could not draw it ships
// without it and the map says so - it never fails a deploy.
//
//   node frontend/scripts/nexus-map/detail.mjs [out.json]
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNexusMap } from './read.mjs';
import { homesOf } from './homes.mjs';

export const DETAIL_VERSION = 1;

export function buildDetail(map) {
  const d = map.debug || {};
  const modules = {};
  const at = (key) => {
    if (!modules[key]) modules[key] = { server: [], records: [], jobs: [], screens: [], folders: [], opens: [] };
    return modules[key];
  };
  for (const key of Object.keys(map.modules)) at(key);
  for (const [file, info] of Object.entries(d.serverFiles || {})) {
    at(d.serverOwner[file]).server.push({ file, lines: info.lines, routes: info.routes });
  }
  for (const m of Object.values(modules)) m.server.sort((a, b) => b.routes.length - a.routes.length || b.lines - a.lines || a.file.localeCompare(b.file));
  for (const [table, home] of Object.entries(d.recordHome || {})) at(home).records.push(table);
  for (const [key, jobs] of Object.entries(d.jobKeys || {})) at(key).jobs = jobs;
  for (const [key, top] of Object.entries(d.screenTop || {})) at(key).screens = top.map(([file, lines]) => ({ file, lines }));
  for (const [dir, home] of Object.entries(d.dirHome || {})) at(home).folders.push(dir);
  for (const [view, file] of Object.entries(d.views || {})) at(d.screenOwner[file] || homesOf(map).shell).opens.push({ view, file });
  for (const m of Object.values(modules)) { m.records.sort(); m.folders.sort(); }
  return {
    v: DETAIL_VERSION,
    buildId: map.buildId,
    builtAt: map.builtAt,
    totals: map.totals,
    modules,
    why: d.whys || {},
    systems: d.systemFiles || {},
    homes: homesOf(map),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const out = process.argv[2] || resolve(repoRoot, 'backend', 'nexus_map_detail.json');
  const map = readNexusMap({ repoRoot, debug: true, buildId: process.env.GITHUB_SHA || 'dev', branch: process.env.GITHUB_REF_NAME || '' });
  const detail = buildDetail(map);
  writeFileSync(out, `${JSON.stringify(detail)}\n`);
  const routes = Object.values(detail.modules).reduce((n, m) => n + m.server.reduce((k, f) => k + f.routes.length, 0), 0);
  process.stdout.write(`The server side of the Nexus Map: ${Object.keys(detail.modules).length} modules, ${routes} routes -> ${out}\n`);
}
