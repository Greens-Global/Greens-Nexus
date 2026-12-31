// A Word file or a PDF as the Employee Handbook (Pranshu, 12/31/2026: any file
// takes the handbook's look by itself). What comes in: words, headings, lists,
// tables, pictures, links, bold, italic and underline. What stays behind: the
// file's own fonts, sizes, colors and spacing - the look is HandbookView's.
import { docText } from '../lib';

const MAX_BYTES = 15 * 1024 * 1024;
const MARKS = new Set(['bold', 'italic', 'underline', 'strike', 'link', 'subscript', 'superscript']);
const KEEP = {
  heading: ['level'], orderedList: ['start', 'type'], image: ['src', 'alt', 'width'], mergeField: ['token'], footnote: ['text'],
  tableCell: ['colspan', 'rowspan'], tableHeader: ['colspan', 'rowspan'],
};
const BLOCKS = new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'listItem', 'table', 'tableRow', 'tableCell', 'tableHeader',
  'horizontalRule', 'blockquote', 'text', 'hardBreak', 'image', 'tab', 'footnote', 'mergeField']);
const BULLET = /^\s*[\u2022\u25cf\u25aa\u25e6\u2023\u00b7\uf0b7\uf0a7]\s*/;
const CONTENTS_LINE = /(\.{4,}|\u2026{2,}|\t)\s*\d{1,3}\s*$/;      // "Benefits ........ 12": the reader makes its own contents
const OWN_HEADINGS = /^(table of contents|contents|(the )?employee (handbook|manual))$/i;   // the page has its own
const NAMED_SECTION = /^(section|chapter|part|article)\s+(\d+|[ivx]+)\b/i;
const MAX_HEADING = 100;

const words = (n) => (n.type === 'text' ? n.text || '' : n.type === 'tab' ? '\t' : (n.content || []).map(words).join(''));
const runs = (n) => (n.type === 'text' ? [n] : (n.content || []).flatMap(runs)).filter((r) => (r.text || '').trim());
const markOf = (r, type) => (r.marks || []).find((m) => m.type === type);
const sizeOf = (r) => parseFloat(markOf(r, 'textStyle')?.attrs?.fontSize) || 0;

/** The size most of these letters are set in. */
function mainSize(list) {
  const seen = new Map();
  for (const r of list) seen.set(sizeOf(r), (seen.get(sizeOf(r)) || 0) + r.text.length);
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] || 0;
}

function plain(node) {
  const content = (node.content || []).flatMap(plain);
  if (!BLOCKS.has(node.type)) return content;                        // a text box leaves its words
  const attrs = Object.fromEntries((KEEP[node.type] || []).filter((k) => node.attrs?.[k] != null).map((k) => [k, node.attrs[k]]));
  const marks = (node.marks || []).filter((m) => MARKS.has(m.type)).map((m) => (m.type === 'link' ? { type: 'link', attrs: { href: m.attrs?.href } } : { type: m.type }));
  return [{ type: node.type, ...(Object.keys(attrs).length && { attrs }), ...(marks.length && { marks }), ...(node.text !== undefined && { text: node.text }), ...(content.length && { content }) }];
}

/** Which paragraphs are headings, in a file that never says so: short lines that are larger than the text, or all bold. */
function guessedLevels(blocks) {
  const body = mainSize(blocks.filter((b) => b.type === 'paragraph').flatMap(runs));
  const found = [];                                                  // { b, size (0 = no larger than the text), like, named }
  for (const b of blocks) {
    if (b.type !== 'paragraph') continue;
    const text = words(b).trim();
    const list = runs(b);
    if (!list.length || text.length > MAX_HEADING || !/[a-z]/i.test(text) || /[.;,:]$/.test(text) || BULLET.test(text)) continue;
    const size = Math.round(mainSize(list) || body);
    const bold = list.every((r) => markOf(r, 'bold'));
    const larger = size > body * 1.08;
    if (larger || bold) found.push({ b, size: larger ? size : 0, like: `${size}${bold}${text === text.toUpperCase()}`, named: NAMED_SECTION.test(text) });
  }
  // "Section 3: Benefits" says what it is, and so does whatever is set just like it.
  const named = found.filter((f) => f.named).map((f) => f.like);
  const sections = new Set(named.filter((like, i) => named.indexOf(like) !== i));
  const top = Math.max(...found.filter((f) => sections.has(f.like)).map((f) => f.size), 0) || Infinity;
  const isSection = (f) => f.named || sections.has(f.like) || f.size > top;
  const rest = found.filter((f) => !isSection(f));
  const sizes = [...new Set(rest.map((f) => f.size))].filter((s) => !s || rest.filter((f) => f.size === s).length > 2).sort((x, y) => y - x)   // a size used once or twice is a cover's
    .filter((s, i, all) => !i || !s || all[i - 1] > s * 1.1);   // 12 and 11 point are one kind of heading
  const first = named.length ? 2 : 1;
  const levelOf = (f) => {
    if (isSection(f)) return 1;
    const near = sizes.includes(f.size) ? f.size : sizes.filter(Boolean).find((s) => Math.abs(s - f.size) <= 2);
    return near === undefined ? 1 : Math.min(3, sizes.indexOf(near) + first);
  };
  return new Map(found.map((f) => [f.b, levelOf(f)]));
}

/** A read file as the handbook writes it: its structure kept, its look left behind. */
export function handbookLook(doc) {
  const blocks = (doc?.content || []).filter((b) => !(b.type === 'paragraph' && CONTENTS_LINE.test(words(b))));
  const used = [...new Set(blocks.filter((b) => b.type === 'heading' && words(b).trim()).map((b) => Number(b.attrs?.level) || 1))].sort();
  const levels = used.length ? new Map(blocks.filter((b) => b.type === 'heading').map((b) => [b, Math.min(3, used.indexOf(Number(b.attrs?.level) || 1) + 1)])) : guessedLevels(blocks);
  const out = [];
  for (const b of blocks) {
    if (levels.has(b)) {
      const text = words(b).replace(/\s+/g, ' ').trim();
      const pictures = plain(b).flatMap((n) => n.content || []).filter((n) => n.type === 'image');
      if (text && !OWN_HEADINGS.test(text)) out.push({ type: 'heading', attrs: { level: levels.get(b) || 1 }, content: [{ type: 'text', text }] });
      if (pictures.length) out.push({ type: 'paragraph', content: pictures });
      continue;
    }
    const made = plain(b);
    if (b.type !== 'paragraph' || !BULLET.test(words(b))) { out.push(...made); continue; }
    const item = made[0];                                            // a typed bullet becomes a real one
    const first = item.content.find((n) => n.type === 'text' && n.text.trim());
    first.text = first.text.replace(BULLET, '');
    item.content = item.content.filter((n) => n.type !== 'text' || n.text);
    const last = out[out.length - 1];
    if (last?.typed) last.content.push({ type: 'listItem', content: [item] });
    else out.push({ type: 'bulletList', typed: true, content: [{ type: 'listItem', content: [item] }] });
  }
  return { type: 'doc', content: out.map((b) => ({ type: b.type, ...(b.attrs && { attrs: b.attrs }), ...(b.content && { content: b.content }) })).filter((b, i, all) => b.type !== 'paragraph' || b.content || all[i - 1]?.content) };
}

// ---- PDF: a page is only letters at places, so lines, columns and paragraphs are worked out here.

const GAP = 1.6;              // a wider space inside a line, in letter sizes, starts another cell

/** One page's letters as lines: { x0, x1, y, size, cells: [{ x0, x1, runs }] }. */
export function pageLines(items) {
  const lines = [];
  let line = null;
  for (const it of items) {
    if (!it.str?.trim()) continue;
    const size = it.height || Math.abs(it.transform[3]) || 10;
    const x = it.transform[4];
    const y = it.transform[5];
    const run = { text: it.str, size, font: it.fontName };
    const space = line ? x - line.x1 : 0;
    // A raised "1st" stays on its line; a jump back, or a gutter's width, does not.
    if (!line || Math.abs(line.y - y) > Math.max(line.size, size) * 0.5 || space < -size || space > size * 6) {
      line = { x0: x, x1: x + it.width, y, size, cells: [{ x0: x, x1: x + it.width, runs: [run] }] };
      lines.push(line);
      continue;
    }
    if (space > size * GAP) line.cells.push({ x0: x, x1: x + it.width, runs: [run] });
    else {
      const cell = line.cells[line.cells.length - 1];
      const before = cell.runs[cell.runs.length - 1];
      if (space > size * 0.15 && !/\s$/.test(before.text) && !/^\s/.test(run.text)) before.text += ' ';
      cell.runs.push(run);
      cell.x1 = Math.max(cell.x1, x + it.width);
    }
    line.x1 = Math.max(line.x1, x + it.width);
    line.size = Math.max(line.size, size);
  }
  return lines;
}

/** Top to bottom - and on a page set in two columns, the left one first. */
export function readingOrder(lines, width) {
  const inOrder = (list) => [...list].sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const mid = width / 2;
  // Some files draw both columns' words as one line: parted where the page's middle falls between two cells.
  const parted = lines.flatMap((l) => {
    const at = l.cells.findIndex((c, i) => i && c.x0 >= mid - 6 && l.cells[i - 1].x1 <= mid + 6);
    return at < 1 ? [l] : [l.cells.slice(0, at), l.cells.slice(at)].map((cells) => ({ ...l, cells, x0: cells[0].x0, x1: cells[cells.length - 1].x1 }));
  });
  const down = inOrder(parted);
  const left = down.filter((l) => l.x1 <= mid + 6);
  const right = down.filter((l) => l.x0 >= mid - 6);
  const wide = (side) => side.length > 4 && side.filter((l) => l.x1 - l.x0 > width * 0.27).length > side.length * 0.2;   // prose, not a table's labels
  if (!wide(left) || !wide(right)) return inOrder(lines).map((l) => ({ ...l, col: 0 }));
  const out = [];
  let held = [[], []];
  const flush = () => { out.push(...held[0], ...held[1]); held = [[], []]; };
  for (const l of down) {
    if (l.x1 <= mid + 6) held[0].push({ ...l, col: 1 });
    else if (l.x0 >= mid - 6) held[1].push({ ...l, col: 2 });
    else { flush(); out.push({ ...l, col: 0 }); }
  }
  flush();
  return out;
}

const lineText = (l) => l.cells.map((c) => c.runs.map((r) => r.text).join('')).join(' ');

/** pages: [{ width, lines }], fonts: id -> its name in the file. Gives the document handbookLook reads. */
export function pagesToDoc(pages, fonts = {}) {
  // The same line at the same height on most pages is a page header or footer.
  const foot = new Map();
  const mark = (l) => `${Math.round(l.y / 4)}|${lineText(l).replace(/\d+/g, '#').trim()}`;
  for (const p of pages) for (const k of new Set(p.lines.map(mark))) foot.set(k, (foot.get(k) || 0) + 1);
  const repeats = (l) => foot.get(mark(l)) >= Math.max(3, pages.length * 0.4);

  const letters = new Map();
  for (const p of pages) for (const l of p.lines) for (const r of l.cells.flatMap((c) => c.runs)) letters.set(r.font, (letters.get(r.font) || 0) + r.text.length);
  const bodyFont = [...letters].sort((a, b) => b[1] - a[1])[0]?.[0];
  const named = Object.values(fonts).some((n) => /bold|black|heavy/i.test(n || ''));
  const isBold = (r, whole) => (named ? /bold|black|heavy/i.test(fonts[r.font] || '') : whole && r.font !== bodyFont);   // some printers hide the names: a line all in another font stands out
  const style = (cell, whole) => cell.map((r) => ({
    type: 'text', text: r.text.replace(/\u00a0/g, ' '),
    marks: [{ type: 'textStyle', attrs: { fontSize: `${Math.round(r.size)}pt` } }, ...(isBold(r, whole) ? [{ type: 'bold' }] : []), ...(/italic|oblique/i.test(fonts[r.font] || '') ? [{ type: 'italic' }] : [])],
  }));

  const content = [];
  let para = null;            // { node, last, kind, x0 }
  pages.forEach((page, no) => {
    const lines = readingOrder(page.lines.filter((l) => !repeats(l)), page.width);
    const edge = {};
    for (const l of lines) edge[l.col] = Math.max(edge[l.col] || 0, l.x1);
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      const text = lineText(l).trim();
      let n = i;
      while (l.cells.length > 1 && lines[n + 1]?.cells.length === l.cells.length && lines[n + 1].col === l.col) n += 1;
      if (n > i && !BULLET.test(text)) {
        content.push({ type: 'table', content: lines.slice(i, n + 1).map((row) => ({ type: 'tableRow', content: row.cells.map((c) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: style(c.runs, false) }] })) })) });
        para = null;
        i = n;
        continue;
      }
      const all = l.cells.flatMap((c) => c.runs);
      const whole = all.every((r) => r.font === all[0].font);
      const inline = style(l.cells.reduce((a, c) => [...a, ...(a.length ? [{ ...c.runs[0], text: ' ' }] : []), ...c.runs], []), whole);
      const kind = `${Math.round(l.size)}${whole && all.every((r) => isBold(r, true)) ? 'b' : ''}`;
      const prev = para?.last;
      const together = prev && prev.page === no && prev.col === l.col;
      const ended = prev && /[.!?:\u201d"]$/.test(lineText(prev).trim());
      const short = prev && prev.x1 < prev.edge - l.size * 1.5;
      let joins = !!prev && !BULLET.test(text);
      if (joins && together) joins = prev.y - l.y < l.size * GAP && (para.bullet ? l.x0 > para.x0 + 4 : kind === para.kind && !(ended && short));
      else if (joins) joins = !ended && /^[a-z(]/.test(text);
      if (joins) {
        const end = para.node.content[para.node.content.length - 1];
        if (!/[\s-]$/.test(end.text)) end.text += ' ';
        para.node.content.push(...inline);
      } else {
        para = { node: { type: 'paragraph', content: inline }, kind, bullet: BULLET.test(text), x0: l.x0 };
        content.push(para.node);
      }
      para.last = { ...l, page: no, edge: edge[l.col] };
    }
  });
  return { type: 'doc', content };
}

async function readPdf(file) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = [];
  const fonts = {};
  for (let n = 1; n <= pdf.numPages; n += 1) {
    const page = await pdf.getPage(n);
    await page.getOperatorList();                                    // this is what loads the fonts' names
    const { items } = await page.getTextContent();
    for (const id of new Set(items.map((i) => i.fontName))) if (id && !fonts[id] && page.commonObjs.has(id)) fonts[id] = page.commonObjs.get(id)?.name || '';
    pages.push({ width: page.getViewport({ scale: 1 }).width, lines: pageLines(items) });
    page.cleanup();
  }
  return pagesToDoc(pages, fonts);
}

/** HR's file as { title, summary, blocks, warnings }. `uploadImage(bytes, type, n)` gives a picture its address. */
export async function readHandbookFile(file, { uploadImage } = {}) {
  const name = (file?.name || '').toLowerCase();
  if (file.size > MAX_BYTES) throw new Error('That file is larger than 15 MB.');
  if (name.endsWith('.json')) {
    let data = null;
    try { data = JSON.parse(await file.text()); } catch { /* said below */ }
    if (data?.blocks?.type !== 'doc') throw new Error('That is not a handbook file.');
    return { title: data.title, summary: data.summary, blocks: data.blocks, warnings: [] };
  }
  let doc;
  let lost = 0;
  const picture = async (...args) => { const url = await uploadImage?.(...args); if (!url) lost += 1; return url || ''; };
  const warnings = [];
  if (name.endsWith('.pdf')) {
    doc = await readPdf(file);
    warnings.push('A PDF does not say what is a heading, a list or a table. Check them against the PDF. Pictures and links are not read.');
  } else if (name.endsWith('.docx')) {
    const { importDocumentFile } = await import('../../lib/docBuilderImport');
    const read = await importDocumentFile(file, { uploadImage: picture });
    warnings.push(...(read.warnings || []));
    if (lost) warnings.push(`${lost} picture${lost === 1 ? '' : 's'} could not be added. Add ${lost === 1 ? 'it' : 'them'} again in the editor.`);
    doc = read.json;
    if (!doc) {
      const [{ generateJSON }, { BODY_EXTENSIONS }] = await Promise.all([import('@tiptap/core'), import('../../lib/docBuilderSchema')]);
      doc = generateJSON(read.html || '<p></p>', BODY_EXTENSIONS);
    }
  } else throw new Error('Choose a Word (.docx) or PDF file.');
  const blocks = handbookLook(doc);
  if (!docText(blocks).trim()) throw new Error('No words could be read from that file. It may be a scan.');
  return { title: 'Employee Handbook', summary: '', blocks, warnings };
}
