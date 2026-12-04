import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// Dark Mode contrast pass (Neil, 12/03/2026, for Miranda - style.css "Dark Mode
// contrast pass"). Two of the five causes it fixed can creep back unseen,
// because light mode looks right either way:
//   1. A token read with a light-mode fallback - `var(--bg, #f3f4f6)` - that no
//      stylesheet defines. The fallback is then used in BOTH themes, so a
//      light page or a deep red sits in Dark Mode.
//   2. The brand as text. --wk-brand is a fill color (3.4:1 as text on the
//      dark card); text reads --wk-brand-ink.

const SRC = __dirname;
const css = fs.readFileSync(path.join(SRC, 'style.css'), 'utf8');

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (/\.(jsx?|css)$/.test(e.name) && !/\.test\./.test(e.name)) yield p;
  }
}
const files = [...walk(SRC)].map((f) => [path.relative(SRC, f), fs.readFileSync(f, 'utf8')]);

// Every custom property some stylesheet or script defines.
const defined = new Set();
for (const [, t] of files) {
  for (const m of t.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1]);
  for (const m of t.matchAll(/setProperty\(\s*['"`](--[\w-]+)/g)) defined.add(m[1]);
  for (const m of t.matchAll(/['"](--[\w-]+)['"]\s*:/g)) defined.add(m[1]);
}

describe('Dark Mode contrast', () => {
  it('every token read with a literal color fallback is defined somewhere', () => {
    const offenders = [];
    for (const [rel, t] of files) {
      for (const m of t.matchAll(/var\((--[\w-]+)\s*,\s*(#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(|white\b|black\b)/g)) {
        if (!defined.has(m[1])) offenders.push(`${rel}: ${m[1]}`);
      }
    }
    expect([...new Set(offenders)]).toEqual([]);
  });

  it('the dark block lifts text tokens and keeps solids deep', () => {
    const dark = css.slice(css.indexOf('Dark Mode contrast pass (Neil, 12/03/2026'));
    for (const tok of ['--wk-brand-ink', '--color-red', '--color-red-solid', '--bg', '--danger', '--success', '--nx-blue-ink', '--dk-red-ink']) {
      expect(dark).toMatch(new RegExp(`\\[data-theme="dark"\\][^}]*${tok}:`));
    }
    expect(css).toMatch(/:root \{\s*--wk-brand-ink: var\(--wk-brand\);/);
  });

  it('no stylesheet colors text with the brand fill', () => {
    const offenders = [];
    for (const [rel, t] of files) {
      if (!rel.endsWith('.css')) continue;
      for (const m of t.matchAll(/(?<![\w-])color:\s*var\(--(wk-brand|nx-primary)\)/g)) offenders.push(`${rel}: ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });
});
