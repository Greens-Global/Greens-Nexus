// A chart in the PDF: the SAME display list the screen paints (../viz/layout.js),
// drawn as vectors with pdf-lib - no picture of a chart, nothing rasterized.
// The list is laid out at (page width / SCALE) and drawn at SCALE, so the
// screen's 13px words print near 10pt. Colors are the light palette's steps
// (uw.css), fixed: paper is always white.
// type-ok-file: paper has its own point sizes; the screen scale is not for print.
import { layoutChart, roundedPath } from '../viz/layout';

export const CHART_SCALE = 0.8;

const hex = (h) => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
const PAPER = {
  s0: hex('#7d8696'), s1: hex('#1f7a4d'), s2: hex('#2a78d6'), s3: hex('#c2478a'), s4: hex('#7c5cc4'), s5: hex('#0e9aa7'),
  ink: [0.09, 0.11, 0.15], muted: [0.42, 0.45, 0.5], grid: [0.9, 0.91, 0.93], track: [0.85, 0.87, 0.9],
  onfill: [1, 1, 1], surface: [1, 1, 1],
};

/** The chart's list for a page `width` points wide, and the height it takes on paper. */
export function chartOnPaper(spec, width) {
  const list = layoutChart(spec, width / CHART_SCALE);
  return { list, height: list.height * CHART_SCALE };
}

/**
 * Paint `list` with its top-left corner at (x, top) - `top` in PDF points from the page's foot.
 * `kit` = { rgb, regular, bold, clean } from the caller (pdf-lib is loaded there, once).
 */
export function drawChart(page, list, { x, top, rgb, regular, bold, clean = (s) => s }) {
  const k = CHART_SCALE;
  const col = (token) => { const c = PAPER[token] || PAPER.ink; return rgb(c[0], c[1], c[2]); };
  const X = (v) => x + v * k; const Y = (v) => top - v * k;
  for (const it of list.items) {
    if (it.t === 'rect') {
      page.drawSvgPath(roundedPath(it.x, it.y, it.w, it.h, it.r || 0), { x, y: top, scale: k, color: col(it.fill), opacity: it.opacity ?? 1, borderWidth: 0 });
    } else if (it.t === 'line') {
      page.drawLine({
        start: { x: X(it.x1), y: Y(it.y1) }, end: { x: X(it.x2), y: Y(it.y2) }, thickness: Math.max(0.4, it.w * k * (it.stroke === 'grid' ? 0.7 : 1)),
        color: col(it.stroke), opacity: it.opacity ?? 1, dashArray: it.dash ? it.dash.map((d) => d * k) : undefined,
      });
    } else if (it.t === 'path') {
      const d = it.pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join('');
      page.drawSvgPath(d, { x, y: top, scale: k, borderColor: col(it.stroke), borderWidth: it.w * k, borderLineCap: 1 });
    } else if (it.t === 'dot') {
      page.drawCircle({ x: X(it.x), y: Y(it.y), size: (it.r + 1) * k, color: col('surface') });
      page.drawCircle({ x: X(it.x), y: Y(it.y), size: it.r * k, color: col(it.fill) });
    } else if (it.t === 'text') {
      const s = clean(it.s); if (!s) continue;
      const font = it.weight >= 600 ? bold : regular; const size = it.size * k;
      const w = font.widthOfTextAtSize(s, size);
      const tx = it.anchor === 'end' ? X(it.x) - w : it.anchor === 'middle' ? X(it.x) - w / 2 : X(it.x);
      page.drawText(s, { x: tx, y: Y(it.y), size, font, color: col(it.color) });
    }
  }
}
