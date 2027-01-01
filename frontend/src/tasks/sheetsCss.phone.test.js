import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');

// The phone rules behind the sheet / bottom-bar pass. jsdom does not apply
// media queries, so these pin the rules themselves.

const block = (re) => {
  const m = css.match(re);
  return m ? m[0] : '';
};

describe('phone CSS for sheets and the floating bar', () => {
  it('the generic bottom-sheet dialog rules skip .nx-sheet and .guided-tour', () => {
    const rules = css.split('\n').filter((l) => l.trim().startsWith('[role="dialog"]'));
    expect(rules.length).toBeGreaterThanOrEqual(3);
    rules.forEach((l) => {
      expect(l).toContain(':not(.nx-sheet)');
      expect(l).toContain(':not(.guided-tour)');
    });
  });

  it('reserves room for the bottom nav only when the nav (or a round + button) is there', () => {
    expect(css).toMatch(/\.mobile-nav ~ \.main-content,\s*\.main-content:has\(\.fab\),\s*body:has\(\.tc-capsule\) \.main-content \{ padding-bottom: calc\(64px \+ env\(safe-area-inset-bottom\)\); \}/);
    expect(css).not.toMatch(/^\s*\.main-content \{ padding-bottom: calc\(64px/m);
  });

  // 01/01/2027: the Time Clock capsule stood on the last two bottom tabs, and
  // on the home bar of an installed iPhone app.
  it('stacks the bottom edge: the tabs, the clock capsule, then whatever floats', () => {
    expect(css).toMatch(/body:has\(\.mobile-nav\) \{ --nx-nav-h: 60px; \}/);
    const read = (f) => fs.readFileSync(path.resolve(__dirname, f), 'utf8');
    expect(read('../components/TimeclockWidget.jsx')).toContain("calc(18px + env(safe-area-inset-bottom, 0px) + var(--nx-nav-h, 0px))");
    for (const f of ['MobileTaskBar.jsx', 'BulkActionBar.jsx', 'components.jsx']) {
      expect(read(f)).toContain("calc(64px + env(safe-area-inset-bottom) + 18px + var(--nx-float-lift, 0px))");
    }
  });

  it('.nx-gutter leaves the bottom padding to the page body', () => {
    const rules = css.split('\n').filter((l) => /^\s*\.nx-gutter\b/.test(l));
    expect(rules.length).toBeGreaterThan(0);
    rules.forEach((l) => {
      expect(l).not.toMatch(/padding:\s*8px 0/);
      expect(l).not.toMatch(/padding-bottom/);
    });
  });

  it('the rich-text editor is 16px on phones (no iOS focus zoom)', () => {
    // The rule may carry a `type-ok` note for the type scale guard (lib/typeScale.js).
    const phone = block(/@media \(max-width: 640px\) \{\s*\.nx-rich \.ProseMirror \{ font-size: 16px; \}(?:\s*\/\*[^*]*\*\/)?\s*\}/);
    expect(phone).not.toBe('');
  });
});
