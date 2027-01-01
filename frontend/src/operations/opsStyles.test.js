// The module's look lives in class names, so a stylesheet that lost a rule
// breaks every screen while each component test still passes (12/27/2026: a
// clean-up emptied ops.css and only a picture showed it). Every `ops-` class
// the shared pieces draw with must have a rule.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (f) => readFileSync(resolve(process.cwd(), 'src', f), 'utf8');
const HOOKS = new Set(['ops-grid']);   // named for tests, no look of its own
const css = read('operations/ops.css');

describe('Operations styles', () => {
  it('has a rule for every class the shared pieces use', () => {
    const used = new Set();
    for (const f of ['views/FacilityOperations.jsx', 'operations/Headline.jsx', 'operations/OpsGrid.jsx', 'operations/OpsTabs.jsx', 'operations/ColumnsMenu.jsx',
      'operations/DashFilterBar.jsx', 'operations/OpsFilterBar.jsx', 'operations/PropertyPicker.jsx', 'operations/FacilityPicker.jsx', 'operations/Lookup.jsx', 'operations/DrillPanel.jsx']) {
      for (const [, names] of read(f).matchAll(/className=(?:"|\{`)([^"`]*)/g)) (names.match(/\bops-[a-z0-9-]+(?![\w$-]*\$)/g) || []).forEach((n) => used.add(n));
    }
    expect(used.size).toBeGreaterThan(50);
    const missing = [...used].filter((n) => !HOOKS.has(n) && !new RegExp(`\\.${n}(?![\\w-])`).test(css));
    expect(missing).toEqual([]);
  });

  it('closes every block it opens', () => {
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect((bare.match(/\{/g) || []).length).toBe((bare.match(/\}/g) || []).length);
  });
});
