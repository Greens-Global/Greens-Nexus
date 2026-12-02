// Sheets: a tab, or the whole workbook, as a PDF (Neil, 12/01/2026: "Sheets
// can be exported to pdf and signed"). Built in the browser, where the
// formula engine lives, from the same values and formats the grid shows, so
// what prints is what was on screen: hidden and filtered rows stay out, a
// conditional format keeps its color, a merged block is one box.
//
// Letter paper. The used columns are always fitted to the page width (scaled
// down, never up), rows run on to as many pages as they need, the frozen rows
// repeat at the top of every page, and each page carries the sheet's name, the
// tab, the date and "Page 2 of 5". pdf-lib is loaded only when a PDF is made.
// Charts are not drawn (they are live SVG on the grid): the caller is told how
// many were left out so the screen can say so.
import { buildCtx, ROW_H, COL_W } from './model.js';
import { createEngine, isErr } from './formula/eval.js';
import { formatValue } from './format.js';
import { mergesOf, mergeAt, hiddenRows, hiddenCols, conditionalStyler, validationAt, fillTokens } from './features.js';
import { cellsShown, sheetFileName } from './io.js';
import { formatDate } from '../lib/datetime';

export const PRINT_DEFAULTS = { what: 'tab', orientation: 'landscape', gridlines: true };
const SETUP_KEY = 'nexus.sheet.print';
/** The person's last print setup in this browser (never an error: storage may be off). */
export function readPrintSetup() {
  try {
    const v = JSON.parse(window.localStorage.getItem(SETUP_KEY) || '{}');
    return {
      what: v.what === 'all' ? 'all' : 'tab',
      orientation: v.orientation === 'portrait' ? 'portrait' : 'landscape',
      gridlines: v.gridlines !== false,
    };
  } catch { return { ...PRINT_DEFAULTS }; }
}
export function savePrintSetup(setup) {
  try { window.localStorage.setItem(SETUP_KEY, JSON.stringify(setup)); } catch { /* the setup is a convenience */ }
}

export const MAX_PAGES = 500;
const PT = 0.75;                 // one CSS pixel on paper
const MARGIN = 36;
const HEAD_H = 34;               // the name, then the tab and date
const FOOT_H = 18;
const PAD = 4;                   // a cell's side padding, in pixels (the grid's own)
const FONT_PX = 13;
const PAPER = { portrait: [612, 792], landscape: [792, 612] };
const BORDER_W = { thin: 0.5, medium: 1, thick: 1.5, dashed: 0.5, dotted: 0.5 };
const BORDER_DASH = { dashed: [3, 2], dotted: [1, 1.5] };

// The standard PDF fonts hold Latin-1 only; anything else would throw
// (accounting/reportPdf.js has the same rule). Typographic marks become their
// plain forms, the rupee sign reads "Rs", and what is still outside is dropped.
const PLAIN = { 0x2013: '-', 0x2014: '-', 0x2018: "'", 0x2019: "'", 0x201c: '"', 0x201d: '"', 0x2026: '...', 0x2022: String.fromCharCode(0xb7), 0xa0: ' ', 0x20b9: 'Rs ', 0x2212: '-' };
export const cleanText = (v) => Array.from(String(v ?? ''), (ch) => {
  const code = ch.codePointAt(0);
  if (PLAIN[code] !== undefined) return PLAIN[code];
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff) ? ch : '';
}).join('');

/** '#1f7a3d' or '#abc' -> [r, g, b] in 0-1, or null. */
export function hexRgb(hex) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  let x = m[1];
  if (x.length === 3) x = x.split('').map((ch) => ch + ch).join('');
  return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16) / 255);
}

/**
 * What one tab puts on paper: the visible rows and columns out to the last
 * used cell, their sizes in pixels, the frozen rows, and every cell to draw.
 * null when the tab has nothing to print.
 */
export function planTab(ctx, eng, tab, variableValues = {}) {
  const hidR = hiddenRows(ctx, eng, tab), hidC = hiddenCols(ctx, tab);
  const styler = conditionalStyler(ctx, eng, tab);
  const merges = mergesOf(ctx, tab);
  const shown = [];
  let maxR = -1, maxC = -1;
  for (const { r, c, cell, v } of cellsShown(ctx, eng, tab)) {
    if (hidR.has(r) || hidC.has(c)) continue;
    const cf = styler ? styler(r, c) : null;
    const s = cf ? { ...(cell?.s || {}), ...cf } : cell?.s || {};
    const rule = tab.dv?.size ? validationAt(ctx, tab, r, c) : null;
    const check = rule?.kind === 'checkbox';
    const marked = s.bg || s.bt || s.bb || s.bl || s.br;
    if ((v == null || v === '') && !marked && !check) continue;
    const m = merges.length ? mergeAt(merges, r, c) : null;
    if (m && (m.r1 !== r || m.c1 !== c)) continue;            // a merged block is drawn once, from its corner
    let text = formatValue(v, s);
    if (typeof v === 'string') text = fillTokens(text, variableValues)?.text ?? text;
    const align = s.ha || (typeof v === 'number' ? 'right' : typeof v === 'boolean' || isErr(v) ? 'center' : 'left');
    shown.push({ r, c, r2: m ? m.r2 : r, c2: m ? m.c2 : c, text: check ? '' : text, s, align, error: isErr(v), check: check ? v === true : null, string: typeof v === 'string' });
    maxR = Math.max(maxR, m ? m.r2 : r); maxC = Math.max(maxC, m ? m.c2 : c);
  }
  if (maxR < 0) return null;
  const cols = [], rows = [];
  for (let c = 0; c <= maxC; c += 1) if (!hidC.has(c)) cols.push({ c, w: ctx.size(tab, tab.cols[c], COL_W) });
  for (let r = 0; r <= maxR; r += 1) if (!hidR.has(r)) rows.push({ r, h: ctx.size(tab, tab.rows[r], ROW_H) });
  const frozen = rows.filter((x) => x.r < (tab.frozenRows || 0)).length;
  return { name: tab.name, cols, rows, frozen, cells: shown, grid: tab.grid !== false, charts: tab.charts?.size || 0 };
}

/**
 * The rows of each page: [{ rows: [index into plan.rows] }]. The frozen rows
 * lead the first page and repeat on every later one - unless they would take
 * more than half of it, where repeating them would leave no room for the data.
 */
export function paginate(plan, bodyH, unit) {
  const h = (i) => plan.rows[i].h * unit;
  let frozenH = 0;
  for (let i = 0; i < plan.frozen; i += 1) frozenH += h(i);
  const repeat = plan.frozen > 0 && frozenH <= bodyH / 2;
  const head = repeat ? Array.from({ length: plan.frozen }, (_, i) => i) : [];
  const pages = [];
  let cur = [], used = 0;
  for (let i = 0; i < plan.rows.length; i += 1) {
    const rh = Math.min(h(i), bodyH);
    if (cur.length && used + rh > bodyH + 0.01) {
      pages.push(cur);
      cur = [...head]; used = repeat ? frozenH : 0;
    }
    cur.push(i); used += rh;
  }
  if (cur.length) pages.push(cur);
  return pages;
}

/** Text cut to a width; a number that does not fit reads ##### as in a spreadsheet, never a wrong number. */
function fitText(font, size, text, width, numeric) {
  if (font.widthOfTextAtSize(text, size) <= width) return text;
  if (numeric) { let t = '#'; while (font.widthOfTextAtSize(`${t}#`, size) <= width && t.length < 40) t += '#'; return t; }
  let t = text;
  while (t.length > 1 && font.widthOfTextAtSize(t, size) > width) t = t.slice(0, -1);
  return t;
}
/** Words wrapped to a width (a word longer than the cell is cut). */
function wrapText(font, size, text, width) {
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      line = fitText(font, size, word, width, false);
    }
    out.push(line);
  }
  return out;
}

/**
 * The sheet as a PDF. opts: { tabId, what: 'tab' | 'all', orientation,
 * gridlines, variables, variableValues, now }. Returns { bytes, pages, name,
 * charts } - `charts` is how many charts were left out.
 */
export async function sheetPdf(doc, title, opts = {}) {
  const { tabId = '', what = 'tab', orientation = 'landscape', gridlines = true, variables = [], variableValues = {}, now = new Date() } = opts;
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const ctx = buildCtx(doc);
  const eng = createEngine(ctx, { vars: { tokens: new Set((variables || []).map((v) => v?.token).filter(Boolean)), values: variableValues || {} } });
  const tabs = what === 'all' ? ctx.tabs : [ctx.tabById(tabId) || ctx.tabs[0]];
  const plans = tabs.map((t) => planTab(ctx, eng, t, variableValues)).filter(Boolean);

  const pdf = await PDFDocument.create();
  const fonts = {
    plain: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold),
    italic: await pdf.embedFont(StandardFonts.HelveticaOblique), boldItalic: await pdf.embedFont(StandardFonts.HelveticaBoldOblique),
  };
  const name = sheetFileName(title);
  pdf.setTitle(cleanText(name));
  pdf.setCreator('Greens Nexus');
  const [W, H] = PAPER[orientation] || PAPER.landscape;
  const availW = W - MARGIN * 2, bodyH = H - MARGIN * 2 - HEAD_H - FOOT_H;
  const INK = rgb(0.09, 0.11, 0.16), MUTED = rgb(0.42, 0.45, 0.52), GRID = rgb(0.84, 0.86, 0.89), RED = rgb(0.83, 0.22, 0.17);
  const color = (hex, dflt) => { const c = hexRgb(hex); return c ? rgb(c[0], c[1], c[2]) : dflt; };
  const today = formatDate(now);

  // Lay every tab out first: the page count is on every page.
  const laid = plans.map((plan) => {
    const totalW = plan.cols.reduce((s, x) => s + x.w, 0);
    const unit = PT * Math.min(1, availW / (totalW * PT));
    return { plan, unit, pages: paginate(plan, bodyH, unit) };
  });
  const total = laid.reduce((s, x) => s + x.pages.length, 0) || 1;
  if (total > MAX_PAGES) throw new Error(`This would print ${total.toLocaleString('en-US')} pages. Filter or hide rows to bring it under ${MAX_PAGES}.`);

  let pageNo = 0;
  const frame = (tabName) => {
    const page = pdf.addPage([W, H]);
    pageNo += 1;
    page.drawText(fitText(fonts.bold, 12, cleanText(name), availW, false), { x: MARGIN, y: H - MARGIN - 11, size: 12, font: fonts.bold, color: INK });
    page.drawText(fitText(fonts.plain, 8.5, cleanText([tabName, today].filter(Boolean).join('  -  ')), availW, false), { x: MARGIN, y: H - MARGIN - 24, size: 8.5, font: fonts.plain, color: MUTED });
    const foot = `Page ${pageNo} of ${total}`;
    page.drawText(foot, { x: W - MARGIN - fonts.plain.widthOfTextAtSize(foot, 8), y: MARGIN - 2, size: 8, font: fonts.plain, color: MUTED });
    return page;
  };

  if (!laid.length) {
    const page = frame(tabs[0]?.name || '');
    page.drawText(what === 'all' ? 'This sheet is empty.' : 'This tab is empty.', { x: MARGIN, y: H - MARGIN - HEAD_H - 16, size: 10, font: fonts.plain, color: MUTED });
  }

  for (const { plan, unit, pages } of laid) {
    const colAt = new Map(), colX = [0];
    plan.cols.forEach((x, i) => { colAt.set(x.c, i); colX.push(colX[i] + x.w * unit); });
    const rowAt = new Map(plan.rows.map((x, i) => [x.r, i]));
    const byRow = new Map();
    for (const cell of plan.cells) { const i = rowAt.get(cell.r); if (i == null) continue; if (!byRow.has(i)) byRow.set(i, []); byRow.get(i).push(cell); }
    const filled = new Set(plan.cells.filter((x) => x.text || x.check != null).map((x) => `${x.r}|${x.c}`));
    const covered = new Set();          // cells inside a merged block
    for (const cell of plan.cells) if (cell.r2 > cell.r || cell.c2 > cell.c) for (let r = cell.r; r <= cell.r2; r += 1) for (let c = cell.c; c <= cell.c2; c += 1) covered.add(`${r}|${c}`);
    const gridOn = gridlines && plan.grid;
    const left = MARGIN, tableW = colX[plan.cols.length];

    for (const list of pages) {
      const page = frame(plan.name);
      const top = H - MARGIN - HEAD_H;
      const rowY = [0];
      list.forEach((ri, k) => rowY.push(rowY[k] + Math.min(plan.rows[ri].h * unit, bodyH)));
      const at = new Map(list.map((ri, k) => [ri, k]));
      // 1. fills, 2. gridlines, 3. words, 4. borders - so a border is never under a fill.
      const boxes = [];
      list.forEach((ri, k) => {
        for (const cell of byRow.get(ri) || []) {
          const ci = colAt.get(cell.c);
          if (ci == null) continue;
          const lastCol = Math.max(ci, Math.min(plan.cols.length - 1, colAt.get(cell.c2) ?? ci));
          // A merged block stops at the page's last row.
          const endRow = rowAt.get(cell.r2) ?? ri;
          let k2 = k;
          while (k2 + 1 < list.length && list[k2 + 1] <= endRow && list[k2 + 1] > ri) k2 += 1;
          const x = left + colX[ci], w = colX[lastCol + 1] - colX[ci];
          const y = top - rowY[k2 + 1], h = rowY[k2 + 1] - rowY[k];
          boxes.push({ cell, x, y, w, h, ci, lastCol });
          const bg = color(cell.s.bg, null);
          if (bg) page.drawRectangle({ x, y, width: w, height: h, color: bg });
        }
      });
      if (gridOn) {
        const bottom = top - rowY[list.length];
        for (let k = 0; k <= list.length; k += 1) page.drawLine({ start: { x: left, y: top - rowY[k] }, end: { x: left + tableW, y: top - rowY[k] }, thickness: 0.4, color: GRID });
        for (let i = 0; i <= plan.cols.length; i += 1) page.drawLine({ start: { x: left + colX[i], y: top }, end: { x: left + colX[i], y: bottom }, thickness: 0.4, color: GRID });
        // A merged block is one box: paint over the lines that cross it.
        for (const b of boxes) {
          if (b.cell.r2 === b.cell.r && b.cell.c2 === b.cell.c) continue;
          const bg = color(b.cell.s.bg, rgb(1, 1, 1));
          page.drawRectangle({ x: b.x + 0.3, y: b.y + 0.3, width: Math.max(0, b.w - 0.6), height: Math.max(0, b.h - 0.6), color: bg });
        }
      }
      for (const b of boxes) {
        const { cell, x, y, w, h } = b;
        const s = cell.s;
        const size = Math.max(3, (Number(s.fs) > 0 ? Number(s.fs) : FONT_PX) * unit);
        const font = s.b && s.i ? fonts.boldItalic : s.b ? fonts.bold : s.i ? fonts.italic : fonts.plain;
        const ink = cell.error ? RED : color(s.fc, INK);
        const pad = PAD * unit;
        if (cell.check != null) {
          const side = Math.min(h - 2 * unit, 13 * unit), bx = x + (w - side) / 2, by = y + (h - side) / 2;
          page.drawRectangle({ x: bx, y: by, width: side, height: side, borderColor: ink, borderWidth: 0.7 });
          if (cell.check) {
            page.drawLine({ start: { x: bx + side * 0.2, y: by + side * 0.5 }, end: { x: bx + side * 0.42, y: by + side * 0.25 }, thickness: 0.9, color: ink });
            page.drawLine({ start: { x: bx + side * 0.42, y: by + side * 0.25 }, end: { x: bx + side * 0.82, y: by + side * 0.75 }, thickness: 0.9, color: ink });
          }
        }
        const text = cleanText(cell.text);
        if (text) {
          // Long words run into the empty cells to their right, as on the grid.
          let room = w;
          if (cell.string && cell.align === 'left' && !s.wrap && cell.c2 === cell.c) {
            for (let i = b.lastCol + 1; i < plan.cols.length; i += 1) {
              const key = `${cell.r}|${plan.cols[i].c}`;
              if (filled.has(key) || covered.has(key)) break;
              room += colX[i + 1] - colX[i];
            }
          }
          const inner = Math.max(1, room - pad * 2);
          const lineH = size * 1.25;
          const lines = s.wrap ? wrapText(font, size, text, Math.max(1, w - pad * 2)).slice(0, Math.max(1, Math.floor((h - pad) / lineH)))
            : [fitText(font, size, text.replace(/\n/g, ' '), inner, !cell.string && !cell.error)];
          const blockH = lines.length * lineH;
          const va = s.va || (s.wrap ? 'top' : 'bottom');
          let ty = va === 'top' ? y + h - pad - size * 0.9 : va === 'middle' ? y + (h + blockH) / 2 - size * 0.95 : y + pad * 1.3 + (lines.length - 1) * lineH;
          for (const line of lines) {
            const tw = font.widthOfTextAtSize(line, size);
            const tx = cell.align === 'right' ? x + w - pad - tw : cell.align === 'center' ? x + (w - tw) / 2 : x + pad;
            page.drawText(line, { x: tx, y: ty, size, font, color: ink });
            if (s.u) page.drawLine({ start: { x: tx, y: ty - size * 0.12 }, end: { x: tx + tw, y: ty - size * 0.12 }, thickness: Math.max(0.4, size * 0.06), color: ink });
            if (s.st) page.drawLine({ start: { x: tx, y: ty + size * 0.3 }, end: { x: tx + tw, y: ty + size * 0.3 }, thickness: Math.max(0.4, size * 0.06), color: ink });
            ty -= lineH;
          }
        }
      }
      for (const b of boxes) {
        const { cell, x, y, w, h } = b;
        const edge = (spec, x1, y1, x2, y2) => {
          if (!spec) return;
          const [kind, hex] = String(spec).split(' ');
          page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: BORDER_W[kind] || 0.5, color: color(hex, rgb(0, 0, 0)), dashArray: BORDER_DASH[kind] });
        };
        edge(cell.s.bt, x, y + h, x + w, y + h);
        edge(cell.s.bb, x, y, x + w, y);
        edge(cell.s.bl, x, y, x, y + h);
        edge(cell.s.br, x + w, y, x + w, y + h);
      }
    }
  }
  const bytes = await pdf.save();
  return { bytes, pages: pageNo, name: `${name}.pdf`, charts: plans.reduce((s, p) => s + p.charts, 0) };
}

/** Hand a PDF to the browser's print dialog; a browser that will not print a framed PDF gets it in a new tab. */
export function printPdf(bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const open = () => { try { window.open(url, '_blank', 'noopener'); } catch { /* the person can still download it */ } };
  const touch = typeof navigator !== 'undefined' && (navigator.maxTouchPoints || 0) > 0 && /iPhone|iPad|Android/i.test(navigator.userAgent || '');
  if (touch) { open(); return; }
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('title', 'Print');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
  frame.onload = () => { try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch { open(); } };
  frame.src = url;
  document.body.appendChild(frame);
  // The frame has to outlive the print dialog; ten minutes is longer than anyone leaves one open.
  setTimeout(() => { try { frame.remove(); URL.revokeObjectURL(url); } catch { /* nothing to free */ } }, 600000);
}
