// Sheets on paper (Neil, 12/01/2026): a tab or the workbook as a PDF, the
// Print panel, and the File menu's three ways out - a file, the printer and
// Nexus Sign.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { PDFDocument } from 'pdf-lib';
import { SheetEditor, seedSheetDoc } from './index.js';
import { createEngine } from './formula/eval.js';
import { buildCtx, writeCells, newTabSnapshot, setExtra, extraOf, setTabMeta, styleRange, rangeIds } from './model.js';
import { colIndex } from './formula/parse.js';
import { parseInput } from './format.js';
import { planTab, paginate, sheetPdf, cleanText, hexRgb, readPrintSetup, savePrintSetup, MAX_PAGES } from './pdf.js';
import { PrintPanel } from './panels.jsx';

// jsdom has no canvas: the page renderer is the app's own (notes/board/pdfPage),
// stood in for here by one that says which PDF it was handed.
vi.mock('../notes/board/pdfPage', () => ({
  renderPdfPage: vi.fn(async (src) => ({ blob: new Blob(['png']), width: 792, height: 612, page: 1, pages: 1, from: src })),
}));

function book(tabs, rows = 60, cols = 12) {
  const names = Object.keys(tabs);
  const snap = { type: 'nexus-sheet', v: 1, tabs: names.map((n) => newTabSnapshot(n, rows, cols)) };
  const doc = seedSheetDoc(snap);
  const ids = Object.fromEntries(snap.tabs.map((t) => [t.name, t.id]));
  for (const n of names) {
    writeCells(doc, ids[n], Object.entries(tabs[n]).map(([ref, val]) => {
      const r = Number(ref.match(/\d+/)[0]) - 1, c = colIndex(ref.match(/[A-Z]+/)[0]);
      const p = typeof val === 'object' ? val : typeof val === 'number' ? { v: val } : parseInput(val);
      return { r, c, v: p.v ?? null, f: p.f || null, s: p.s || (p.nf ? { nf: p.nf, d: p.d } : undefined) };
    }));
  }
  return { doc, ids };
}
const plan = (doc, tabId, values) => {
  const ctx = buildCtx(doc);
  return planTab(ctx, createEngine(ctx), ctx.tabById(tabId), values);
};
const textAt = (p, ref) => { const r = Number(ref.match(/\d+/)[0]) - 1, c = colIndex(ref.match(/[A-Z]+/)[0]); return p.cells.find((x) => x.r === r && x.c === c)?.text; };
const RENT = { A1: 'Unit', B1: 'Rent', A2: '5x10', B2: '$120.00', A3: '10x10', B3: '$185.50', A4: '10x20', B4: '$240.00', A5: 'Total', B5: '=SUM(B2:B4)' };

describe('what a tab puts on paper', () => {
  it('prints what the grid shows: formats, a formula as its answer, out to the last used cell', () => {
    const { doc, ids } = book({ Rents: RENT });
    const p = plan(doc, ids.Rents);
    expect(p.rows).toHaveLength(5);
    expect(p.cols).toHaveLength(2);
    expect(textAt(p, 'B2')).toBe('$120.00');
    expect(textAt(p, 'B5')).toBe('545.5');
    expect(p.cells.find((x) => x.r === 4 && x.c === 1).align).toBe('right');
    expect(p.cells.find((x) => x.r === 0 && x.c === 0).align).toBe('left');
  });
  it('an empty tab has nothing to print', () => {
    const { doc, ids } = book({ Blank: {} });
    expect(plan(doc, ids.Blank)).toBeNull();
  });
  it('leaves out rows hidden by hand and rows the filter hides', () => {
    const { doc, ids } = book({ Rents: RENT });
    const t = buildCtx(doc).tabById(ids.Rents);
    extraOf(doc, 'hidden', ids.Rents).set(t.rows[3], true);
    setExtra(doc, 'filter', ids.Rents, 'f', { r: t.rows[0], c1: t.cols[0], c2: t.cols[1], crit: { [t.cols[0]]: { hide: ['5x10'] } } });
    const p = plan(doc, ids.Rents);
    expect(p.rows.map((x) => x.r)).toEqual([0, 2, 4]);
    expect(p.cells.some((x) => x.text === '5x10' || x.text === '10x20')).toBe(false);
  });
  it('draws a merged block once, from its corner', () => {
    const { doc, ids } = book({ S: { A1: 'Fairfield Rent Roll', A2: 'Unit', B2: 'Rent' } });
    const t = buildCtx(doc).tabById(ids.S);
    setExtra(doc, 'merges', ids.S, `${t.rows[0]}.${t.cols[0]}`, { r2: t.rows[0], c2: t.cols[2] });
    const p = plan(doc, ids.S);
    const title = p.cells.find((x) => x.text === 'Fairfield Rent Roll');
    expect([title.c, title.c2]).toEqual([0, 2]);
    expect(p.cols).toHaveLength(3);
  });
  it('fills a {{variable}} in and counts the charts it cannot draw', () => {
    const { doc, ids } = book({ S: { A1: 'Prepared for {{company_name}}' } });
    const t = buildCtx(doc).tabById(ids.S);
    setExtra(doc, 'charts', ids.S, 'ch1', { type: 'pie', range: rangeIds(t, { r1: 0, c1: 0, r2: 1, c2: 1 }), x: 10, y: 10, w: 400, h: 300 });
    const p = plan(doc, ids.S, { company_name: 'Greens Storage' });
    expect(textAt(p, 'A1')).toBe('Prepared for Greens Storage');
    expect(p.charts).toBe(1);
  });
  it('counts the frozen rows that are still showing', () => {
    const { doc, ids } = book({ Rents: RENT });
    setTabMeta(doc, ids.Rents, { frozenRows: 1 });
    expect(plan(doc, ids.Rents).frozen).toBe(1);
  });
});

describe('pages', () => {
  const rows = (n, frozen = 0) => ({ frozen, rows: Array.from({ length: n }, (_, r) => ({ r, h: 24 })) });
  it('runs on to as many pages as the rows need', () => {
    const pages = paginate(rows(50), 180, 0.75);        // ten 18-point rows a page
    expect(pages.map((p) => p.length)).toEqual([10, 10, 10, 10, 10]);
    expect(pages[4][9]).toBe(49);
  });
  it('repeats the frozen rows at the top of every later page', () => {
    const pages = paginate(rows(25, 1), 180, 0.75);
    expect(pages[0].slice(0, 2)).toEqual([0, 1]);
    expect(pages[1].slice(0, 2)).toEqual([0, 10]);
    expect(pages[2][0]).toBe(0);
    expect(pages.flat().filter((i) => i !== 0)).toHaveLength(24);
  });
  it('does not repeat frozen rows that would take more than half the page', () => {
    const pages = paginate(rows(30, 6), 180, 0.75);
    expect(pages[1][0]).toBe(10);
  });
});

describe('the PDF', () => {
  it('is a real PDF: letter landscape by default, portrait when asked, named after the sheet', async () => {
    const { doc, ids } = book({ Rents: RENT });
    const out = await sheetPdf(doc, 'Fairfield Rent Roll', { tabId: ids.Rents });
    expect(out.name).toBe('Fairfield Rent Roll.pdf');
    expect(out.pages).toBe(1);
    const pdf = await PDFDocument.load(out.bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getPage(0).getSize()).toEqual({ width: 792, height: 612 });
    expect(pdf.getTitle()).toBe('Fairfield Rent Roll');
    const tall = await sheetPdf(doc, 'Fairfield Rent Roll', { tabId: ids.Rents, orientation: 'portrait' });
    expect((await PDFDocument.load(tall.bytes)).getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  });
  it('This Tab prints one tab, Every Tab prints them all and skips the empty ones', async () => {
    const { doc, ids } = book({ Rents: RENT, Notes: { A1: 'Call the vendor' }, Blank: {} });
    expect((await sheetPdf(doc, 'Book', { tabId: ids.Notes })).pages).toBe(1);
    expect((await sheetPdf(doc, 'Book', { tabId: ids.Rents, what: 'all' })).pages).toBe(2);
  });
  it('a long list runs over several pages', async () => {
    const cells = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`A${i + 1}`, i + 1]));
    const { doc, ids } = book({ Long: cells }, 250, 4);
    const out = await sheetPdf(doc, 'Long', { tabId: ids.Long });
    expect(out.pages).toBeGreaterThan(5);
    expect((await PDFDocument.load(out.bytes)).getPageCount()).toBe(out.pages);
  });
  it('fits a wide sheet to the page width instead of cutting columns off', async () => {
    const cells = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${String.fromCharCode(65 + (i % 26))}${i < 26 ? 1 : 2}`, `Col ${i}`]));
    const { doc, ids } = book({ Wide: cells }, 10, 26);
    expect((await sheetPdf(doc, 'Wide', { tabId: ids.Wide })).pages).toBe(1);
  });
  it('an empty sheet still makes one page that says so', async () => {
    const { doc, ids } = book({ Blank: {} });
    expect((await sheetPdf(doc, 'Blank', { tabId: ids.Blank })).pages).toBe(1);
  });
  it('never fails on words the PDF font cannot hold, wrapped text, colors, borders and checkboxes', async () => {
    const { doc, ids } = book({ S: {
      A1: 'Rent ₹5,000 — “quoted” 日本', A2: { v: 'A long note that has to wrap across more than one line in its cell', s: { wrap: true, bg: '#fff3cd', fc: '#7a4b00', b: true, i: true, u: true, st: true } },
      A3: { v: 12.5, s: { bt: 'thick #000', bb: 'dashed #f00', bl: 'thin', br: 'dotted #00f', ha: 'center', va: 'middle' } }, A4: { v: 123456789012345, s: { nf: 'currency', d: 2 } }, A5: '=1/0', B5: true,
    } });
    const t = buildCtx(doc).tabById(ids.S);
    setExtra(doc, 'dv', ids.S, 'dv1', { range: rangeIds(t, { r1: 4, c1: 1, r2: 4, c2: 1 }), kind: 'checkbox' });
    expect(plan(doc, ids.S).cells.find((x) => x.r === 4 && x.c === 1).check).toBe(true);
    styleRange(doc, ids.S, { r1: 5, c1: 0, r2: 5, c2: 1 }, { bg: '#eee' });
    const out = await sheetPdf(doc, 'Odd — Names', { tabId: ids.S, gridlines: false });
    expect((await PDFDocument.load(out.bytes)).getPageCount()).toBe(1);
  });
  it('refuses a print run past the page limit and says how to bring it down', async () => {
    const cells = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`A${i * 50 + 1}`, 1]));
    const { doc, ids } = book({ Huge: cells }, 20000, 2);
    await expect(sheetPdf(doc, 'Huge', { tabId: ids.Huge })).rejects.toThrow(String(MAX_PAGES));
  });
  it('plain helpers', () => {
    expect(cleanText('a – b… ₹500 é 中')).toBe('a - b... Rs 500 é ');
    expect(hexRgb('#fff')).toEqual([1, 1, 1]);
    expect(hexRgb('#1f7a3d').map((x) => Math.round(x * 255))).toEqual([31, 122, 61]);
    expect(hexRgb('url(x)')).toBeNull();
  });
});

describe('the print setup is remembered', () => {
  beforeEach(() => window.localStorage.clear());
  it('starts on this tab, landscape, gridlines on, and keeps what was chosen', () => {
    expect(readPrintSetup()).toEqual({ what: 'tab', orientation: 'landscape', gridlines: true });
    savePrintSetup({ what: 'all', orientation: 'portrait', gridlines: false });
    expect(readPrintSetup()).toEqual({ what: 'all', orientation: 'portrait', gridlines: false });
    window.localStorage.setItem('nexus.sheet.print', '{not json');
    expect(readPrintSetup()).toEqual({ what: 'tab', orientation: 'landscape', gridlines: true });
  });
});

describe('File > Download as PDF, Print and Send For Signature', () => {
  beforeEach(() => window.localStorage.clear());
  const open = (props = {}) => {
    const { doc } = book({ Rents: RENT, Notes: { A1: 'x' } }, 100, 26);
    render(<SheetEditor doc={doc} canEdit title="Fairfield Rent Roll" me={{ email: 'pat@example.com', name: 'Pat Lee' }} {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'File' }));
  };
  it('offers the PDF and Print to everyone, Send For Signature where the sheet can be sent', () => {
    open();
    expect(screen.getByRole('menuitem', { name: 'Download as PDF' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Print...' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Send For Signature...' })).toBeNull();
  });
  it('Send For Signature asks what to send, then hands over a PDF of that choice', async () => {
    const onSendForSignature = vi.fn();
    open({ onSendForSignature });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Send For Signature...' }));
    const panel = screen.getByRole('dialog', { name: 'Send For Signature' });
    expect(panel.textContent).toContain('stays yours to change');
    fireEvent.click(screen.getByLabelText('Every Tab'));
    fireEvent.click(screen.getByLabelText('Portrait'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue To Nexus Sign' })); });
    await waitFor(() => expect(onSendForSignature).toHaveBeenCalledTimes(1));
    const out = onSendForSignature.mock.calls[0][0];
    expect(out.name).toBe('Fairfield Rent Roll.pdf');
    expect(out.pages).toBe(2);
    expect((await PDFDocument.load(out.bytes)).getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(readPrintSetup()).toEqual({ what: 'all', orientation: 'portrait', gridlines: true });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Send For Signature' })).toBeNull());
  });
  it('Print opens the setup with Print and Download PDF; a one-tab sheet is not asked which tab', () => {
    open();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Print...' }));
    const panel = screen.getByRole('dialog', { name: 'Print' });
    expect(panel.querySelector('button.primary-btn').textContent).toBe('Print');
    expect(screen.getByRole('button', { name: 'Download PDF' })).toBeTruthy();
    expect(screen.getByLabelText(/This Tab/)).toBeTruthy();
  });
});

describe('the Print panel shows the page before it goes out', () => {
  const setup = { what: 'tab', orientation: 'landscape', gridlines: true };
  beforeEach(() => { URL.createObjectURL = vi.fn(() => 'blob:page'); URL.revokeObjectURL = vi.fn(); });

  it('draws the first page for the setup on screen and again when the paper turns', async () => {
    const onPreview = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), pages: 3 }));
    render(<PrintPanel mode="sign" setup={setup} onPreview={onPreview} onRun={() => {}} onClose={() => {}} />);
    expect(screen.getByText('Drawing the first page...')).toBeTruthy();
    const img = await screen.findByAltText('The first page as it will print');
    expect(img.getAttribute('src')).toBe('blob:page');
    expect(onPreview).toHaveBeenLastCalledWith({ what: 'tab', orientation: 'landscape', gridlines: true });
    expect(screen.getByText('Page 1 of 3 - the first page is shown')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Portrait'));
    await waitFor(() => expect(onPreview).toHaveBeenLastCalledWith({ what: 'tab', orientation: 'portrait', gridlines: true }));
    fireEvent.click(screen.getByLabelText('Show Gridlines'));
    await waitFor(() => expect(onPreview).toHaveBeenLastCalledWith({ what: 'tab', orientation: 'portrait', gridlines: false }));
  });

  it('says so when the page cannot be drawn, and the buttons still work', async () => {
    const onRun = vi.fn();
    render(<PrintPanel setup={setup} onPreview={async () => { throw new Error('Nothing to print on this sheet.'); }} onRun={onRun} onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Nothing to print on this sheet.');
    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    expect(onRun).toHaveBeenCalledWith('print', setup);
  });

  it('keeps the paper choices out of the unsaved-changes question', () => {
    render(<PrintPanel setup={setup} onRun={() => {}} onClose={() => {}} />);
    expect(screen.getByLabelText('Portrait').closest('[data-nx-noguard]')).toBeTruthy();
  });
});
