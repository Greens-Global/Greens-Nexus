import { describe, it, expect } from 'vitest';
import { orderNav, railSections, KICKERS } from '../components/navOrder';
import { MAP, NAV, SITE, placeOf } from './mapFixture';
import { buildModel } from './model';
import { layoutMap, curve, strokeOf, radiusOf, CELL_H } from './layout';

// Where things sit on the Nexus Map is worked out from the width, never stored.
const rail = railSections(orderNav(NAV), KICKERS);
const model = buildModel({ map: MAP, nav: NAV, rail, firstGroup: KICKERS[0], site: SITE, placeOf });
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe.each([320, 390, 700, 960, 1180, 1500])('at %i wide', (width) => {
  const layout = layoutMap(model, width);
  const cells = [...layout.cells.values()];

  it('places every node once, inside the drawing', () => {
    expect(cells.map((c) => c.key).sort()).toEqual([...model.nodes.keys()].sort());
    for (const c of cells) {
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.x + c.w).toBeLessThanOrEqual(layout.width + 0.5);
      expect(c.y + c.h).toBeLessThanOrEqual(layout.height + 0.5);
      expect(c.h).toBe(CELL_H);
      // The circle sits inside its own cell.
      expect(c.cx - c.r).toBeGreaterThanOrEqual(c.x);
      expect(c.cy - c.r).toBeGreaterThanOrEqual(c.y);
    }
  });

  it('never lays one node, or a heading, over another', () => {
    for (let i = 0; i < cells.length; i += 1) {
      for (let j = i + 1; j < cells.length; j += 1) expect(overlap(cells[i], cells[j]), `${cells[i].key} over ${cells[j].key}`).toBe(false);
    }
    for (const t of layout.titles) {
      const box = { x: t.x, y: t.y, w: t.w, h: 24 };
      for (const c of cells) expect(overlap(box, c), `${t.label} over ${c.key}`).toBe(false);
    }
  });

  it('heads every group, the shared parts and the outside systems', () => {
    const labels = layout.titles.map((t) => t.label);
    expect(labels).toEqual(expect.arrayContaining(['My Desk', 'Work', 'Company', 'System', 'Under Every Module', 'Outside Systems']));
  });
});

describe('the shape follows the width', () => {
  it('keeps two columns on a phone so the map is never one long list', () => {
    const xs = new Set([...layoutMap(model, 360).cells.values()].map((c) => c.x));
    expect(xs.size).toBe(2);
  });

  it('stands the outside systems beside the modules only on a wide window', () => {
    expect(layoutMap(model, 1500).side).toBe(true);
    expect(layoutMap(model, 900).side).toBe(false);
    const wide = layoutMap(model, 1500);
    const sys = wide.cells.get('sys:teams');
    const mod = wide.cells.get('tasks');
    expect(sys.x).toBeGreaterThan(mod.x + mod.w);
  });

  it('is the same picture for the same model and width', () => {
    const a = layoutMap(model, 1000);
    const b = layoutMap(model, 1000);
    expect([...a.cells.values()]).toEqual([...b.cells.values()]);
    expect(layoutMap(model, 0).width).toBeGreaterThan(0);
  });
});

describe('the lines and circles', () => {
  it('draws a bigger circle for a bigger module, within the cell', () => {
    const max = 30000;
    expect(radiusOf({ kind: 'module', lines: 30000 }, max)).toBeGreaterThan(radiusOf({ kind: 'module', lines: 3000 }, max));
    expect(radiusOf({ kind: 'module', lines: 30000 }, max) * 2).toBeLessThanOrEqual(CELL_H);
    expect(radiusOf({ kind: 'system' }, max)).toBeLessThan(radiusOf({ kind: 'foundation' }, max));
  });

  it('joins two circles with a curve and bows it when one is above the other', () => {
    const a = { cx: 24, cy: 26 }; const b = { cx: 300, cy: 130 }; const under = { cx: 24, cy: 180 };
    expect(curve(a, b)).toMatch(/^M 24 26 C /);
    expect(curve(b, a)).toBe(curve(a, b));
    expect(curve(a, under)).toMatch(/C -/);        // bows out to the left
    expect(curve(a, null)).toBe('');
  });

  it('thickens a line with the tie, gently', () => {
    expect(strokeOf(100, 100)).toBeGreaterThan(strokeOf(10, 100));
    expect(strokeOf(100, 100)).toBeLessThanOrEqual(3.2);
    expect(strokeOf(0, 0)).toBe(1);
  });
});
