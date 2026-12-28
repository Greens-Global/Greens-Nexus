// CLAUDE.md is read in full at the start of every Claude Code session, so it
// holds only what binds every module; a module's rules are in .claude/rules
// and load with that module's files (12/28/2026). This keeps it that way.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRules } from '../../.claude/hooks/rules-for.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAIN_MAX = 60000;
// Past 40,000 characters Claude Code may hand over only the start of the file.
const RULE_MAX = 30000;

const problems = [];
const main = readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8').replace(/\r\n/g, '\n');
if (main.length > MAIN_MAX) {
  problems.push(`CLAUDE.md is ${main.length} characters (most: ${MAIN_MAX}). Move a module's rule to its file in .claude/rules.`);
}
const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n');
const listed = new Set([...main.matchAll(/^- `([\w-]+\.md)` - /gm)].map((m) => m[1]));
const rules = readRules();
for (const { file, text, paths, tests } of rules) {
  const name = `.claude/rules/${file}`;
  if (text.length > RULE_MAX) problems.push(`${name} is ${text.length} characters (most: ${RULE_MAX}). Split it in two.`);
  if (!paths.length) problems.push(`${name} must start with a paths list, one quoted path a line.`);
  paths.forEach((p, i) => {
    if (!tracked.some((f) => tests[i].test(f))) problems.push(`${name}: "${p}" matches no file. Point it at where the code went.`);
  });
  if (!listed.delete(file)) problems.push(`${name} is not in CLAUDE.md under "Rules by module".`);
}
for (const file of listed) problems.push(`CLAUDE.md lists .claude/rules/${file}, which does not exist.`);

if (problems.length) {
  console.error(`Claude rules:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`Claude rules: ${rules.length} module files, CLAUDE.md ${main.length} characters.`);
