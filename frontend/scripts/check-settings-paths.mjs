// Settings path guard (12/05/2026). Copy that tells someone where a setting is
// ("add one in Settings > Hiring & Onboarding") must name a subject Settings
// really has. Subjects were renamed and merged four times in 2026 and the
// directions were left behind: "Settings > Hiring", "Settings > Access",
// "Settings > Time Clock" all pointed at places that no longer exist.
// Runs with `npm run lint`, which CI runs on every PR.
//
// The subjects are read from views/AdminConsole.jsx (SUBJECTS), so renaming
// one there fails every direction that still uses the old name. The first
// name after "Settings >" must be a subject, or one of the screen's other two
// tabs (Tools, Logs). Comments are exempt. "Settings" that belongs to
// something else (a phone's Settings app, a module's own Settings dialog) is
// listed in OTHER_SETTINGS with what it is.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const CONSOLE = join(SRC, 'views', 'AdminConsole.jsx');

function subjects() {
  const text = readFileSync(CONSOLE, 'utf8');
  const start = text.indexOf('const SUBJECTS = [');
  const end = text.indexOf('const SUBJECT_KEYS', start);
  if (start < 0 || end < 0) throw new Error('settings path guard: SUBJECTS not found in views/AdminConsole.jsx');
  const labels = [...text.slice(start, end).matchAll(/label: '([^']+)'/g)].map(m => m[1]);
  if (labels.length < 10) throw new Error('settings path guard: could not read the subject labels');
  return labels;
}

const TABS = ['Tools', 'Logs'];
// Not the Nexus Settings screen: [the words before "Settings", the name after ">"].
const OTHER_SETTINGS = [
  ['', 'Apps'],                       // the phone's own Settings app (inventory/scan/camera.js)
  ['', 'Where Claude Code Runs'],     // the Build Mode panel's Settings
  ['AMA ', 'Bookkeepers'],            // Accounting's AMA Settings dialog
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(js|jsx|mjs)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

// Blank out every comment (line and block, JSX `{/* */}` included) while
// respecting string and template literals, so a `//` inside a URL string
// survives and the old words inside a comment are not seen. Newlines are
// kept so line numbers stay right.
function stripComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i++;
      while (i < n && text[i] !== quote) {
        if (text[i] === '\\') {
          out += text[i] + (text[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += text[i];
        i++;
      }
      out += text[i] ?? '';
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const LABELS = subjects();
const allowed = [...LABELS, ...TABS];
// "Settings > Name" or "Settings &gt; Name": the run of capitalized words (and
// "&") after the arrow is the place named.
const PATH = /Settings (?:>|&gt;) ((?:[A-Z][A-Za-z0-9]*|&amp;|&)(?: (?:[A-Z][A-Za-z0-9]*|&amp;|&))*)/g;

const hits = [];
for (const file of walk(SRC)) {
  const rel = relative(SRC, file).split(sep).join('/');
  const lines = stripComments(readFileSync(file, 'utf8')).split('\n');
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(PATH)) {
      const name = m[1].replace(/&amp;/g, '&');
      if (allowed.some(l => name === l || name.startsWith(l + ' '))) continue;
      const before = line.slice(0, m.index);
      if (OTHER_SETTINGS.some(([pre, n]) => (name === n || name.startsWith(n + ' ')) && before.endsWith(pre))) continue;
      hits.push(`  ${rel}:${idx + 1}: Settings > ${name}`);
    }
  });
}

if (hits.length) {
  console.error('settings path guard: copy names a place Settings does not have:\n' + hits.join('\n'));
  console.error('\nThe subjects are: ' + LABELS.join(', ') + ' (and the Tools and Logs tabs).');
  console.error('Use the subject\'s full name ("Settings > Hiring & Onboarding"). See frontend/scripts/check-settings-paths.mjs.');
  process.exit(1);
}
console.log('settings path guard: ok');
