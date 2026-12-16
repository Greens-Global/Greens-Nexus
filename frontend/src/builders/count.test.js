import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { personOf, pullsFromFile, readBuilders, NOT_CODE, NOT_MATCHED } from '../../scripts/builders/count.mjs';

// What's New > Builders, the counting (Neil, 12/16/2026): a throwaway git
// repository with a person's commit, Claude's commit inside that person's
// pull request, Claude's commit in no pull request, and a lock file.
const NEIL = ['Neil Kadakia', 'neil@greensglobal.com'];
const VISESH = ['Vlow2k', 'clutchyt04@gmail.com'];
const CLAUDE = ['Claude', 'noreply@anthropic.com'];
const HOMES = { shell: 'nexus', dirs: { tasks: 'tasks', accounting: 'accounting' }, screens: {}, server: {}, families: {} };
let repo;
const git = (args, who) => execFileSync('git', args, {
  cwd: repo, encoding: 'utf8',
  env: { ...process.env, ...(who ? { GIT_AUTHOR_NAME: who[0], GIT_AUTHOR_EMAIL: who[1], GIT_COMMITTER_NAME: who[0], GIT_COMMITTER_EMAIL: who[1] } : {}) },
});
const put = (file, lines) => { mkdirSync(join(repo, file, '..'), { recursive: true }); writeFileSync(join(repo, file), `${Array.from({ length: lines }, (_, i) => `line ${file} ${i}`).join('\n')}\n`); };
const commit = (who, msg) => { git(['add', '-A']); git(['commit', '-q', '-m', msg], who); return git(['rev-parse', 'HEAD']).trim(); };

let merge;
beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'builders-'));
  git(['init', '-q', '-b', 'dev']);
  put('frontend/src/tasks/a.js', 10); put('frontend/package-lock.json', 500);
  commit(NEIL, 'start');
  git(['checkout', '-q', '-b', 'feature']);
  put('frontend/src/tasks/b.js', 6);
  commit(CLAUDE, 'claude in neil pr');
  git(['checkout', '-q', 'dev']);
  git(['merge', '-q', '--no-ff', '-m', 'Merge pull request #1', 'feature'], NEIL);
  merge = git(['rev-parse', 'HEAD']).trim();
  put('frontend/src/accounting/c.js', 4);
  commit(VISESH, 'visesh');
  put('frontend/src/accounting/d.js', 2);
  commit(CLAUDE, 'claude pushed straight');
});
afterAll(() => { rmSync(repo, { recursive: true, force: true }); });

describe('who a commit is', () => {
  it('knows each of us by every address we have committed from', () => {
    expect(personOf('neil@greensglobal.com')).toBe('neilkadakia');
    expect(personOf('neilkadakia@Neils-Mac-Studio.local')).toBe('neilkadakia');
    expect(personOf('84506750+Vlow2k@users.noreply.github.com')).toBe('vlow2k');
    expect(personOf('sagargreensglobal@Mac.lan')).toBe('sagargreensglobal');
    expect(personOf('noreply@anthropic.com')).toBe('claude');
    expect(personOf('someone@example.com')).toBe('git:someone@example.com');
  });
  it('leaves out what is not code', () => {
    expect(NOT_CODE.test('frontend/package-lock.json')).toBe(true);
    expect(NOT_CODE.test('backend/workflows/catalog.lock.json')).toBe(true);
    expect(NOT_CODE.test('frontend/public/pdf-editor-app/lib/pdf.min.js')).toBe(true);
    expect(NOT_CODE.test('frontend/src/tasks/a.js')).toBe(false);
  });
  it('reads a list of pull requests handed in', () => {
    expect(pullsFromFile('2\tNeilKadakia\tabc\tdev\n1\tx\tdef\tmain\n')).toEqual([
      { n: 1, login: 'x', sha: 'def', base: 'main' }, { n: 2, login: 'neilkadakia', sha: 'abc', base: 'dev' },
    ]);
  });
});

describe('the counts', () => {
  it('credits Claude to the pull request author and counts the code today', async () => {
    const s = await readBuilders({ repoRoot: repo, pullsText: `1\tneilkadakia\t${merge}\tdev\n`, homes: HOMES, now: Date.now() + 60000 });
    const by = Object.fromEntries(s.people.map((p) => [p.login, p]));
    expect(s.totals.today).toBe(22);                   // the lock file is not code
    expect(by.neilkadakia.today).toBe(16);
    expect(by.neilkadakia.todayClaude).toBe(6);
    expect(by.neilkadakia.all).toMatchObject({ commits: 2, added: 16, prs: 1, claudeCommits: 1, claudeAdded: 6 });
    expect(by.neilkadakia.d30.added).toBe(16);
    expect(by.vlow2k.today).toBe(4);
    expect(by[NOT_MATCHED].today).toBe(2);
    expect(by.neilkadakia.modules[0]).toEqual(['tasks', 16]);
    expect(s.modules.find((m) => m.key === 'accounting').people).toEqual([['vlow2k', 4], [NOT_MATCHED, 2]]);
    expect(s.people[0].login).toBe('neilkadakia');
  });
  it('without the pull requests, Claude stays Not Matched', async () => {
    const s = await readBuilders({ repoRoot: repo, homes: HOMES });
    const by = Object.fromEntries(s.people.map((p) => [p.login, p]));
    expect(by[NOT_MATCHED].today).toBe(8);
    expect(by.neilkadakia.today).toBe(10);
  });
});
