// Suggested Fields (Neil, 12/01/2026). A PDF that says "Occupant Signature:
// ______  Date: ____" in print already says where everyone signs, and every
// field was still dragged on by hand. This reads the PDF's own text - plain
// matching, no AI, nothing leaves the browser - finds the Signature, By, Date,
// Initials and Name lines, and offers a field on each. The sender moves,
// removes or undoes them like any other field.
//
// A line counts only when it reads like a blank to fill: the word is followed
// by a colon or a run of underscores. "The date of signature shall be..." in a
// paragraph is not one.
//
// One signature line is one signer's BLOCK: the Date, Name and Initials lines
// beside or under it are that signer's too. Blocks come back in reading order,
// the first for the first signer.

export const MAX_PAGES = 60;
export const MAX_FIELDS = 60;

// The default box for each kind, as a share of the page (the wizard's own sizes).
const SIZE = {
  sign: { w: 0.24, h: 0.045 }, date: { w: 0.12, h: 0.028 }, initials: { w: 0.07, h: 0.03 }, name: { w: 0.2, h: 0.028 },
};
const LABELS = [
  // Longest first: "Printed Name" before "Name", "Date Signed" before "Date".
  { type: 'name', re: /\b(?:print(?:ed)?\s+name|name\s*\(print(?:ed)?\)|full\s+name|name)\s*(?::|(?=\s*_{3,}))/gi },
  { type: 'initials', re: /\binitials?\s*(?::|(?=\s*_{3,}))/gi },
  { type: 'date', re: /\bdate(?:d|\s+signed)?\s*(?::|(?=\s*_{3,}))/gi },
  { type: 'sign', re: /\b(?:signature|sign(?:ed)?(?:\s+here)?|signed\s+by|by)\s*(?::|(?=\s*_{3,}))/gi },
];
const BLANK = /_{3,}/g;

// Text items (each { str, x, y, w, h }: y is the baseline, all in page shares)
// into lines: one string per line and, for every character, where it sits.
export function toLines(items) {
  const rows = [];
  const sorted = items.filter(i => i && i.str && i.str.trim() !== '' && i.w >= 0)
    .slice().sort((a, b) => a.y - b.y || a.x - b.x);
  for (const it of sorted) {
    const row = rows.find(r => Math.abs(r.y - it.y) <= Math.max(0.004, Math.min(r.h, it.h) * 0.5));
    if (row) { row.items.push(it); row.h = Math.max(row.h, it.h); } else rows.push({ y: it.y, h: it.h, items: [it] });
  }
  return rows.map((row) => {
    const parts = row.items.sort((a, b) => a.x - b.x);
    let text = ''; const xs = [];
    parts.forEach((it, k) => {
      const prev = parts[k - 1];
      if (prev && it.x - (prev.x + prev.w) > row.h * 0.15 && !text.endsWith(' ') && !it.str.startsWith(' ')) { text += ' '; xs.push(prev.x + prev.w); }
      const step = it.str.length ? it.w / it.str.length : 0;
      for (let c = 0; c < it.str.length; c++) { text += it.str[c]; xs.push(it.x + step * c); }
    });
    const last = parts[parts.length - 1];
    xs.push(last.x + last.w);
    return { text, xs, y: row.y, h: row.h };
  });
}

// Every label on one page: { type, x (where the label starts), end (where its
// words stop), y, blank: [from, to] | null, page }.
function labelsOn(line, page) {
  const found = [];
  const taken = [];
  const blanks = [...line.text.matchAll(BLANK)].map(m => [m.index, m.index + m[0].length]);
  for (const { type, re } of LABELS) {
    for (const m of line.text.matchAll(re)) {
      const a = m.index, b = m.index + m[0].length;
      if (taken.some(([s, e]) => a < e && b > s)) continue;
      taken.push([a, b]);
      // The blank belongs to the label when it starts right after it.
      const blank = blanks.find(([s]) => s >= b && line.text.slice(b, s).trim() === '');
      found.push({ type, page, y: line.y, h: line.h, at: a, x: line.xs[a], end: line.xs[b],
        blank: blank ? [line.xs[blank[0]], line.xs[blank[1]]] : null });
    }
  }
  // The column a label stands in: the start of its line for the first label
  // on it ("Greens Global, Inc. Signature:" stands where "Greens" starts), its
  // own first word for one further along the line.
  found.sort((p, q) => p.at - q.at).forEach((l, i) => { l.col = i === 0 ? line.xs[0] : l.x; });
  // A paragraph that happens to say "Date:" is not a form line: without a
  // blank to fill, the line has to be short to count.
  const words = line.text.replace(BLANK, ' ').trim();
  const prose = words.length > 70 && words.split(/\s+/).length > 12;
  return found.filter(l => l.blank || !prose).sort((p, q) => p.at - q.at);
}

function boxFor(label, nextX) {
  const size = SIZE[label.type];
  let x, w;
  if (label.blank) {
    x = label.blank[0];
    w = Math.max(size.w * 0.5, Math.min(label.blank[1] - label.blank[0], size.w * 1.6));
  } else {
    x = label.end + 0.008;
    w = size.w;
  }
  // Never over the next label on the same line, never off the page.
  if (nextX != null && x + w > nextX - 0.006) w = nextX - 0.006 - x;
  if (x + w > 0.97) w = 0.97 - x;
  if (w < 0.03) return null;
  // On an underline the box stands on the line; with no line it is centered
  // on the words it follows.
  const top = label.blank ? label.y - size.h + 0.004 : label.y - label.h * 0.35 - size.h / 2;
  const y = Math.max(0, Math.min(0.99 - size.h, top));
  const r = (n) => Math.round(n * 10000) / 10000;
  return { type: label.type, page: label.page, x: r(Math.max(0, x)), y: r(y), w: r(w), h: size.h };
}

// pages: [{ items: [{ str, x, y, w, h }] }] -> [{ fields: [{ type, page, x, y, w, h }] }]
export function suggestBlocks(pages) {
  const blocks = [];
  let count = 0;
  (pages || []).slice(0, MAX_PAGES).forEach((pg, page) => {
    const lines = toLines(pg?.items || []);
    const labels = [];
    for (const line of lines) {
      const on = labelsOn(line, page);
      on.forEach((l, i) => { l.nextX = on[i + 1] ? on[i + 1].x : null; labels.push(l); });
    }
    const signs = labels.filter(l => l.type === 'sign');
    if (!signs.length) return;
    const owner = new Map(signs.map(s => [s, { fields: [] }]));
    for (const l of labels) {
      let mine = l.type === 'sign' ? l : null;
      if (!mine) {
        const sameLine = signs.filter(s => Math.abs(s.y - l.y) < 0.004);
        if (sameLine.length) {
          // On a signature's own line: the signature to its left, else the nearest.
          const left = sameLine.filter(s => s.x <= l.x).sort((a, b) => b.x - a.x)[0];
          mine = left || sameLine.sort((a, b) => Math.abs(a.x - l.x) - Math.abs(b.x - l.x))[0];
        } else {
          // Under a signature (within a few lines): the nearest one in its own column.
          const above = signs.filter(s => s.y < l.y && l.y - s.y <= 0.16);
          const far = (s) => Math.abs(s.col - l.col) + 2 * (l.y - s.y);
          mine = above.sort((a, b) => far(a) - far(b))[0] || null;
          // Just over a signature line (a Name line printed above it).
          if (!mine) mine = signs.filter(s => s.y > l.y && s.y - l.y <= 0.06).sort((a, b) => a.y - b.y)[0] || null;
        }
      }
      if (!mine || count >= MAX_FIELDS) continue;
      const box = boxFor(l, l.nextX);
      if (!box) continue;
      // One of each kind per signer, except initials (every page may ask).
      const block = owner.get(mine);
      if (l.type !== 'initials' && block.fields.some(f => f.type === l.type)) continue;
      block.fields.push(box); count++;
    }
    for (const s of signs) { const b = owner.get(s); if (b.fields.some(f => f.type === 'sign')) blocks.push(b); }
  });
  return blocks;
}

// The PDF's text, page by page, in page shares (0-1, the top left the origin).
export async function readPdfText(file) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = [];
  for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
    const page = await pdf.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    pages.push({ items: (content.items || []).filter(i => typeof i.str === 'string').map((i) => {
      const [x, y] = vp.convertToViewportPoint(i.transform[4], i.transform[5]);
      const h = Math.hypot(i.transform[2], i.transform[3]) || i.height || 10;
      return { str: i.str, x: x / vp.width, y: y / vp.height, w: (i.width || 0) / vp.width, h: h / vp.height };
    }) });
  }
  return pages;
}

export async function suggestFromPdf(file) {
  try { return suggestBlocks(await readPdfText(file)); }
  catch { return []; }   // a PDF with no readable text simply has no suggestions
}

// A block's fields as the wizard keeps them, for the signer whose key is `role`.
let seq = 0;
export const fieldsFor = (block, role) => (block?.fields || []).map(f => ({ id: `s${Date.now()}-${++seq}`, role, ...f, required: true }));

// "the document's own Signature and Date lines"
const WORD = { sign: 'Signature', date: 'Date', initials: 'Initials', name: 'Name' };
export function linesNamed(fields) {
  const kinds = ['sign', 'date', 'name', 'initials'].filter(t => fields.some(f => f.type === t)).map(t => WORD[t]);
  if (kinds.length <= 1) return kinds[0] || 'Signature';
  return `${kinds.slice(0, -1).join(', ')} and ${kinds[kinds.length - 1]}`;
}
