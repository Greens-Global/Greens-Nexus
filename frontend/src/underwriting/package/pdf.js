// The deal package as a PDF, made in the browser from the same sections the
// screen previews (./build.js). Letter paper, type, hairlines and the same
// graphics the tabs draw (./pdfCharts.js) - no boxes, no colored bars. The annual cash flow gets landscape pages.
// pdf-lib is loaded only when a PDF is made.
// type-ok-file: paper has its own point sizes; the screen scale is not for print.
import { chartOnPaper, drawChart } from './pdfCharts';

const PAPER = { portrait: [612, 792], landscape: [792, 612] };
const MARGIN = 54;
const FOOT = 30;
const INK = [0.09, 0.11, 0.15];
const MUTED = [0.42, 0.45, 0.5];
const LINE = [0.84, 0.86, 0.89];
const TONES = { good: [0.08, 0.5, 0.24], bad: [0.75, 0.15, 0.15], ink: INK, muted: MUTED };

// The standard PDF fonts hold Latin-1 only (sheets/pdf.js has the same rule):
// typographic marks become their plain forms and anything else is dropped.
const PLAIN = { 0x2013: '-', 0x2014: '-', 0x2018: "'", 0x2019: "'", 0x201c: '"', 0x201d: '"', 0x2026: '...', 0x2022: '-', 0xa0: ' ', 0x2212: '-' };
export const cleanText = (v) => Array.from(String(v ?? ''), (ch) => {
  const code = ch.codePointAt(0);
  if (PLAIN[code] !== undefined) return PLAIN[code];
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff) ? ch : (code === 0x0a ? '\n' : '');
}).join('');

export const packageFileName = (title, ext) => `${String(title || 'Deal').replace(/[^A-Za-z0-9 ._-]+/g, '').trim().slice(0, 80) || 'Deal'} - Underwriting.${ext}`;

/** The package as PDF bytes. */
export async function packagePdf(pkg) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  doc.setTitle(cleanText(`${pkg.title} - Underwriting`));
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const color = (c) => rgb(c[0], c[1], c[2]);

  let page = null; let y = 0; let W = 0; let orient = 'portrait';
  const pages = [];
  const newPage = (o = orient) => {
    orient = o;
    page = doc.addPage(PAPER[o]);
    pages.push(page);
    W = PAPER[o][0] - MARGIN * 2;
    y = PAPER[o][1] - MARGIN;
  };
  const room = (h) => { if (y - h < MARGIN + FOOT) newPage(); };
  const text = (s, x, yy, { size = 10, font = regular, c = INK } = {}) => page.drawText(cleanText(s).replace(/\n/g, ' '), { x, y: yy, size, font, color: color(c) });
  const widthOf = (s, size, font = regular) => font.widthOfTextAtSize(cleanText(s).replace(/\n/g, ' '), size);
  const hair = (yy, x0 = MARGIN, x1 = MARGIN + W, c = LINE, w = 0.5) => page.drawLine({ start: { x: x0, y: yy }, end: { x: x1, y: yy }, thickness: w, color: color(c) });
  const wrap = (s, size, max, font = regular) => {
    const out = [];
    for (const para of cleanText(s).split('\n')) {
      let line = '';
      for (const word of para.split(/\s+/)) {
        const next = line ? `${line} ${word}` : word;
        if (line && font.widthOfTextAtSize(next, size) > max) { out.push(line); line = word; } else line = next;
      }
      out.push(line);
    }
    return out;
  };
  const fit = (s, size, max, font = regular) => {
    let t = cleanText(s).replace(/\n/g, ' ');
    if (font.widthOfTextAtSize(t, size) <= max) return t;
    while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > max) t = t.slice(0, -1);
    return `${t}...`;
  };
  const para = (s, { size = 10, c = INK, font = regular, gap = 6, indent = 0 } = {}) => {
    for (const line of wrap(s, size, W - indent, font)) {
      room(size * 1.5);
      y -= size * 1.5;
      if (line) text(line, MARGIN + indent, y + size * 0.3, { size, c, font });
    }
    y -= gap;
  };

  const lines = (rows) => {
    const size = 10; const h = 17;
    for (const [label, value] of rows) {
      room(h);
      y -= h;
      const name = fit(label, size, W * 0.55);
      text(name, MARGIN, y + 5, { size, c: MUTED });
      // A short label leaves its room to a long answer.
      const v = fit(value, size, Math.max(W * 0.42, W - widthOf(name, size) - 14), bold);
      text(v, MARGIN + W - widthOf(v, size, bold), y + 5, { size, font: bold });
      hair(y);
    }
    y -= 8;
  };

  const table = (b) => {
    const n = Math.max(b.head?.length || 0, ...b.rows.map((r) => (r.cells ? r.cells.length : 0)));
    if (!n) return;
    const align = (i) => b.align?.[i] || (i === 0 ? 'left' : 'right');
    let size = b.compact ? 8 : 9.5;
    const pad = b.compact ? 5 : 8;
    const natural = (sz) => Array.from({ length: n }, (_, i) => Math.max(
      b.head?.[i] ? widthOf(b.head[i], sz, bold) : 0,
      ...b.rows.map((r) => (r.cells?.[i] !== undefined ? widthOf(r.cells[i], sz, r.total ? bold : regular) : 0)),
    ) + pad * 2);
    let widths = natural(size);
    // Too wide: narrow the first column (it can be cut short), then the type.
    for (let k = 0; k < 8 && widths.reduce((s, w) => s + w, 0) > W; k += 1) {
      const rest = widths.slice(1).reduce((s, w) => s + w, 0);
      if (rest <= W - 90) { widths[0] = W - rest; break; }
      size -= 0.5; widths = natural(size);
    }
    const total = widths.reduce((s, w) => s + w, 0);
    if (total > W) { const f = W / total; widths = widths.map((w) => w * f); } else widths[0] += W - total;   // the first column takes the slack
    let h = size * 1.95;
    // A wide table a few rows too long for its page is set a little tighter, so the last rows do not go to a page of their own.
    if (b.compact) {
      const units = (b.head ? 1 : 0) + b.rows.reduce((s, r) => s + (r.gap ? 0.45 : 1), 0);
      const avail = y - (MARGIN + FOOT) - 2;
      if (units * h > avail && units * size * 1.5 <= avail) h = avail / units;
    }
    const xs = []; let acc = MARGIN;
    for (const w of widths) { xs.push(acc); acc += w; }
    const cell = (s, i, yy, font, c) => {
      const t = fit(s, size, widths[i] - (i === 0 ? pad : pad * 2) + 0.5, font);   // the widest cell IS its column: never cut by a rounding hair
      const x = align(i) === 'right' ? xs[i] + widths[i] - pad - widthOf(t, size, font) : xs[i] + (i === 0 ? 0 : pad);
      text(t, x, yy, { size, font, c });
    };
    const head = () => {
      if (!b.head) return;
      if (y - h * 2 < MARGIN + FOOT) newPage();
      y -= h;
      b.head.forEach((s, i) => { if (s) cell(s, i, y + size * 0.55, bold, MUTED); });
      hair(y, MARGIN, MARGIN + W, MUTED, 0.6);
    };
    head();
    for (const r of b.rows) {
      if (r.gap) { y -= h * 0.45; continue; }
      if (y - h < MARGIN + FOOT) { newPage(); head(); }
      y -= h;
      r.cells.forEach((s, i) => { if (s !== '' && s !== null && s !== undefined) cell(s, i, y + size * 0.55, r.total ? bold : regular, r.quiet && !r.total ? MUTED : INK); });
      hair(y);
    }
    y -= 6;
    if (b.note) para(b.note, { size: 8.5, c: MUTED, gap: 8 });
    else y -= 6;
  };

  const list = (items) => {
    for (const it of items) {
      const mark = it.done === true ? '[x]' : it.done === false ? '[  ]' : '-';
      const indent = it.done === undefined ? 12 : 22;
      const ls = wrap(it.text, 10, W - indent);
      ls.forEach((line, i) => {
        room(15);
        y -= 15;
        if (i === 0) text(mark, MARGIN, y + 3, { size: 10, c: MUTED });
        text(line, MARGIN + indent, y + 3, { size: 10 });
      });
    }
    y -= 8;
  };

  // A graphic: its small title, the chart as vectors, one quiet line under it. Kept whole on a page.
  const chart = (b) => {
    const { list, height } = chartOnPaper(b.spec, W);
    if (!height) return;
    const noteLines = b.note ? wrap(b.note, 8.5, W).length : 0;
    room(height + (b.title ? 22 : 8) + noteLines * 12.75 + 10);
    if (b.title) { y -= 18; text(b.title, MARGIN, y + 4, { size: 10, font: bold }); y -= 4; } else y -= 8;
    drawChart(page, list, { x: MARGIN, top: y, rgb, regular, bold, clean: (s) => cleanText(s).replace(/\n/g, ' ') });
    y -= height + 6;
    if (b.note) para(b.note, { size: 8.5, c: MUTED, gap: 8 }); else y -= 6;
  };

  // The front of the package: the name, where and what, then straight into it.
  newPage('portrait');
  y -= 14;
  for (const line of wrap(pkg.title, 24, W, bold)) { text(line, MARGIN, y, { size: 24, font: bold }); y -= 30; }
  if (pkg.subtitle) { text(fit(pkg.subtitle, 11, W), MARGIN, y + 8, { size: 11, c: MUTED }); y -= 16; }
  if (pkg.stamp) { text(fit(pkg.stamp, 9.5, W), MARGIN, y + 8, { size: 9.5, c: MUTED }); y -= 12; }
  hair(y + 4, MARGIN, MARGIN + W, INK, 0.8);
  y -= 6;

  for (const s of pkg.sections) {
    if (s.wide) newPage('landscape');
    else if (orient === 'landscape') newPage('portrait');
    else room(90);
    y -= 26;
    text(s.title, MARGIN, y + 4, { size: 15, font: bold });
    y -= 6;
    for (const b of s.blocks) {
      if (b.type === 'p') para(b.text, { size: 10.5, gap: 8 });
      else if (b.type === 'verdict') {
        room(46);
        y -= 24;
        text(b.text, MARGIN, y + 4, { size: 18, font: bold, c: TONES[b.tone] || INK });
        if (b.line) para(b.line, { size: 10, c: MUTED, gap: 6 }); else y -= 6;
      } else if (b.type === 'h') { room(60); y -= 20; text(b.text, MARGIN, y + 4, { size: 11.5, font: bold }); y -= 2; }
      else if (b.type === 'lines') lines(b.rows);
      else if (b.type === 'list') list(b.items);
      else if (b.type === 'table') table(b);
      else if (b.type === 'chart') chart(b);
    }
  }
  y -= 18;
  para(pkg.disclaimer, { size: 8.5, c: MUTED });

  // Every page: the deal on the left, the page on the right.
  pages.forEach((p, i) => {
    const pw = p.getWidth();
    const label = cleanText(`${pkg.title}${pkg.stamp ? ` - ${pkg.stamp}` : ''}`);
    const count = `Page ${i + 1} of ${pages.length}`;
    const cw = regular.widthOfTextAtSize(count, 8);
    let t = label;
    while (t.length > 1 && regular.widthOfTextAtSize(t, 8) > pw - MARGIN * 2 - cw - 20) t = t.slice(0, -1);
    p.drawLine({ start: { x: MARGIN, y: MARGIN + 10 }, end: { x: pw - MARGIN, y: MARGIN + 10 }, thickness: 0.5, color: color(LINE) });
    p.drawText(t, { x: MARGIN, y: MARGIN - 2, size: 8, font: regular, color: color(MUTED) });
    p.drawText(count, { x: pw - MARGIN - cw, y: MARGIN - 2, size: 8, font: regular, color: color(MUTED) });
  });
  return doc.save();
}
