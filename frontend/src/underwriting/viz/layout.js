// Underwriting graphics, laid out once. A chart is plain data (a spec from
// ./specs.js); `layoutChart(spec, width)` turns it into a display list -
// rectangles, lines, dots and text at fixed places - and TWO painters draw
// that same list: ./Chart.jsx as SVG on screen, ../package/pdfCharts.js as
// vectors in the PDF. So the picture reviewed is the picture sent.
//
// The house rules these hold to (DESIGN.md, the 11/17 look):
//   - one job a chart, one axis a chart, never a second y-scale;
//   - thin marks: a bar is 24px at most, rounded 4px at its data end and
//     square at the baseline; a line is 2px; a dot carries a surface ring;
//   - touching fills are parted by a 2px gap, never a stroke;
//   - text wears the text colors, never a series color (the one exception is
//     a figure printed inside a tall segment, in the on-fill color);
//   - a label is printed only where it fits - never clipped by its own mark;
//   - color follows the thing, not its rank: ours is always s1 (green).
//
// Colors are TOKENS here ('s1'..'s5', 's0' the neutral, 'ink', 'muted',
// 'grid', 'track', 'onfill', 'surface'); each painter owns what they are.
// Sizes are the type scale's (11 / 12 / 13).

import { minus, signedFixed } from '../../lib/numberText';
const META = 11; const LABEL = 12; const BODY = 13;
const GAP = 2;                 // the surface gap between touching fills
const ROW = 28;                // a row of a bar list
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** About how wide a string draws, in px. Errs wide, so "it fits" is safe in Inter and in Helvetica. */
export function tw(s, size = BODY, bold = false) {
  let w = 0;
  for (const ch of String(s ?? '')) {
    if (ch === ' ') w += 0.3;
    else if (".,:;'|!ilIjt".includes(ch)) w += 0.32;
    else if (ch >= '0' && ch <= '9') w += 0.62;
    else if (ch === '%' || ch === 'M' || ch === 'W' || ch === 'm' || ch === 'w') w += 0.9;
    else if (ch >= 'A' && ch <= 'Z') w += 0.7;
    else w += 0.57;
  }
  return w * size * (bold ? 1.06 : 1);
}

/** The string cut to `max` px with "..." - or as it is when it fits. */
export function clip(s, size, max, bold = false) {
  let t = String(s ?? '');
  if (tw(t, size, bold) <= max) return t;
  while (t.length > 1 && tw(`${t}...`, size, bold) > max) t = t.slice(0, -1);
  return `${t.trimEnd()}...`;
}

/** Round steps for an axis that holds lo..hi (zero kept when the data touches it). */
export function niceScale(lo, hi, n = 4) {
  let a = Math.min(lo, hi); let b = Math.max(lo, hi);
  if (!isNum(a) || !isNum(b)) { a = 0; b = 1; }
  if (a === b) { if (a === 0) b = 1; else if (a > 0) a = 0; else b = 0; }
  const raw = (b - a) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const r = raw / mag;
  const step = (r <= 1 ? 1 : r <= 2 ? 2 : r <= 2.5 ? 2.5 : r <= 5 ? 5 : 10) * mag;
  const from = Math.floor(a / step + 1e-9) * step; const to = Math.ceil(b / step - 1e-9) * step;
  const ticks = [];
  for (let k = 0; from + k * step <= to + step * 1e-6; k += 1) { const v = from + k * step; ticks.push(Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12))); }
  return { lo: from, hi: to, step, ticks };
}

/** An axis figure: short, one style an axis. */
export function tickText(kind, v) {
  if (!isNum(v)) return '';
  if (kind === 'pct') return `${Math.round(v * 100)}%`;
  if (kind === 'change') return `${signedFixed(v * 100, 0)}%`;
  if (kind === 'x') return `${Number(v.toFixed(2))}x`;
  if (kind === 'money') {
    const a = Math.abs(v); const sign = v < 0 ? '-' : '';
    if (a >= 1e6) return `${sign}$${Number((a / 1e6).toFixed(2))}M`;
    if (a >= 1e3) return `${sign}$${Number((a / 1e3).toFixed(1))}K`;
    const t = String(Number(a.toFixed(a < 10 && a % 1 ? 2 : 0)));
    return `${minus(v, t)}$${t}`;
  }
  return Number(v.toFixed(2)).toLocaleString('en-US');
}

// ── The display list ───────────────────────────────────────────────────────
const rect = (x, y, w, h, fill, o = {}) => ({ t: 'rect', x, y, w, h, fill, r: o.r ?? 0, opacity: o.opacity ?? 1 });
const line = (x1, y1, x2, y2, stroke = 'grid', o = {}) => ({ t: 'line', x1, y1, x2, y2, stroke, w: o.w ?? 1, dash: o.dash || null, opacity: o.opacity ?? 1 });
const dot = (x, y, r, fill) => ({ t: 'dot', x, y, r, fill });
const path = (pts, stroke, o = {}) => ({ t: 'path', pts, stroke, w: o.w ?? 2 });
const text = (x, y, s, o = {}) => ({ t: 'text', x, y, s: String(s ?? ''), size: o.size ?? BODY, weight: o.weight ?? 400, anchor: o.anchor || 'start', color: o.color || 'ink' });

/** A legend: marks and names in the order given, wrapped to the width. */
function legend(entries, x0, y0, W) {
  const out = []; let x = x0; let y = y0;
  for (const e of entries) {
    const label = e.value ? `${e.label}  ` : e.label;
    const w = 16 + tw(label, LABEL) + (e.value ? tw(e.value, LABEL, true) : 0);
    if (x > x0 && x + w > x0 + W) { x = x0; y += 18; }
    if (e.shape === 'line') out.push(line(x, y + 7, x + 10, y + 7, e.color, { w: 2 }));
    else if (e.shape === 'dash') out.push(line(x, y + 7, x + 11, y + 7, e.color, { w: 2, dash: [4, 3] }));
    else if (e.shape === 'dot') out.push(dot(x + 5, y + 7, 4, e.color));
    else if (e.shape === 'track') out.push(rect(x, y + 4, 10, 6, e.color, { r: 3 }));
    else out.push(rect(x, y + 2, 10, 10, e.color, { r: 3 }));
    out.push(text(x + 16, y + 11, e.label, { size: LABEL, color: 'muted' }));
    if (e.value) out.push(text(x + 16 + tw(label, LABEL), y + 11, e.value, { size: LABEL, weight: 600 }));
    x += w + 18;
  }
  return { out, h: entries.length ? y - y0 + 18 : 0 };
}

const done = (height, items, hits = []) => ({ height: Math.ceil(height), items, hits });

// On a phone a name gets a line of its own above its bar: beside it, either
// the name is cut short or the bar is a sliver.
const NARROW = 460; const NAME_LINE = 18;
const stacked = (W) => W < NARROW;

// ── One whole, split into parts: the tall segmented bar ────────────────────
function segments(spec, W) {
  const items = []; const hits = []; let y = 0;
  spec.bars.forEach((bar, bi) => {
    const parts = bar.parts.filter((p) => p.value > 0);
    const total = parts.reduce((s, p) => s + p.value, 0);
    if (!parts.length) return;
    if (bi && y) y += 20;
    items.push(text(0, y + 13, bar.label, { weight: 600 }));
    if (bar.totalText) items.push(text(W, y + 13, bar.totalText, { weight: 600, anchor: 'end' }));
    y += 22;
    // Widths by value; a sliver keeps 3px so it can be seen and pointed at.
    const room = W - GAP * (parts.length - 1);
    const raw = parts.map((p) => (room * p.value) / total);
    const small = raw.map((w) => w < 3);
    const kept = raw.reduce((s, w, i) => s + (small[i] ? 0 : w), 0);
    const left = room - small.filter(Boolean).length * 3;
    const widths = raw.map((w, i) => (small[i] ? 3 : (w * left) / kept));
    let x = 0;
    parts.forEach((p, i) => {
      const w = widths[i]; const share = `${Math.round((p.value / total) * 100)}%`;
      items.push(rect(x, y, w, 28, p.color, { r: 4 }));
      if (tw(share, LABEL, true) + 14 <= w) items.push(text(x + 7, y + 18.5, share, { size: LABEL, weight: 600, color: 'onfill' }));
      hits.push({ x: x - 1, y, w: w + 2, h: 28, tip: { title: p.label, rows: [[bar.label, p.text], ['Share', share]] } });
      x += w + GAP;
    });
    y += 28 + 10;
    const lg = legend(parts.map((p) => ({ label: p.label, value: p.text, color: p.color })), 0, y, W);
    items.push(...lg.out); y += lg.h;
  });
  return done(y, items, hits);
}

// ── Ranked bars: one a row, from one baseline, the figure at the tip ───────
function hbars(spec, W) {
  const rows = spec.rows; const items = []; const hits = [];
  const max = Math.max(...rows.map((r) => r.value), 0) || 1;
  const valueW = Math.max(...rows.map((r) => tw(r.text, BODY, true))) + 12;
  // A name is read before its bar: it gets the room it needs, down to a bar 72 wide.
  const nameW = Math.max(...rows.map((r) => tw(r.label, BODY))) + 16; const besideW = Math.max(W * 0.5, W - valueW - 72);
  // Stacked only where it is needed: a half-width figure on a computer keeps its names beside the bars when they fit.
  const st = stacked(W) && nameW > besideW; const dy = st ? NAME_LINE : 0; const RH = ROW + dy;
  const labelW = st ? 0 : Math.min(besideW, nameW);
  const barW = Math.max(30, W - labelW - valueW);
  // Rows of different colors say what the colors are.
  const lg = legend(spec.legend || [], 0, 0, W);
  items.push(...lg.out);
  const top = lg.h ? lg.h + 4 : 0;
  rows.forEach((r, i) => {
    const y = top + i * RH; const w = r.value > 0 ? Math.max(2, (barW * r.value) / max) : 0;
    items.push(text(0, y + (st ? 14 : 18.5), clip(r.label, BODY, st ? W : labelW - 10), { color: r.quiet ? 'muted' : 'ink' }));
    if (w) items.push(rect(labelW, y + 7 + dy, w, 14, r.color || spec.color || 's1', { r: [0, 4, 4, 0] }));
    items.push(text(labelW + w + 8, y + 18.5 + dy, r.text, { weight: 600 }));
    hits.push({ x: 0, y, w: W, h: RH, tip: { title: r.label, rows: r.tip || [[spec.valueLabel || 'Amount', r.text]] } });
  });
  if (!st) items.unshift(line(labelW, top + 2, labelW, top + rows.length * RH - 2, 'grid'));
  return done(top + rows.length * RH, items, hits);
}

// ── A ratio a row against its own whole: the meter list ────────────────────
function meters(spec, W) {
  const rows = spec.rows; const items = []; const hits = [];
  const st = stacked(W) && Math.max(...rows.map((r) => tw(r.label, BODY))) > W * 0.4;
  const dy = st ? NAME_LINE : 0; const RH = ROW + dy;
  const labelW = st ? 0 : Math.min(W * 0.5, Math.max(...rows.map((r) => tw(r.label, BODY))) + 16);
  const valueW = Math.max(...rows.map((r) => tw(r.text, BODY, true))) + 14;
  const barW = Math.max(30, W - labelW - valueW);
  rows.forEach((r, i) => {
    const y = i * RH; const v = Math.min(1, Math.max(0, r.value || 0));
    items.push(text(0, y + (st ? 14 : 18.5), clip(r.label, BODY, st ? W : labelW - 10)));
    items.push(rect(labelW, y + 10 + dy, barW, 8, spec.color || 's1', { r: 4, opacity: 0.18 }));
    if (v > 0) items.push(rect(labelW, y + 10 + dy, Math.max(8, barW * v), 8, spec.color || 's1', { r: 4 }));
    items.push(text(W, y + 18.5 + dy, r.text, { weight: 600, anchor: 'end' }));
    hits.push({ x: 0, y, w: W, h: RH, tip: { title: r.label, rows: r.tip || [[spec.valueLabel || 'Share', r.text]] } });
  });
  return done(rows.length * RH, items, hits);
}

// ── A bridge: where one figure goes on its way to another, top to bottom ───
// step.kind: 'total' (a bar from zero), 'up' / 'down' (a change from the running figure).
function bridge(spec, W) {
  const steps = spec.steps; const items = []; const hits = [];
  let run = 0; const spans = [];
  for (const s of steps) {
    if (s.kind === 'total') { spans.push([0, s.value]); run = s.value; } else { spans.push([run, run + s.value]); run += s.value; }
  }
  const lo = Math.min(0, ...spans.flat()); const hi = Math.max(0, ...spans.flat());
  const nameW = Math.max(...steps.map((s) => tw(s.label, BODY, s.kind === 'total'))) + 16;
  const st = stacked(W) && nameW > W * 0.4; const dy = st ? NAME_LINE : 0; const RH = ROW + dy;
  const labelW = st ? 0 : Math.min(W * 0.4, nameW);
  const valueW = Math.max(...steps.map((s) => tw(s.text, BODY, true))) + 12;
  const barW = Math.max(30, W - labelW - valueW);
  const X = (v) => labelW + ((v - lo) / (hi - lo || 1)) * barW;
  if (lo < 0) items.push(line(X(0), 0, X(0), steps.length * RH, 'muted', { opacity: 0.5 }));
  steps.forEach((s, i) => {
    const y = i * RH; const [a, b] = spans[i];
    const x0 = X(Math.min(a, b)); const x1 = X(Math.max(a, b));
    const fill = s.kind === 'total' ? 's1' : s.value >= 0 ? 's2' : 's0';
    items.push(text(0, y + (st ? 14 : 18.5), clip(s.label, BODY, st ? W : labelW - 10, s.kind === 'total'), { weight: s.kind === 'total' ? 600 : 400 }));
    items.push(rect(x0, y + 7 + dy, Math.max(2, x1 - x0), 14, fill, { r: s.kind === 'total' ? (b >= 0 ? [0, 4, 4, 0] : [4, 0, 0, 4]) : 3 }));
    items.push(text(x1 + 8, y + 18.5 + dy, s.text, { weight: 600 }));
    // The running figure carried down to the next row (beside the names it would cross them).
    if (i < steps.length - 1 && !st) items.push(line(X(b), y + 21, X(b), y + ROW + 7, 'muted', { opacity: 0.55 }));
    hits.push({ x: 0, y, w: W, h: RH, tip: { title: s.label, rows: [[s.kind === 'total' ? 'Comes to' : s.value >= 0 ? 'Adds' : 'Takes away', s.text], ...(s.kind === 'total' ? [] : [['Running figure', s.after || '']].filter((r) => r[1]))] } });
  });
  const lg = spec.legend === false ? { out: [], h: 0 } : legend([
    { label: spec.totalLabel || 'A total', color: 's1' },
    steps.some((s) => s.kind !== 'total' && s.value >= 0) && { label: 'Adds to it', color: 's2' },
    steps.some((s) => s.kind !== 'total' && s.value < 0) && { label: 'Comes out of it', color: 's0' },
  ].filter(Boolean), 0, steps.length * RH + 8, W);
  items.push(...lg.out);
  return done(steps.length * RH + (lg.h ? lg.h + 8 : 0), items, hits);
}

// ── Each thing along the hold: when it starts and ends ─────────────────────
function gantt(spec, W) {
  const rows = spec.rows; const items = []; const hits = [];
  const H = Math.max(1, spec.months);
  const labelW = Math.min(W * 0.32, Math.max(...rows.map((r) => tw(r.label, BODY, true))) + 16);
  const X = (mo) => labelW + (Math.min(H, Math.max(0, mo)) / H) * (W - labelW);
  const years = Math.floor(H / 12); const every = years > 12 ? 5 : years > 6 && W < 560 ? 2 : 1;
  const top = 18; const bottom = top + rows.length * ROW;
  for (let yv = 0; yv <= years; yv += 1) {
    const x = X(yv * 12);
    items.push(line(x, top, x, bottom, 'grid'));
    if (yv % every === 0) items.push(text(x, 11, yv === 0 ? 'Close' : `Yr ${yv}`, { size: META, color: 'muted', anchor: yv === 0 ? 'start' : yv * 12 >= H ? 'end' : 'middle' }));
  }
  rows.forEach((r, i) => {
    const y = top + i * ROW;
    items.push(line(0, y, W, y, 'grid'));
    items.push(text(0, y + 18.5, clip(r.label, BODY, labelW - 10, true), { weight: 600 }));
    if (r.never) items.push(text(labelW + 8, y + 18.5, r.never, { size: LABEL, color: 'muted' }));
    else {
      const x0 = X(r.from); const x1 = Math.max(x0 + 4, X(r.to));
      items.push(rect(x0, y + 7, x1 - x0, 14, r.color || 's2', { r: 4 }));
      // The figure after the bar; before it when the marker line would run through it; nowhere when neither fits.
      const fw = r.text ? tw(r.text, LABEL) : 0; const mx = spec.marker && isNum(spec.marker.at) ? X(spec.marker.at) : null;
      const under = (a, b) => mx !== null && mx > a - 4 && mx < b + 4;
      if (r.text && x1 + 8 + fw <= W && !under(x1 + 8, x1 + 8 + fw)) items.push(text(x1 + 8, y + 18, r.text, { size: LABEL, color: 'muted' }));
      else if (r.text && x0 - 8 - fw >= labelW + 4 && !under(x0 - 8 - fw, x0 - 8)) items.push(text(x0 - 8, y + 18, r.text, { size: LABEL, color: 'muted', anchor: 'end' }));
      hits.push({ x: labelW, y, w: W - labelW, h: ROW, tip: { title: r.label, rows: r.tip || [] } });
    }
  });
  items.push(line(0, bottom, W, bottom, 'grid'));
  let h = bottom;
  if (spec.marker && isNum(spec.marker.at)) {
    const x = X(spec.marker.at);
    items.push(line(x, top, x, bottom + 6, 's1', { w: 2 }));
    items.push(text(x, bottom + 19, spec.marker.label, { size: LABEL, color: 'muted', anchor: x > W * 0.7 ? 'end' : x < labelW + 60 ? 'start' : 'middle' }));
    h = bottom + 24;
  }
  return done(h, items, hits);
}

// ── Columns by period, with one optional line and one optional mark to clear ─
function columns(spec, W) {
  const items = []; const hits = [];
  const n = spec.x.length; const bars = spec.bars || null; const ln = spec.line || null;
  const all = [...(bars ? bars.values : []), ...(ln ? ln.values : []), ...(spec.threshold ? [spec.threshold.value] : [])].filter(isNum);
  const sc = niceScale(Math.min(0, ...all), Math.max(0, ...all), 4);
  const mark = spec.threshold && isNum(spec.threshold.value) ? spec.threshold : null;
  const lg = legend(spec.legend || [
    bars && (ln || mark) && { label: bars.label, color: bars.color || 's2' },
    ln && { label: ln.label, color: ln.color || 's1', shape: 'line' },
    // The mark to clear is named in the legend: on the plot its words would sit on the columns.
    mark && { label: mark.label, color: 'ink', shape: 'dash' },
  ].filter(Boolean), 0, 0, W);
  items.push(...lg.out);
  const top = lg.h + 14; const plotH = spec.height || 180; const bottom = top + plotH;
  const axisW = Math.max(...sc.ticks.map((v) => tw(tickText(spec.tick, v), LABEL))) + 10;
  const right = ln?.endLabel ? Math.min(90, tw(ln.endLabel, LABEL, true) + 14) : 8;
  const plotW = Math.max(60, W - axisW - right);
  const Y = (v) => bottom - ((v - sc.lo) / (sc.hi - sc.lo)) * plotH;
  const band = plotW / n; const cx = (i) => axisW + band * (i + 0.5);
  for (const v of sc.ticks) {
    items.push(line(axisW, Y(v), axisW + plotW, Y(v), v === 0 ? 'muted' : 'grid', { opacity: v === 0 ? 0.55 : 1 }));
    items.push(text(axisW - 8, Y(v) + 4, tickText(spec.tick, v), { size: LABEL, color: 'muted', anchor: 'end' }));
  }
  // Period names: as many as stand side by side, the first and the last always.
  const widest = Math.max(...spec.x.map((s) => tw(s, LABEL))) + 10;
  const every = Math.max(1, Math.ceil(widest / band));
  // Counted back from the last, so the steps are even and the last is always named.
  spec.x.forEach((s, i) => {
    if ((n - 1 - i) % every === 0) items.push(text(cx(i), bottom + 16, s, { size: LABEL, color: 'muted', anchor: 'middle' }));
  });
  const bw = Math.min(24, Math.max(3, band * 0.58));
  // A figure on the caps only where every cap has room for one: all of them or none.
  const caps = !!(spec.capLabels && bars?.texts && bars.texts.every((t) => tw(t || '', META, true) + 4 <= band));
  if (bars) {
    bars.values.forEach((v, i) => {
      if (!isNum(v) || v === 0) return;
      const y0 = Y(Math.max(0, v)); const h = Math.max(1.5, Math.abs(Y(v) - Y(0)));
      const r = Math.min(4, h); const fill = bars.colors?.[i] || bars.color || 's2';
      items.push(rect(cx(i) - bw / 2, y0, bw, h, fill, { r: v >= 0 ? [r, r, 0, 0] : [0, 0, r, r] }));
      if (caps) items.push(text(cx(i), v >= 0 ? y0 - 5 : y0 + h + 12, bars.texts[i], { size: META, weight: 600, anchor: 'middle' }));
    });
  }
  if (spec.threshold && isNum(spec.threshold.value)) {
    const y = Y(spec.threshold.value);
    items.push(line(axisW, y, axisW + plotW, y, 'ink', { dash: [5, 4], opacity: 0.75 }));
  }
  if (ln) {
    const pts = ln.values.map((v, i) => (isNum(v) ? [cx(i), Y(v)] : null)).filter(Boolean);
    if (pts.length > 1) items.push(path(pts, ln.color || 's1'));
    const end = pts[pts.length - 1];
    if (end) {
      items.push(dot(end[0], end[1], 4, ln.color || 's1'));
      if (ln.endLabel) items.push(text(end[0] + 9, end[1] + 4, ln.endLabel, { size: LABEL, weight: 600 }));
    }
  }
  spec.x.forEach((s, i) => {
    hits.push({ x: axisW + band * i, y: top, w: band, h: plotH, wash: true, tip: { title: s, rows: spec.tips?.[i] || [bars && [bars.label, bars.texts?.[i]], ln && [ln.label, ln.texts?.[i]]].filter((r) => r && r[1]) } });
  });
  return done(bottom + 24, items, hits);
}

// ── Lines over the months: a crosshair finds the month ─────────────────────
function lines(spec, W) {
  const items = []; const hits = [];
  const n = spec.n; const series = spec.series;
  const vals = series.flatMap((s) => s.values).filter(isNum);
  if (spec.threshold && isNum(spec.threshold.value)) vals.push(spec.threshold.value);
  const sc = spec.domain ? { lo: spec.domain[0], hi: spec.domain[1], ticks: niceScale(spec.domain[0], spec.domain[1], 4).ticks.filter((v) => v >= spec.domain[0] && v <= spec.domain[1]) }
    : spec.fromZero === false ? niceScale(Math.min(...vals), Math.max(...vals), 4)
      : niceScale(Math.min(0, ...vals), Math.max(...vals, 0), 4);
  const lg = legend([
    ...(series.length > 1 || spec.threshold ? series.map((s) => ({ label: s.label, color: s.color, shape: 'line' })) : []),
    ...(spec.threshold ? [{ label: spec.threshold.label, color: spec.threshold.color || 's1', shape: 'dash' }] : []),
    ...(spec.bands?.length ? [{ label: spec.bandLabel || 'Construction', color: 'muted', shape: 'rect', faint: true }] : []),
  ], 0, 0, W);
  items.push(...lg.out.map((it) => (it.t === 'rect' && it.fill === 'muted' ? { ...it, opacity: 0.22 } : it)));
  const top = lg.h + 14; const plotH = spec.height || 180; const bottom = top + plotH;
  const axisW = Math.max(...sc.ticks.map((v) => tw(tickText(spec.tick, v), LABEL))) + 10;
  const ends = series.map((s) => s.endLabel || '');
  const right = ends.some(Boolean) ? Math.min(110, Math.max(...ends.map((e) => tw(e, LABEL, true))) + 16) : 8;
  const plotW = Math.max(60, W - axisW - right);
  const X = (i) => axisW + (spec.xs ? spec.xs[i] * plotW : n > 1 ? (i / (n - 1)) * plotW : plotW / 2);
  const Y = (v) => bottom - ((Math.min(sc.hi, Math.max(sc.lo, v)) - sc.lo) / (sc.hi - sc.lo || 1)) * plotH;
  for (const b of spec.bands || []) items.push(rect(X(b.from), top, Math.max(1, X(b.to) - X(b.from)), plotH, 'muted', { opacity: 0.09 }));
  for (const v of sc.ticks) {
    items.push(line(axisW, Y(v), axisW + plotW, Y(v), 'grid'));
    items.push(text(axisW - 8, Y(v) + 4, tickText(spec.tick, v), { size: LABEL, color: 'muted', anchor: 'end' }));
  }
  // Every tick where they stand side by side; else every second, every third: an even step, never a gap in the row.
  const placed = (spec.ticks || []).map((t) => {
    const x = X(t.i); const w = tw(t.label, LABEL);
    const anchor = x + w / 2 > axisW + plotW + right ? 'end' : x - w / 2 < axisW ? 'start' : 'middle';
    return { t, x, anchor, x0: anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2, w };
  });
  let stepBy = 1;
  for (; stepBy < placed.length; stepBy += 1) {
    const kept = placed.filter((_, i) => i % stepBy === 0);
    if (kept.every((k, i) => i === 0 || k.x0 >= kept[i - 1].x0 + kept[i - 1].w + 10)) break;
  }
  placed.forEach((k, i) => { if (i % stepBy === 0) items.push(text(k.x, bottom + 16, k.t.label, { size: LABEL, color: 'muted', anchor: k.anchor })); });
  if (spec.threshold && isNum(spec.threshold.value)) {
    const y = Y(spec.threshold.value);
    items.push(line(axisW, y, axisW + plotW, y, spec.threshold.color || 's1', { w: 2, dash: [5, 4] }));
  }
  const endYs = [];
  series.forEach((s) => {
    let run = [];
    const flush = () => { if (run.length > 1) items.push(path(run, s.color)); run = []; };
    s.values.forEach((v, i) => {
      if (!isNum(v)) { flush(); return; }
      // A stepped series holds its figure until the next one (a loan drawn on a day).
      if (s.step && run.length) run.push([X(i), run[run.length - 1][1]]);
      run.push([X(i), Y(v)]);
    });
    const end = run[run.length - 1] || null;
    flush();
    if (s.dots) s.values.forEach((v, i) => { if (isNum(v)) items.push(dot(X(i), Y(v), 4, s.color)); });
    if (end) {
      if (!s.dots) items.push(dot(end[0], end[1], 4, s.color));
      // A name at the end only when it would not sit on another line's.
      if (s.endLabel && endYs.every((y) => Math.abs(y - end[1]) >= 14)) { items.push(text(end[0] + 9, end[1] + 4, s.endLabel, { size: LABEL, weight: 600 })); endYs.push(end[1]); }
    }
  });
  // Each point owns the strip halfway to its neighbors.
  for (let i = 0; i < n; i += 1) {
    if (!spec.tips?.[i]) continue;
    const a = i > 0 ? (X(i - 1) + X(i)) / 2 : axisW; const b = i < n - 1 ? (X(i) + X(i + 1)) / 2 : axisW + plotW;
    hits.push({ x: a, y: top, w: Math.max(1, b - a), h: plotH, cross: X(i), tip: spec.tips[i] });
  }
  return done(bottom + 24, items, hits);
}

// ── A range a row on one shared axis: the others' low to high, their middle, and ours ─
function ranges(spec, W) {
  const rows = spec.rows; const items = []; const hits = [];
  const vals = rows.flatMap((r) => [r.low, r.high, r.avg, r.ours]).filter(isNum);
  const span = Math.max(...vals) - Math.min(...vals);
  // Around a center (every row measured against its own average) the axis is even on both sides.
  const reach = isNum(spec.center) ? Math.max(spec.minReach || 0, ...vals.map((v) => Math.abs(v - spec.center))) * 1.08 : 0;
  const sc = isNum(spec.center) ? niceScale(spec.center - reach, spec.center + reach, 4)
    : niceScale(Math.max(0, Math.min(...vals) - span * 0.12), Math.max(...vals) + span * 0.06, 4);
  const lg = legend([
    { label: spec.rangeLabel || 'Low to high', color: 'track', shape: 'track' },
    { label: spec.avgLabel || 'Average', color: 's2', shape: isNum(spec.center) ? 'line' : 'dot' },
    rows.some((r) => isNum(r.ours)) && { label: spec.oursLabel || 'Ours', color: 's1', shape: 'dot' },
  ].filter(Boolean), 0, 0, W);
  items.push(...lg.out);
  const top = lg.h + 8;
  // On a phone the name and the end words share a line and the range gets the whole width under them.
  const st = stacked(W); const dy = st ? NAME_LINE : 0; const RH = ROW + dy;
  const labelW = st ? 6 : Math.min(W * 0.34, Math.max(...rows.map((r) => tw(r.label, BODY))) + 16);
  const endW = st ? 6 : Math.max(0, ...rows.map((r) => tw(r.end || '', BODY, true))) + (rows.some((r) => r.end) ? 14 : 4);
  const plotW = Math.max(60, W - labelW - endW);
  const X = (v) => labelW + ((v - sc.lo) / (sc.hi - sc.lo || 1)) * plotW;
  const bottom = top + rows.length * RH;
  // Axis words: the center first, then each other one that does not sit on a word already there.
  const taken = [];
  const word = (v, mid) => {
    const s = mid && spec.centerText ? spec.centerText : tickText(spec.tick || 'money', v); const w = tw(s, LABEL);
    const x0 = Math.min(W - w, Math.max(0, X(v) - w / 2));
    if (taken.some(([a, b]) => x0 < b + 8 && x0 + w > a - 8)) return;
    taken.push([x0, x0 + w]);
    items.push(text(x0, bottom + 16, s, { size: LABEL, color: 'muted' }));
  };
  const isMid = (v) => isNum(spec.center) && Math.abs(v - spec.center) < 1e-9;
  for (const v of sc.ticks) if (isMid(v)) word(v, true);
  for (const v of sc.ticks) {
    if (isMid(v)) continue;
    items.push(line(X(v), top, X(v), bottom, 'grid'));
    word(v, false);
  }
  rows.forEach((r, i) => {
    const y = top + i * RH; const cy = y + dy + ROW / 2;
    const endAt = r.end ? tw(r.end, BODY, true) + 12 : 0;
    items.push(text(0, y + (st ? 14 : 18.5), clip(r.label, BODY, st ? W - endAt : labelW - 10)));
    if (isNum(r.low) && isNum(r.high) && r.high > r.low) items.push(rect(X(r.low), cy - 3, Math.max(6, X(r.high) - X(r.low)), 6, 'track', { r: 3 }));
    if (isNum(spec.center)) { /* the average is the line every row shares */ } else if (isNum(r.avg)) items.push(dot(X(r.avg), cy, 4, 's2'));
    if (isNum(r.ours)) items.push(dot(X(r.ours), cy, 5, 's1'));
    if (r.end) items.push(text(W, y + (st ? 14 : 18.5), r.end, { weight: 600, anchor: 'end' }));
    hits.push({ x: 0, y, w: W, h: RH, tip: { title: r.label, rows: r.tip || [] } });
  });
  if (isNum(spec.center)) {
    // Drawn over the ranges, under the dots: find where the first dot is and slip the line in before it.
    const at = items.findIndex((it) => it.t === 'dot' && it.y > top);
    items.splice(at < 0 ? items.length : at, 0, line(X(spec.center), top, X(spec.center), bottom, 's2', { w: 2 }));
  }
  return done(bottom + 24, items, hits);
}

// ── What moves the answer: each driver a notch down and up from today's figure ─
// rows: [{ label, down: { text, note, size } | null, up: {...} | null, tip }] - size is 0..1 of the widest swing.
function tornado(spec, W) {
  const rows = spec.rows; const items = []; const hits = [];
  const nameW = Math.max(...rows.map((r) => tw(r.label, BODY, true))) + 16;
  const st = stacked(W) && nameW > W * 0.3; const dy = st ? NAME_LINE : 0;
  const labelW = st ? 0 : Math.min(W * 0.3, nameW);
  const figW = Math.max(...rows.flatMap((r) => [r.down, r.up]).filter(Boolean).map((e) => Math.max(tw(e.text, BODY, true), tw(e.note || '', META)))) + 12;
  const half = Math.max(30, (W - labelW - figW * 2) / 2);
  const mid = labelW + figW + half; const R = 34 + dy;
  const lg = legend([{ label: spec.downLabel || 'Lower', color: 's0' }, { label: spec.upLabel || 'Higher', color: 's1' }], 0, 0, W);
  items.push(...lg.out);
  const top = lg.h + 6;
  rows.forEach((r, i) => {
    const y = top + i * R;
    items.push(line(0, y, W, y, 'grid'));
    items.push(text(0, y + (st ? 17 : 21), clip(r.label, BODY, st ? W : labelW - 10, true), { weight: 600 }));
    if (r.down) {
      const w = Math.max(2, half * r.down.size);
      items.push(rect(mid - 1 - w, y + 10 + dy, w, 14, 's0', { r: [4, 0, 0, 4] }));
      items.push(text(mid - 1 - w - 8, y + dy + (r.down.note ? 16 : 21), r.down.text, { weight: 600, anchor: 'end' }));
      if (r.down.note) items.push(text(mid - 1 - w - 8, y + 29 + dy, r.down.note, { size: META, color: 'muted', anchor: 'end' }));
    }
    if (r.up) {
      const w = Math.max(2, half * r.up.size);
      items.push(rect(mid + 1, y + 10 + dy, w, 14, 's1', { r: [0, 4, 4, 0] }));
      items.push(text(mid + 1 + w + 8, y + dy + (r.up.note ? 16 : 21), r.up.text, { weight: 600 }));
      if (r.up.note) items.push(text(mid + 1 + w + 8, y + 29 + dy, r.up.note, { size: META, color: 'muted' }));
    }
    hits.push({ x: 0, y, w: W, h: R, tip: { title: r.label, rows: r.tip || [] } });
  });
  const bottom = top + rows.length * R;
  items.push(line(0, bottom, W, bottom, 'grid'));
  // Stacked, the middle line is drawn a row at a time so it never runs through a name.
  if (st) rows.forEach((_, i) => items.push(line(mid, top + i * R + dy + 6, mid, top + (i + 1) * R - 4, 'muted', { opacity: 0.6 })));
  else items.push(line(mid, top + 2, mid, bottom - 2, 'muted', { opacity: 0.6 }));
  return done(bottom + 2, items, hits);
}

const KINDS = { segments, hbars, meters, bridge, gantt, columns, lines, ranges, tornado };

/** True when the spec has something to draw. */
export function hasChart(spec) {
  if (!spec || !KINDS[spec.kind]) return false;
  if (spec.kind === 'segments') return spec.bars.some((b) => b.parts.some((p) => p.value > 0));
  if (spec.kind === 'bridge') return spec.steps.length > 1;
  if (spec.kind === 'columns') return spec.x.length > 0;
  if (spec.kind === 'lines') return spec.n > 1 && spec.series.some((s) => s.values.some(isNum));
  return (spec.rows || []).length > 0;
}

/** spec + a width -> { width, height, items, hits }. Pure: the same spec and width give the same list. */
export function layoutChart(spec, width) {
  const W = Math.max(240, Math.round(width || 720));
  if (!hasChart(spec)) return { width: W, height: 0, items: [], hits: [] };
  return { width: W, ...KINDS[spec.kind](spec, W) };
}

/** A rounded rectangle as an SVG path; `r` is one radius or [top-left, top-right, bottom-right, bottom-left]. */
export function roundedPath(x, y, w, h, r) {
  const m = Math.min(w, h) / 2;
  const [a, b, c, d] = (Array.isArray(r) ? r : [r, r, r, r]).map((v) => Math.max(0, Math.min(v || 0, m)));
  const f = (v) => Number(v.toFixed(2));
  return `M${f(x + a)} ${f(y)}H${f(x + w - b)}${b ? `A${b} ${b} 0 0 1 ${f(x + w)} ${f(y + b)}` : ''}V${f(y + h - c)}${c ? `A${c} ${c} 0 0 1 ${f(x + w - c)} ${f(y + h)}` : ''}H${f(x + d)}${d ? `A${d} ${d} 0 0 1 ${f(x)} ${f(y + h - d)}` : ''}V${f(y + a)}${a ? `A${a} ${a} 0 0 1 ${f(x + a)} ${f(y)}` : ''}Z`;
}
