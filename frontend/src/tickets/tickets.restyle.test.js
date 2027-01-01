import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// The ticket screens on the 11/17/2026 design rule (Neil): hierarchy from type
// and hairlines, a state as words in the row's own line. This reads the source
// of every ticket screen, so a banned look cannot come back in a new file.
const here = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(here).filter((f) => /\.(jsx|js|css)$/.test(f) && !/\.test\./.test(f));
const read = (f) => readFileSync(join(here, f), 'utf8');
// The whose-move rules in the app's stylesheet belong to these screens too.
const sheet = readFileSync(join(here, '..', 'style.css'), 'utf8');
const moveCss = sheet.slice(sheet.indexOf('Tickets: whose move'));
const moveRules = moveCss.split('}').filter((r) => /\.tk-(move|report)/.test(r.split('{')[0] || ''));

describe('the ticket screens carry nothing the 11/17 rule bans', () => {
  it('finds the screens it is meant to read', () => {
    expect(sources).toEqual(expect.arrayContaining(['TicketsView.jsx', 'TicketDrawer.jsx', 'MoveList.jsx', 'TicketReports.jsx']));
    expect(moveRules.length).toBeGreaterThan(10);
  });

  // Names the files, never prints them: a failure should fit on a screen.
  const offenders = (re) => sources.filter((f) => re.test(read(f)));

  it('has no capitals in the Help Center\'s ticket table either', () => {
    expect(readFileSync(join(here, '..', 'views', 'Support.jsx'), 'utf8')).not.toMatch(/textTransform:\s*['"]uppercase['"]/);
  });

  it('has no uppercase eyebrow', () => {
    expect(offenders(/textTransform:\s*['"]uppercase['"]|text-transform:\s*uppercase/)).toEqual([]);
    expect(moveRules.filter((r) => /text-transform:\s*uppercase/.test(r))).toEqual([]);
  });

  it('has no colored bar down the side or across the top of a row, card or section', () => {
    expect(offenders(/border(Left|Top):\s*`[2-9]px solid \$\{/)).toEqual([]);
    expect(moveRules.filter((r) => /border-(left|top):\s*[2-9]px solid/.test(r))).toEqual([]);
  });

  it('draws the whose-move list and Reports with no box, tint or pill of their own', () => {
    for (const r of moveRules) {
      const [sel, body = ''] = r.split('{');
      // Buttons stay buttons; the unread dot is a dot.
      if (/btn|button|dot|face|key|kbd|:focus|:hover|week/.test(sel)) continue;
      expect(body, sel.trim()).not.toMatch(/border-radius:\s*999/);
      expect(body, sel.trim()).not.toMatch(/box-shadow:/);
    }
  });
});
