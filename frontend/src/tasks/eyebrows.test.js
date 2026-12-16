import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// The 11/17/2026 look rule (Neil): no uppercase eyebrows - a small heading is
// its words in Title Case, set apart by weight. These are the Tasks headings
// that moved over: the Filters and Date menus, "People" in My Tasks' person
// menu and "Archived Projects" on Projects. Reads the source, so the capitals
// cannot come back into these files unseen.
const here = dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(join(here, f), 'utf8');

describe('small headings in the Tasks lists are Title Case words, not capitals', () => {
  for (const f of ['productivity.jsx', 'MyTasksView.jsx', 'ProjectsView.jsx']) {
    it(`${f} has no uppercase heading`, () => {
      expect(read(f)).not.toMatch(/textTransform:\s*['"]uppercase['"]/);
    });
  }

  it('keeps the words themselves', () => {
    expect(read('productivity.jsx')).toMatch(/<div style=\{groupHead\}>Status<\/div>/);
    expect(read('productivity.jsx')).toMatch(/<span style=\{groupHead\}>Custom Range<\/span>/);
    expect(read('MyTasksView.jsx')).toMatch(/>People<\/div>/);
    expect(read('ProjectsView.jsx')).toMatch(/\n\s+Archived Projects\n/);
  });
});
