import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Round 4 (Neil, 12/28/2026), the pieces that are styles: the Time Sheet grid
// fits a laptop without hiding its last column, the Time Off pages are one
// switch (no side menu, no colored bar), and a phone has no sheet under Time.
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

describe('the Time Sheet grid fits', () => {
  const css = src('style.css');
  it('may shrink to its content, and tightens its cells only where space is short', () => {
    expect(css).toContain('.ts-grid { width: 100%; min-width: 976px;');
    expect(css).toContain('.ts-grid-wrap { overflow-x: auto; overflow-y: hidden; border: 1px solid var(--wk-line2); border-radius: 10px; background: var(--card); container-type: inline-size; }');
    expect(css).toContain('@container (max-width: 1109px) { .ts-grid th, .ts-grid td { padding-left: 7px; padding-right: 7px; } }');
    expect(css).toContain('@container (max-width: 1037px) { .ts-grid th, .ts-grid td { padding-left: 4px; padding-right: 4px; } }');
  });

  it('the tighter cells come AFTER the grid\'s own cell rule, or they would never apply', () => {
    expect(css.indexOf('@container (max-width: 1109px) { .ts-grid th')).toBeGreaterThan(css.indexOf('.ts-grid td { padding: 7px 10px;'));
  });
});

describe('Time Off pages are one switch', () => {
  const theme = src('components/tobTheme.js');
  it('a row on the first line, not a side column with a colored bar on the lit item', () => {
    expect(theme).toContain('.tob-shell { display:block; }');
    expect(theme).toContain('.tob-rail { display:inline-flex; flex-direction:row;');
    expect(theme).not.toContain('.tob-rail button[aria-selected="true"]::before');
    expect(theme).not.toContain('grid-template-columns: 172px 1fr');
  });

  it('on the sheet the queue and the register are sections, not boxes, and nothing scrolls inside the page', () => {
    expect(theme).toContain('.ta-sheet .tob-queue, .ta-sheet .tob-ledger { border:0; border-radius:0; background:none; max-height:none; overflow:visible; }');
  });
});

describe('the sheet under Time', () => {
  it('is for the pages that are rows; on a phone Time Off keeps its cards on the page', () => {
    const time = src('components/TimeAdmin.jsx');
    expect(time).toContain("<div className={view === 'payroll' ? undefined : view === 'timeoff' ? 'nx-sheet ta-sheet has-cards' : 'nx-sheet ta-sheet'}>");
    expect(src('style.css')).toContain('.nx-sheet.ta-sheet.has-cards { background: none; box-shadow: none; padding: 0; border-radius: 0; }');
    // No page under Time repeats its tab's name as a title.
    for (const title of ['<h2>Action Log</h2>', '<h2>Invoices</h2>', '<h2>Extra Time</h2>']) expect(time).not.toContain(title);
  });
});
