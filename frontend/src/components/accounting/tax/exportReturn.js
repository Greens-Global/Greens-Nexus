// One return as a workpaper (Neil, 12/22/2026): the Excel file to send a
// preparer, and the PDF to keep with the return. Both are the lines on screen -
// built in the browser, figures from the same `sections`.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { downloadBlob } from '../reportModel';
import { INK, MUTED, RULE, clean, fit } from '../reportPdf';
import { S, buildStatementWorkbook } from '../reportExcel';
import { formatDate } from '../../../lib/datetime';
import { fig } from './FormTable';

const fileName = (name, year, ext) => `${name.replace(/[^A-Za-z0-9]+/g, '-').replace(/-+$/, '')}-${year}-Tax-Return.${ext}`;
const used = (sections) => sections.map((s) => ({ ...s, lines: s.lines.filter((l) => !l.empty) })).filter((s) => s.lines.length);

/** The sheet: line, what it asks for, each figure, then the accounts under it with their own. Exported for the test. */
export function returnCells({ name, year, sub, sections, columns }) {
  const rows = [[{ text: `${name} - ${year} Tax Return`, s: S.title }], [{ text: sub, s: S.muted }], []];
  rows.push([{ text: 'Line', s: S.header }, { text: '', s: S.header }, ...columns.map((c) => ({ text: c.label, s: S.headerNum })), { text: 'In the Books', s: S.headerNum }]);
  const headerRow = rows.length;
  used(sections).forEach((s) => {
    rows.push([{ text: s.title, s: S.sectionText }, { text: '', s: S.sectionText }]);
    s.lines.forEach((l) => {
      rows.push([{ text: l.num, s: l.calc ? S.bold : S.text }, { text: l.label, s: l.calc ? S.bold : S.text }, ...columns.map((c) => { const v = c.value(l); return v === null || v === undefined ? { text: '' } : { num: Math.round(v), s: l.calc ? S.numTotal : S.num }; })]);
      (l.accounts || []).forEach((a) => rows.push([{ text: '' }, { text: `    ${a.code} ${a.title.trim()}${a.meals ? ' (half is deductible)' : ''}`, s: S.muted }, ...columns.map(() => ({ text: '' })), { num: a.amount, s: S.num }]));
    });
  });
  return { rows, headerRow, widths: [9, 52, ...columns.map(() => 17), 17] };
}
export async function exportExcel({ name, year, sub, sections, columns }) {
  const bytes = await buildStatementWorkbook({ title: `${name} - ${year} Tax Return`, result: { def: { label: 'Tax Return' } }, laid: returnCells({ name, year, sub, sections, columns }) });
  downloadBlob(fileName(name, year, 'xlsx'), new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
}

export async function returnPdf({ name, year, sub, verdict, sections, columns, why = {}, questions = [], notes = {} }) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica); const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  doc.setTitle(clean(`${name} - ${year} Tax Return`)); doc.setCreator('Greens Nexus');
  const W = 612; const H = 792; const M = 50; const COL = columns.length > 3 ? 66 : 82; const figures = COL * columns.length;
  let page; let y;
  const text = (t, x, size, f = font, color = INK) => page.drawText(clean(t), { x, y, size, font: f, color });
  const right = (t, x, size, f = font, color = INK) => { const s = clean(t); page.drawText(s, { x: x - f.widthOfTextAtSize(s, size), y, size, font: f, color }); };
  const colX = (i) => W - M - COL * (columns.length - 1 - i);
  let heads = true;
  const next = (first = false) => {
    page = doc.addPage([W, H]); y = H - M;
    if (first) return;
    text(`${name}, ${year}`, M, 9, font, MUTED); y -= 16; if (heads) columns.forEach((c, i) => right(c.label, colX(i), 8, font, MUTED)); y -= 14;
  };
  const room = (n) => { if (y - n < M + 14) next(); };
  const wrap = (t, size, width, f = font) => { const out = []; let line = ''; clean(t).split(/\s+/).forEach((w) => { const l = line ? `${line} ${w}` : w; if (f.widthOfTextAtSize(l, size) > width && line) { out.push(line); line = w; } else line = l; }); if (line) out.push(line); return out; };
  next(true);
  text(name, M, 18, bold); y -= 16; text(`${year} tax return. ${sub}`, M, 10, font, MUTED); y -= 20;
  wrap(verdict, 11, W - M * 2).forEach((l) => { text(l, M, 11); y -= 15; }); y -= 8;
  columns.forEach((c, i) => right(c.label, colX(i), 8, font, MUTED)); y -= 4;
  used(sections).forEach((s) => {
    room(50); y -= 18; text(s.title, M, 12, bold); y -= 6; page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.8, color: INK }); y -= 14;
    s.lines.forEach((l) => {
      room(16); const total = l.calc && (s.key !== 'M1' || /^m(8|9|10)$/.test(l.id)); const f = total ? bold : font; const label = fit(f, 9.5, l.label, W - M * 2 - figures - 40);
      if (total) page.drawLine({ start: { x: M, y: y + 11 }, end: { x: W - M, y: y + 11 }, thickness: 0.4, color: RULE });
      text(l.num, M, 9, font, MUTED); text(label, M + 32, 9.5, f);
      const from = M + 38 + f.widthOfTextAtSize(label, 9.5); const to = colX(0) - COL + 12;
      if (to > from + 6) page.drawLine({ start: { x: from, y: y + 1.5 }, end: { x: to, y: y + 1.5 }, thickness: 0.7, dashArray: [0.7, 2.4], color: rgb(0.62, 0.65, 0.7) });
      columns.forEach((c, i) => { const v = c.value(l); if (v !== null && v !== undefined) right(fig(v), colX(i), 9.5, f, c.key === 'cpa' && l.same === false ? rgb(0.71, 0.33, 0.04) : c.quiet ? MUTED : INK); });
      y -= 15;
      const said = l.same === false && (why[l.id]?.text || '');
      if (said) wrap(said, 8.5, W - M * 2 - figures - 40).forEach((t) => { room(11); y += 3; text(t, M + 32, 8.5, font, MUTED); y -= 14; });
    });
  });
  if (questions.length) {
    heads = false; room(60); y -= 20; text('Worth Asking', M, 12, bold); y -= 6; page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.8, color: INK }); y -= 15;
    questions.forEach((q) => { room(40); wrap(q.title, 9.5, W - M * 2, bold).forEach((t) => { text(t, M, 9.5, bold); y -= 13; }); wrap(`${q.text}${notes[q.key]?.text ? ` Our note: ${notes[q.key].text}` : ''}`, 9, W - M * 2).forEach((t) => { room(12); text(t, M, 9, font, MUTED); y -= 12; }); y -= 6; });
  }
  doc.getPages().forEach((p, i, all) => { p.drawText(clean(`From the books on ${formatDate(new Date())}. A working paper, not a filed return.`), { x: M, y: 28, size: 8, font, color: MUTED }); const t = `${i + 1} of ${all.length}`; p.drawText(t, { x: W - M - font.widthOfTextAtSize(t, 8), y: 28, size: 8, font, color: MUTED }); });
  return doc.save();
}
export async function exportPdf(args) { downloadBlob(fileName(args.name, args.year, 'pdf'), new Blob([await returnPdf(args)], { type: 'application/pdf' })); }
export async function printReturn(args) { const { printPdf } = await import('../../../lib/printPdf'); printPdf(await returnPdf(args)); }
