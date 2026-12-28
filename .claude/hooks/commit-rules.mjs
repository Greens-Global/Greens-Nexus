// PreToolUse hook on the shell tools: at `git commit`, name the module rule
// files that cover what changed, so the work is checked against them. Claude
// Code loads a rule file when a file is read or edited with its own tools, but
// not when it is changed with a shell command. A reminder only: it never
// blocks a commit, and says nothing when it cannot tell.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { rulesFor } from './rules-for.mjs';

try {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const command = String(input?.tool_input?.command || '');
  if (!/\bgit\b[^\n;&|]*\scommit\b/.test(command)) process.exit(0);
  // A commit in another worktree: `cd <dir> && git commit` or `git -C <dir> commit`.
  const dir = /\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/.exec(command)?.[1]
    || /(?:^|[;&\n])\s*(?:cd|Set-Location)\s+("[^"]+"|'[^']+'|[^\s;&]+)/.exec(command)?.[1];
  const git = (cwd) => execFileSync('git', ['status', '--porcelain', '-uno', '--no-renames'], {
    cwd, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const here = input.cwd || process.cwd();
  let out;
  try { out = git(dir ? dir.replace(/^["']|["']$/g, '') : here); } catch { out = git(here); }
  const files = out.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, ''));
  const rules = rulesFor(files);
  if (rules.length) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: `Module rules that cover the changed files: ${rules.map((r) => `.claude/rules/${r}`).join(', ')}. `
          + 'Read any of these not already in context and check the change against them before pushing; fix what breaks one.',
      },
    }));
  }
} catch { /* never in the way of a commit */ }
