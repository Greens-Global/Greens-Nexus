# Review Screenshots

Neil, 12/11/2026: "I like these screenshot styles ... when you produce
screenshots going forward make them like this." This is how a change is
shown to Neil (or any reviewer) to check before it merges.

## The style

- **A pair for every surface that changed:** BEFORE (the current `dev`) and
  AFTER (the branch), the same data, the same window size, side by side in
  the file names (`1-list-before.png`, `2-list-after.png`, `3-sheet-before.png`,
  `4-sheet-after.png`).
- **Real app, real-looking data:** the real components in a real browser
  (Playwright's Chromium), 1440 px wide, `deviceScaleFactor: 2` - never a
  mockup. The data follows PRODUCTION's shape (Neil, 12/11/2026 and
  12/13/2026: read production, SELECT only, whenever local or dev cannot
  show the real case - counts, types, how a screen is really used) with
  made-up names on people, never a real person's pay or private record.
- **Proposals too (Neil, 12/13/2026):** before anything is built, the plan
  goes out with this same pair - BEFORE the live screen, AFTER the proposed
  one on the branch - so a decision is made on pictures, not words.
- **Numbered marks:** each change gets a rounded outline with a faint tint
  and a numbered circle at its top-left corner. RED (`#dc2626`) on BEFORE
  marks what goes or changes; GREEN (`#16a34a`) on AFTER marks what took
  its place. The same number means the same change on both pictures where
  it can.
- **A key on every picture:** a white box with a colored border titled
  "BEFORE - what changes (red)" / "AFTER - what replaced it (green)" and one
  plain sentence per number. On a page it sits above the page; on a sheet
  or popup it goes INSIDE the sheet, under its content, so the dimmed page
  behind never hides it.
- **Check them before sending:** look at every picture first; a mark that
  missed its target or a key that is cut off is fixed and shot again.
- Send them together, with one line saying red is before and green is after.

## How

The "before" tree is a git worktree on `origin/dev` (node_modules linked);
each tree runs a small Vite page that mounts the screen with mocked `api`
calls, outside the repo (never committed). Then, in the Playwright script:

```js
const MARK = `
window.__mark = (els, n, color) => {
  els = els.filter(Boolean); if (!els.length) return false;
  const r = els.map((e) => e.getBoundingClientRect()).reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) }));
  const pad = 4, box = document.createElement('div');
  Object.assign(box.style, { position: 'absolute', left: (r.left + scrollX - pad) + 'px', top: (r.top + scrollY - pad) + 'px', width: (r.right - r.left + 2 * pad) + 'px', height: (r.bottom - r.top + 2 * pad) + 'px',
    border: '3px solid ' + color, borderRadius: '8px', background: color + '14', zIndex: 99999, pointerEvents: 'none', boxSizing: 'border-box' });
  const tag = document.createElement('div'); tag.textContent = n;
  Object.assign(tag.style, { position: 'absolute', left: '-14px', top: '-14px', width: '26px', height: '26px', borderRadius: '13px', background: color, color: '#fff', font: '700 14px Inter, sans-serif', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 1px 4px rgba(0,0,0,.3)' });
  box.appendChild(tag); document.body.appendChild(box); return true;
};
window.__legend = (title, items, color, into) => {
  const d = document.createElement('div');
  Object.assign(d.style, { margin: '12px 24px 4px', padding: '12px 16px', border: '2px solid ' + color, borderRadius: '10px', background: '#fff', font: '13px/1.6 Inter, sans-serif', color: '#111', maxWidth: '1352px' });
  d.innerHTML = '<div style="font-weight:700;font-size:15px;margin-bottom:4px;color:' + color + '">' + title + '</div>' + items.map((t, i) => '<div><span style="display:inline-flex;width:20px;height:20px;border-radius:10px;background:' + color + ';color:#fff;font-weight:700;font-size:12px;align-items:center;justify-content:center;margin-right:8px">' + (i + 1) + '</span>' + t + '</div>').join('');
  if (into) { d.style.margin = '20px 0 0'; into.appendChild(d); } else document.body.insertBefore(d, document.body.firstChild);
};`;
// after page.goto(...): await page.addScriptTag({ content: MARK });
// await page.evaluate(() => { __legend('AFTER - what replaced it (green)', ['...'], '#16a34a'); __mark([el], 1, '#16a34a'); });
// await page.screenshot({ path, fullPage: true });   // a sheet: a fixed viewport, the key inside the sheet
```

These marks are for review pictures only. They are not a Nexus design and
never go into a screen (the 11/17 rule still holds for the product).
