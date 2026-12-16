// Who built Nexus (What's New > Builders, Neil 12/16/2026): the team's share
// of the code, counted from git on the commit a server deploy ships.
//
// The API deploys run this beside the Nexus Map's detail and keep the answer
// in the server's own package (backend/builders_stats.json, never committed,
// never part of the website). The server hands it to Administrators only
// (backend/routers/builders.py). A reader that fails never fails a deploy:
// the server ships without the file and the tab says so.
//
// What is counted (rules, no AI):
//   - Code in Nexus today: `git blame` of every code file at HEAD - who wrote
//     each line still there. Lock files, generated files, the bundled PDF
//     engine and pictures are left out (NOT_CODE).
//   - Lines added / removed, commits: every non-merge commit reachable from
//     HEAD, for all time and the last 90 and 30 days.
//   - Pull requests: merged into a working branch (not the release pull
//     requests into main), by the person who opened them.
//   - Work Claude wrote (author noreply@anthropic.com) is credited to the
//     person who opened the pull request it shipped in, and kept apart as
//     `claude*` so the screen can say how much of a person's work it was.
//     Without a GitHub token it stays "Not Matched".
//
//   node frontend/scripts/builders/count.mjs [out.json]
//   (GITHUB_TOKEN + GITHUB_REPOSITORY for the pull request authors; on a
//   laptop BUILDERS_PULLS=<file> may hand in the list instead, one
//   "number<TAB>login<TAB>merge sha<TAB>base" a line)
//   Named count.mjs, not read.mjs: the map's reader runs itself when the
//   command's file is called read.mjs.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNexusMap } from '../nexus-map/read.mjs';
import { homeOf, homesOf } from '../nexus-map/homes.mjs';

export const BUILDERS_VERSION = 1;

// A git author is one of ours by any address they have committed from; the
// key is their GitHub login (backend changelog_prs.GITHUB_PEOPLE names it).
// A new developer is one more line here.
export const PEOPLE = {
  neilkadakia: ['neil@greensglobal.com', 'neil@kadakia.com', 'neilkadakia@'],
  pranshuup: ['pranshu.pandey@greensglobal.com', 'pranshu'],
  vlow2k: ['visesh.lodha@greensglobal.com', 'clutchyt04@gmail.com', '+vlow2k@users.noreply.github.com', 'visesh'],
  sagargreensglobal: ['sagar.shoundik@greensglobal.com', 'sagargreensglobal@', 'sagar'],
  ankushgg: ['ankush.narkhede@greensglobal.com', 'ankush'],
};
export const CLAUDE = 'noreply@anthropic.com';
export const NOT_MATCHED = 'claude-not-matched';
export const NOT_CODE = /(^|\/)(package-lock\.json|[^/]*\.lock|catalog\.lock\.json)$|_baseline|\.min\.|\/vendor\/|pdf-editor-app\/lib\/|\.(pdf|png|svg|jpe?g|gif|ico|webp|woff2?|ttf|otf|xlsx|docx|mp3|mp4|wasm|zip)$/i;
const DAY = 24 * 60 * 60 * 1000;
const WEEKS = 12;

export function personOf(email, name = '') {
  const e = String(email || '').toLowerCase();
  if (e === CLAUDE) return 'claude';
  for (const [login, keys] of Object.entries(PEOPLE)) {
    if (keys.some((k) => (k.includes('@') ? e === k || e.includes(k) : e.split('@')[0].includes(k)))) return login;
  }
  return `git:${e || String(name).toLowerCase()}`;
}

function git(repoRoot, args, opts = {}) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 30, ...opts });
}

// The pull requests merged so far: merge commit -> who opened it.
async function mergedPulls(repo, token) {
  if (!token || !repo) return [];
  const out = [];
  for (let page = 1; page < 100; page += 1) {
    const r = await fetch(`https://api.github.com/repos/${repo}/pulls?state=closed&per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    });
    if (!r.ok) throw new Error(`GitHub answered ${r.status} for the pull requests`);
    const rows = await r.json();
    for (const p of rows) {
      if (p.merged_at && p.merge_commit_sha) out.push({ n: p.number, login: String(p.user?.login || '').toLowerCase(), sha: p.merge_commit_sha, base: p.base?.ref || '' });
    }
    if (rows.length < 100) break;
  }
  return out.sort((a, b) => a.n - b.n);
}

// Every commit a pull request brought in, credited to its author (the first
// pull request to bring a commit in wins - a release pull request into main
// carries commits already credited to the pull request that wrote them).
export function creditPulls(repoRoot, pulls) {
  const owner = new Map();
  for (const p of pulls) {
    let parents;
    try { parents = git(repoRoot, ['rev-list', '--parents', '-n1', p.sha]).trim().split(/\s+/); } catch { continue; }
    const shas = parents.length >= 3
      ? git(repoRoot, ['rev-list', '--no-merges', `${p.sha}^1..${p.sha}^2`]).split('\n').filter(Boolean)
      : [p.sha];
    for (const s of shas) if (!owner.has(s)) owner.set(s, p.login);
  }
  return owner;
}

const blank = () => ({ added: 0, removed: 0, commits: 0, prs: 0, claudeCommits: 0, claudeAdded: 0 });

export function readLog(repoRoot, owner, now) {
  const people = new Map();
  const at = (k) => {
    if (!people.has(k)) people.set(k, { all: blank(), d90: blank(), d30: blank(), weeks: Array(WEEKS).fill(0), name: '' });
    return people.get(k);
  };
  const text = git(repoRoot, ['log', '--no-merges', '--numstat', '--format=@@%H%x09%at%x09%aN%x09%aE', 'HEAD']);
  let cur = null;
  let first = now;
  for (const line of text.split('\n')) {
    if (line.startsWith('@@')) {
      const [h, t, name, email] = line.slice(2).split('\t');
      const when = Number(t) * 1000;
      first = Math.min(first, when);
      let who = personOf(email, name);
      const claude = who === 'claude';
      if (claude) who = owner.get(h) || NOT_MATCHED;
      const p = at(who);
      if (!claude && !p.name) p.name = name;
      const age = now - when;
      const buckets = [p.all, age <= 90 * DAY ? p.d90 : null, age <= 30 * DAY ? p.d30 : null].filter(Boolean);
      const week = Math.floor(age / (7 * DAY));
      cur = { buckets, claude, week: week < WEEKS ? WEEKS - 1 - week : -1, p };
      for (const b of buckets) { b.commits += 1; if (claude) b.claudeCommits += 1; }
    } else if (cur && line.trim()) {
      const [a, d, file] = line.split('\t');
      if (a === '-' || NOT_CODE.test(file || '')) continue;
      const add = Number(a) || 0;
      for (const b of cur.buckets) { b.added += add; b.removed += Number(d) || 0; if (cur.claude) b.claudeAdded += add; }
      if (cur.week >= 0) cur.p.weeks[cur.week] += add;
    }
  }
  return { people, first };
}

function blameOne(repoRoot, file) {
  return new Promise((done) => {
    const proc = spawn('git', ['blame', '-w', '--line-porcelain', 'HEAD', '--', file], { cwd: repoRoot });
    const counts = new Map();
    let sha = '';
    let rest = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const l of lines) {
        if (/^[0-9a-f]{40} /.test(l)) sha = l.slice(0, 40);
        else if (l.startsWith('author-mail ')) {
          const key = `${sha}\t${l.slice(13, -1)}`;
          counts.set(key, (counts.get(key) || 0) + 1);
        }
      }
    });
    proc.on('close', () => done(counts));
    proc.on('error', () => done(new Map()));
  });
}

// Who wrote the code that is there today, file by file, and in which module.
export async function readToday(repoRoot, owner, homes) {
  const files = git(repoRoot, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter((f) => f && !NOT_CODE.test(f));
  const byPerson = new Map();
  const byModule = new Map();
  let total = 0;
  let next = 0;
  const work = async () => {
    while (next < files.length) {
      const file = files[next];
      next += 1;
      const counts = await blameOne(repoRoot, file);
      const home = homeOf(file, homes);
      for (const [key, n] of counts) {
        const [sha, email] = key.split('\t');
        let who = personOf(email);
        const claude = who === 'claude';
        if (claude) who = owner.get(sha) || NOT_MATCHED;
        const p = byPerson.get(who) || { lines: 0, claude: 0, modules: new Map() };
        p.lines += n;
        if (claude) p.claude += n;
        if (home) p.modules.set(home, (p.modules.get(home) || 0) + n);
        byPerson.set(who, p);
        if (home) {
          const m = byModule.get(home) || new Map();
          m.set(who, (m.get(who) || 0) + n);
          byModule.set(home, m);
        }
        total += n;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(2, cpus().length) }, work));
  return { byPerson, byModule, total, files: files.length };
}

export function pullsFromFile(text) {
  return String(text || '').split('\n').filter(Boolean).map((l) => {
    const [n, login, sha, base] = l.split('\t');
    return { n: Number(n), login: String(login || '').toLowerCase(), sha, base: base || '' };
  }).sort((a, b) => a.n - b.n);
}

export async function readBuilders({ repoRoot, repo = '', token = '', pullsText = '', now = Date.now(), homes = null } = {}) {
  const pulls = pullsText ? pullsFromFile(pullsText) : await mergedPulls(repo, token).catch((e) => { process.stderr.write(`Pull requests not read: ${e.message}\n`); return []; });
  const owner = creditPulls(repoRoot, pulls);
  const { people, first } = readLog(repoRoot, owner, now);
  for (const p of pulls) {
    if (p.base === 'main') continue;
    const row = people.get(p.login);
    if (!row) continue;
    // A pull request counts in a window by the day it was merged.
    let when = 0;
    try { when = Number(git(repoRoot, ['show', '-s', '--format=%ct', p.sha]).trim() || 0) * 1000; } catch { continue; }
    row.all.prs += 1;
    if (now - when <= 90 * DAY) row.d90.prs += 1;
    if (now - when <= 30 * DAY) row.d30.prs += 1;
  }
  const map = homes ? null : readNexusMap({ repoRoot, debug: true });
  const today = await readToday(repoRoot, owner, homes || homesOf(map));
  const keys = new Set([...people.keys(), ...today.byPerson.keys()]);
  const rows = [...keys].map((login) => {
    const p = people.get(login) || { all: blank(), d90: blank(), d30: blank(), weeks: Array(WEEKS).fill(0), name: '' };
    const t = today.byPerson.get(login) || { lines: 0, claude: 0, modules: new Map() };
    return {
      login, gitName: p.name,
      today: t.lines, todayClaude: t.claude,
      modules: [...t.modules].sort((a, b) => b[1] - a[1]).slice(0, 6),
      all: p.all, d90: p.d90, d30: p.d30, weeks: p.weeks,
    };
  }).filter((r) => r.today > 0 || r.all.commits > 0)
    .sort((a, b) => b.today - a.today || b.all.added - a.all.added);
  const modules = [...today.byModule].map(([key, m]) => ({
    key, lines: [...m.values()].reduce((s, n) => s + n, 0),
    people: [...m].sort((a, b) => b[1] - a[1]),
  })).sort((a, b) => b.lines - a.lines);
  return {
    v: BUILDERS_VERSION,
    builtAt: new Date(now).toISOString(),
    sha: git(repoRoot, ['rev-parse', 'HEAD']).trim(),
    since: new Date(first).toISOString(),
    pullsRead: pulls.length,
    totals: { today: today.total, files: today.files },
    people: rows,
    modules,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const out = process.argv[2] || resolve(repoRoot, 'backend', 'builders_stats.json');
  const shallow = git(repoRoot, ['rev-parse', '--is-shallow-repository']).trim() === 'true';
  if (shallow) {
    process.stderr.write('A shallow clone has no history to count - check out with fetch-depth: 0.\n');
    process.exit(1);
  }
  const stats = await readBuilders({
    repoRoot,
    repo: process.env.GITHUB_REPOSITORY || 'Greens-Global/Greens-Nexus',
    token: process.env.GITHUB_TOKEN || '',
    pullsText: process.env.BUILDERS_PULLS ? readFileSync(process.env.BUILDERS_PULLS, 'utf8') : '',
  });
  writeFileSync(out, `${JSON.stringify(stats)}\n`);
  process.stdout.write(`Builders: ${stats.people.length} people, ${stats.totals.today} lines today, ${stats.pullsRead} pull requests -> ${out}\n`);
}
