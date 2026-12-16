// Where everything sits on the Nexus Map (What's New > Map, Neil
// 12/09/2026). A computed layout, like the workflow builder's canvas: no
// coordinate is ever stored, the picture is worked out from the model and
// the width it has, so a new module finds its own place and a phone gets the
// same map in two columns.
//
// The shape: the left menu's groups as columns (packed like a newspaper, the
// next group under the shortest column), "Under Every Module" as a row
// beneath them, and the outside systems to the right on a wide window or
// beneath on a narrow one.
import { SHELL } from './about';

export const CELL_H = 52;
export const TITLE_H = 30;
export const GAP = 14;
export const SECTION_GAP = 26;
const MIN_CELL = 150;
const TARGET_CELL = 178;
const MAX_CELL = 216;
const WIDE = 1120;          // from here the outside systems stand beside the modules
const SIDE_COLS = 2;

export const FOUNDATION_TITLE = 'Under Every Module';
export const SYSTEMS_TITLE = 'Outside Systems';

// How many columns fit, and how wide each is. Two at least where two fit (a
// phone), so the map never becomes one long list.
function columns(width) {
  const fits = Math.max(1, Math.floor((width + GAP) / (TARGET_CELL + GAP)));
  const count = width >= 2 * MIN_CELL + GAP ? Math.max(2, fits) : 1;
  const cell = Math.min(MAX_CELL, Math.floor((width - (count - 1) * GAP) / count));
  return { count, cell };
}

// A module's circle: a bigger module, a bigger circle (by the square root, so
// the largest does not dwarf the rest).
export function radiusOf(node, maxLines) {
  if (node.kind === 'system') return 12;
  if (node.kind === 'foundation') return 16;
  const share = maxLines > 0 ? Math.sqrt(Math.max(0, node.lines) / maxLines) : 0;
  return Math.round(13 + 9 * share);
}

export function layoutMap(model, width) {
  const W = Math.max(280, Math.floor(width || 0));
  const cells = new Map();
  const titles = [];
  const maxLines = Math.max(1, ...[...model.nodes.values()].filter((n) => n.kind === 'module').map((n) => n.lines));
  const place = (key, x, y, w) => {
    const node = model.nodes.get(key);
    if (!node) return;
    const r = radiusOf(node, maxLines);
    cells.set(key, { key, x, y, w, h: CELL_H, cx: x + 24, cy: y + CELL_H / 2, r });
  };

  const side = W >= WIDE && model.systems.length > 0;
  const sideCell = 168;
  const sideW = side ? SIDE_COLS * sideCell + (SIDE_COLS - 1) * GAP : 0;
  const mainW = side ? W - sideW - SECTION_GAP * 1.5 : W;

  // The menu's groups, packed into columns.
  const { count, cell } = columns(mainW);
  const heights = new Array(count).fill(0);
  for (const group of model.groups) {
    let col = 0;
    for (let i = 1; i < count; i += 1) if (heights[i] < heights[col] - 1) col = i;
    const x = col * (cell + GAP);
    let y = heights[col] ? heights[col] + GAP : 0;
    titles.push({ label: group.label, x, y, w: cell });
    y += TITLE_H;
    for (const key of group.keys) { place(key, x, y, cell); y += CELL_H; }
    heights[col] = y;
  }
  let bottom = Math.max(0, ...heights);

  // A titled block whose nodes run across, wrapping.
  const block = (title, keys, x0, y0, blockW, per, cellW) => {
    if (!keys.length) return y0;
    titles.push({ label: title, x: x0, y: y0, w: blockW });
    let y = y0 + TITLE_H;
    keys.forEach((key, i) => {
      const c = i % per;
      if (i && c === 0) y += CELL_H;
      place(key, x0 + c * (cellW + GAP), y, cellW);
    });
    return y + CELL_H;
  };

  const foundationKeys = model.foundation.filter((k) => model.nodes.has(k));
  const f = columns(mainW);
  bottom = block(FOUNDATION_TITLE, foundationKeys, 0, bottom + SECTION_GAP, mainW, Math.min(f.count, foundationKeys.length || 1), f.cell);

  let height = bottom;
  if (side) {
    const end = block(SYSTEMS_TITLE, model.systems, W - sideW, 0, sideW, SIDE_COLS, sideCell);
    height = Math.max(height, end);
  } else {
    height = block(SYSTEMS_TITLE, model.systems, 0, bottom + SECTION_GAP, W, f.count, f.cell);
  }
  return { width: W, height: Math.ceil(height), cells, titles, side };
}

// The curve between two circles. Side by side it is a gentle S; one above
// the other it bows out so it does not run through the names between them.
export function curve(a, b) {
  if (!a || !b) return '';
  const [from, to] = a.cx <= b.cx ? [a, b] : [b, a];
  const dx = to.cx - from.cx;
  const dy = to.cy - from.cy;
  if (Math.abs(dx) < 40) {
    const bow = Math.min(64, 26 + Math.abs(dy) / 8);
    return `M ${from.cx} ${from.cy} C ${from.cx - bow} ${from.cy + dy * 0.25}, ${to.cx - bow} ${to.cy - dy * 0.25}, ${to.cx} ${to.cy}`;
  }
  const pull = Math.max(40, dx * 0.45);
  return `M ${from.cx} ${from.cy} C ${from.cx + pull} ${from.cy}, ${to.cx - pull} ${to.cy}, ${to.cx} ${to.cy}`;
}

// A line's thickness from the tie's strength, against the strongest shown.
export function strokeOf(w, max) {
  const share = max > 0 ? Math.sqrt(Math.max(0, w) / max) : 0;
  return Math.round((1 + 2.2 * share) * 10) / 10;
}

export const isShell = (key) => key === SHELL;

// ── The wheel (Neil, 12/16/2026) ────────────────────────────────────────────
// A computer draws the map as a wheel: the left menu's groups down two arcs,
// names on the outside, what every module stands on in the middle, and the
// outside systems in rows beneath. A tie is a curve INSIDE the wheel, so no
// line ever runs through a name. Still worked out from the width alone.
export const WHEEL_MIN = 760;      // narrower than this keeps the columns
const SLOT = 36;                   // one name's height on an arc
const GROUP_GAP = 0.55;            // slots between two groups
const LABEL_W = 176;
const DOT_MAX = 17;
const GUTTER = DOT_MAX + 10;       // arc to where a name starts
const ARC_T = 0.86;                // how far round the ellipse the arcs run, at most
const HUB_W = 168;
const HUB_ROW = 30;
const SYS_CELL_H = 40;

function wheelRadius(node, maxLines) {
  if (node.kind !== 'module') return 11;
  const share = maxLines > 0 ? Math.sqrt(Math.max(0, node.lines) / maxLines) : 0;
  return Math.round(10 + (DOT_MAX - 10) * share);
}

// The groups split in two, in the menu's own order, as evenly as they go.
function halves(groups) {
  const size = (g) => g.keys.length + 1;
  const total = groups.reduce((n, g) => n + size(g), 0);
  let best = 1; let bestGap = Infinity; let run = 0;
  for (let i = 0; i < groups.length - 1; i += 1) {
    run += size(groups[i]);
    const gap = Math.abs(total - 2 * run);
    if (gap < bestGap) { bestGap = gap; best = i + 1; }
  }
  return groups.length < 2 ? [groups, []] : [groups.slice(0, best), groups.slice(best)];
}
const slotsOf = (gs) => gs.reduce((n, g) => n + g.keys.length + 1, 0) + Math.max(0, gs.length - 1) * GROUP_GAP;

export function layoutWheel(model, width) {
  const W = Math.floor(width || 0);
  const groups = model.groups.filter((g) => g.keys.some((k) => model.nodes.has(k)));
  const [left, right] = halves(groups);
  const maxLines = Math.max(1, ...[...model.nodes.values()].filter((n) => n.kind === 'module').map((n) => n.lines));
  const cells = new Map();
  const titles = [];

  const rows = Math.max(slotsOf(left), slotsOf(right), 8);
  const arcH = rows * SLOT;
  const rx = Math.max(170, Math.min(380, (W - 2 * (LABEL_W + GUTTER) - 8) / 2));
  // A narrow wheel runs less far round, so the arcs' ends never close on the
  // list in the middle.
  const arcT = Math.min(ARC_T, Math.sqrt(Math.max(0.2, 1 - (148 / rx) ** 2)));
  const ry = arcH / 2 / arcT;
  const cx = Math.round(W / 2);
  const cy = Math.round(arcH / 2) + 6;
  const arcX = (y, side) => {
    const t = Math.max(-0.98, Math.min(0.98, (y - cy) / ry));
    return cx + side * rx * Math.sqrt(1 - t * t);
  };

  const rings = [];
  const arc = (gs, side) => {
    // Each side is centered on the wheel's middle, whatever its length.
    let slot = (rows - slotsOf(gs)) / 2;
    gs.forEach((g, gi) => {
      if (gi) slot += GROUP_GAP;
      // The rim the group's circles sit on: one hairline along the ellipse.
      const y0 = (slot + 1) * SLOT + 6 + 4; const y1 = (slot + 1 + g.keys.length) * SLOT + 6 - 4;
      const pts = [];
      for (let y = y0; y <= y1 + 0.5; y += (y1 - y0) / 14) pts.push(`${Math.round(arcX(y, side) * 10) / 10} ${Math.round(y * 10) / 10}`);
      rings.push(`M ${pts.join(' L ')}`);
      const ty = slot * SLOT + 6;
      const tx = arcX(ty + SLOT / 2, side);
      titles.push({
        label: g.label, plain: true, side,
        x: side < 0 ? tx - GUTTER - LABEL_W : tx + GUTTER, y: ty + 6, w: LABEL_W,
      });
      slot += 1;
      for (const key of g.keys) {
        const node = model.nodes.get(key);
        if (!node) continue;
        const y = slot * SLOT + 6;
        const ax = arcX(y + SLOT / 2, side);
        const r = wheelRadius(node, maxLines);
        const x = side < 0 ? ax - GUTTER - LABEL_W : ax - DOT_MAX - 2;
        cells.set(key, { key, x, y, w: LABEL_W + GUTTER + DOT_MAX + 2, h: SLOT, cx: ax, cy: y + SLOT / 2, r, side, at: 'arc', dotX: ax - x - r });
        slot += 1;
      }
    });
  };
  arc(left, -1);
  arc(right, 1);

  // What every module stands on: a short list in the middle of the wheel.
  const hubKeys = model.foundation.filter((k) => model.nodes.has(k));
  const hubH = hubKeys.length * HUB_ROW;
  const hubX = cx - HUB_W / 2;
  const hubY = cy - hubH / 2 + 10;
  if (hubKeys.length) titles.push({ label: FOUNDATION_TITLE, plain: true, side: 0, x: hubX - 20, y: hubY - 30, w: HUB_W + 40 });
  hubKeys.forEach((key, i) => {
    const y = hubY + i * HUB_ROW;
    cells.set(key, { key, x: hubX, y, w: HUB_W, h: HUB_ROW, cx: hubX + 20, cy: y + HUB_ROW / 2, r: 10, side: 0, at: 'hub', dotX: 10 });
  });
  const hub = { x: hubX - 14, y: hubY - 34, w: HUB_W + 28, h: hubH + 44, cx, cy };

  // The outside systems: rows under the wheel, centered.
  let bottom = arcH + 12;
  const gate = { x: cx, y: bottom + 4 };
  const sys = model.systems.filter((k) => model.nodes.has(k));
  if (sys.length) {
    const per = Math.max(2, Math.min(sys.length, Math.floor((W + GAP) / (150 + GAP)), 8));
    const cell = Math.min(168, Math.floor((W - (per - 1) * GAP) / per));
    const rowW = per * cell + (per - 1) * GAP;
    const x0 = Math.round((W - rowW) / 2);
    const ty = bottom + 20;
    titles.push({ label: SYSTEMS_TITLE, x: x0, y: ty, w: rowW });
    let y = ty + TITLE_H;
    sys.forEach((key, i) => {
      const c = i % per;
      if (i && c === 0) y += SYS_CELL_H;
      const x = x0 + c * (cell + GAP);
      cells.set(key, { key, x, y, w: cell, h: SYS_CELL_H, cx: x + 20, cy: y + SYS_CELL_H / 2, r: 10, side: 0, at: 'below', dotX: 10 });
    });
    bottom = y + SYS_CELL_H;
  }
  return { wheel: true, width: W, height: Math.ceil(bottom + 4), cells, titles, rings, center: { x: cx, y: cy }, rx, ry, hub, gate, arcH, sysLine: arcH + 12 + 20 + 24 };
}

// A tie inside the wheel. Two modules on one arc: a bow toward the middle.
// One on each arc: a sweep over or under the list in the middle. A module
// and an outside system: down through the gap at the foot of the wheel.
export function wheelCurve(a, b, lay) {
  if (!a || !b || !lay?.wheel) return '';
  const { center, rx, hub, gate, arcH } = lay;
  const r1 = (n) => Math.round(n * 10) / 10;
  // Where a tie meets a circle: on its inner side, a little toward the
  // other end, so several ties at one module fan out instead of piling up.
  const edge = (c, toward, other) => {
    const lean = Math.max(-0.75, Math.min(0.75, ((other.cy - c.cy) / arcH) * 2.4));
    return { x: r1(c.cx + toward * (c.r + 3)), y: r1(c.cy + lean * c.r) };
  };
  if (a.at === 'arc' && b.at === 'arc') {
    if (a.side === b.side) {
      const inward = -a.side;
      const p0 = edge(a, inward, b); const p3 = edge(b, inward, a);
      const dy = Math.abs(p3.y - p0.y);
      const reach = Math.min(30 + dy * 0.4, Math.max(36, rx - hub.w / 2 - 40));
      const x = r1((inward > 0 ? Math.max(p0.x, p3.x) : Math.min(p0.x, p3.x)) + inward * reach);
      return `M ${p0.x} ${p0.y} C ${x} ${p0.y}, ${x} ${p3.y}, ${p3.x} ${p3.y}`;
    }
    // Over or under the list in the middle, whichever is nearer: the pull is
    // set so the middle of the curve clears it.
    const p0 = edge(a, -a.side, b); const p3 = edge(b, -b.side, a);
    const mid = (p0.y + p3.y) / 2;
    const over = mid < center.y;
    // Ties between the far ends of the arcs pass further out than ties
    // between the middle ones: a ribbon, not a knot.
    const spread = Math.min(70, Math.abs(mid - center.y) * 0.3 + Math.abs(p0.y - p3.y) * 0.04);
    const clear = over ? hub.y - 16 - spread : hub.y + hub.h + 16 + spread;
    const yr = r1((clear * 8 - (p0.y + p3.y)) / 6);
    const k = Math.min(rx - 30, Math.max(rx * 0.4, hub.w / 2 + 46));
    return `M ${p0.x} ${p0.y} C ${r1(center.x + a.side * k)} ${yr}, ${r1(center.x + b.side * k)} ${yr}, ${p3.x} ${p3.y}`;
  }
  const [m, s] = a.at === 'arc' ? [a, b] : [b, a];
  if (m.at !== 'arc' || s.at !== 'below') return '';
  // Down the module's own side of the middle list and out through the foot
  // of the wheel, to the hairline over the outside systems - which system is
  // said by lighting it, not by a line through its neighbors' names.
  const p0 = edge(m, -m.side, { cy: m.cy + arcH / 3 });
  const gx = r1(gate.x + m.side * (hub.w / 2 + 30));
  const gy = lay.sysLine;
  const drop = Math.max(40, (gy - p0.y) * 0.55);
  return `M ${p0.x} ${p0.y} C ${gx} ${p0.y}, ${gx} ${r1(gy - drop)}, ${gx} ${gy}`;
}
