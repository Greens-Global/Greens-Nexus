import { describe, it, expect } from 'vitest';
import { orderNav, railSections, KICKERS } from '../components/navOrder';
import { MAP, NAV, SITE, placeOf } from './mapFixture';
import { buildModel } from './model';
import { layoutMap, layoutWheel, wheelCurve, curve, strokeOf, radiusOf, CELL_H } from './layout';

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

// A computer draws the map as a wheel (Neil, 12/16/2026): the menu's groups
// down two arcs, what every module stands on in the middle, the outside
// systems in rows beneath. Still worked out from the width alone.
describe.each([900, 1180, 1440, 1900])('the wheel at %i wide', (width) => {
  const lay = layoutWheel(model, width);
  const cells = [...lay.cells.values()];
  const on = (at) => cells.filter((c) => c.at === at);

  it('places every node once, inside the drawing', () => {
    expect(lay.wheel).toBe(true);
    expect(cells.map((c) => c.key).sort()).toEqual([...model.nodes.keys()].sort());
    for (const c of cells) {
      expect(c.x, c.key).toBeGreaterThanOrEqual(0);
      expect(c.x + c.w, c.key).toBeLessThanOrEqual(lay.width + 0.5);
      expect(c.y + c.h, c.key).toBeLessThanOrEqual(lay.height + 0.5);
    }
  });

  it('never lays one name over another', () => {
    for (let i = 0; i < cells.length; i += 1) {
      for (let j = i + 1; j < cells.length; j += 1) expect(overlap(cells[i], cells[j]), `${cells[i].key} over ${cells[j].key}`).toBe(false);
    }
  });

  it('puts the modules on two arcs, a side each, names on the outside', () => {
    const modules = [...model.nodes.values()].filter((n) => n.kind === 'module' && !model.foundation.includes(n.key)).map((n) => n.key);
    for (const key of modules) expect(lay.cells.get(key).at, key).toBe('arc');
    const left = on('arc').filter((c) => c.side < 0); const right = on('arc').filter((c) => c.side > 0);
    expect(left.length).toBeGreaterThan(0);
    expect(right.length).toBeGreaterThan(0);
    for (const c of left) expect(c.cx).toBeLessThan(lay.center.x);
    for (const c of right) expect(c.cx).toBeGreaterThan(lay.center.x);
    // A group stays together, in the menu's order, on one side.
    for (const g of model.groups) {
      const sides = new Set(g.keys.filter((k) => lay.cells.get(k)?.at === 'arc').map((k) => lay.cells.get(k).side));
      expect(sides.size, g.label).toBeLessThanOrEqual(1);
    }
  });

  it('keeps what every module stands on in the middle and the outside systems beneath', () => {
    for (const key of model.foundation) {
      const c = lay.cells.get(key);
      expect(c.at, key).toBe('hub');
      expect(c.x).toBeGreaterThan(Math.max(...on('arc').filter((a) => a.side < 0).map((a) => a.cx)));
      expect(c.x + c.w).toBeLessThan(Math.min(...on('arc').filter((a) => a.side > 0).map((a) => a.cx)));
    }
    for (const key of model.systems) expect(lay.cells.get(key).y, key).toBeGreaterThan(lay.arcH);
  });

  it('is the same picture for the same model and width', () => {
    const again = layoutWheel(model, width);
    expect([...again.cells.values()]).toEqual(cells);
    expect(again.titles).toEqual(lay.titles);
  });

  it('draws a tie inside the wheel, never through a name', () => {
    const left = on('arc').filter((c) => c.side < 0); const right = on('arc').filter((c) => c.side > 0);
    const xs = (d) => [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[1]));
    // Two modules on one arc: a bow toward the middle.
    if (left.length > 1) {
      const d = wheelCurve(left[0], left[left.length - 1], lay);
      expect(d).toMatch(/^M [\d.]+ [\d.]+ C /);
      for (const x of xs(d)) expect(x).toBeGreaterThan(Math.min(left[0].cx, left[left.length - 1].cx));
    }
    // One on each arc: every point stays between the two arcs.
    const across = wheelCurve(left[0], right[0], lay);
    for (const x of xs(across)) { expect(x).toBeGreaterThan(left[0].cx); expect(x).toBeLessThan(right[0].cx); }
    // A module and an outside system: down to the line over the systems.
    const sys = on('below')[0];
    const down = wheelCurve(left[0], sys, lay);
    expect(down).toBe(wheelCurve(sys, left[0], lay));
    expect(down.endsWith(` ${lay.sysLine}`)).toBe(true);
    expect(wheelCurve(left[0], null, lay)).toBe('');
  });
});
