// Which .claude/rules files cover which paths. Read by the commit reminder
// (commit-rules.mjs), by the lint check (frontend/scripts/check-claude-rules.mjs)
// and by hand:  node .claude/hooks/rules-for.mjs backend/routers/tasks.py
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RULES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'rules');

// `**/` any folders, `**` anything, `*` anything inside one folder.
export function globToRegExp(glob) {
  const body = glob.replace(/\*\*\/|\*\*|\*|[.+?^${}()|[\]\\]/g, (m) => (
    m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : m === '*' ? '[^/]*' : `\\${m}`));
  return new RegExp(`^${body}$`);
}

export function readRules() {
  return readdirSync(RULES_DIR).filter((f) => f.endsWith('.md')).sort().map((file) => {
    const text = readFileSync(join(RULES_DIR, file), 'utf8').replace(/\r\n/g, '\n');
    const head = /^---\npaths:\n((?: {2}- "[^"\n]+"\n)+)---\n/.exec(text);
    const paths = head ? [...head[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
    return { file, text, paths, tests: paths.map(globToRegExp) };
  });
}

export function rulesFor(files, rules = readRules()) {
  const clean = files.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, ''));
  return rules.filter((r) => clean.some((f) => r.tests.some((t) => t.test(f)))).map((r) => r.file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const f of rulesFor(process.argv.slice(2))) console.log(`.claude/rules/${f}`);
}
