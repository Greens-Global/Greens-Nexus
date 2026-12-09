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
