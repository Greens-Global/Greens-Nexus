// A sheet leaving Nexus from the library (Neil, 12/01/2026): Download gives
// the workbook, Send For Signature hands Nexus Sign a PDF of every tab - both
// from the saved copy, without opening the sheet.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PDFDocument } from 'pdf-lib';

const api = vi.hoisted(() => ({
  getDocument: vi.fn(), getDocVariables: vi.fn(), documentMergeValues: vi.fn(), getDocumentVersions: vi.fn(),
  exportDocumentPdf: vi.fn(), documentSigningPdf: vi.fn(),
}));
vi.mock('../api', () => ({ api }));

import { newTabSnapshot } from '../sheets/model.js';
import { takePendingOpen } from '../lib/pendingOpen';
import { ESIGN_PREFILL_PENDING } from '../lib/pdfToolsHandoff';
import { sendPdfToSign, sendSavedSheetToSign, downloadSavedSheet } from './sheetOut';
import DocumentSidePanel from '../components/DocumentSidePanel';

function content() {
  const a = newTabSnapshot('Budget', 20, 5), b = newTabSnapshot('Notes', 20, 5);
  a.cells[`${a.rows[0]}.${a.cols[0]}`] = { v: 'Roof' };
  a.cells[`${a.rows[0]}.${a.cols[1]}`] = { v: 18500, s: { nf: 'currency', d: 2 } };
  b.cells[`${b.rows[0]}.${b.cols[0]}`] = { v: 'For {{company_name}}' };
  return { type: 'nexus-sheet', v: 1, tabs: [a, b] };
}
const ROW = { id: 'd1', kind: 'document', docKind: 'sheet', title: 'Roof Budget', status: 'draft', canManage: true, updatedAt: '2026-12-01T10:00:00Z' };
let navigations;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  takePendingOpen(ESIGN_PREFILL_PENDING);
  api.getDocument.mockResolvedValue({ id: 'd1', title: 'Roof Budget', content: content() });
  api.getDocVariables.mockResolvedValue([{ token: 'company_name', label: 'Company' }]);
  api.documentMergeValues.mockResolvedValue({ values: { company_name: 'Greens Storage' } });
  api.getDocumentVersions.mockResolvedValue([]);
  navigations = [];
  window.addEventListener('nexus:navigate', (e) => navigations.push(e.detail));
});

describe('a sheet to Nexus Sign', () => {
  it('leaves a PDF for the Send wizard and goes to the Nexus Sign tab', () => {
    sendPdfToSign({ bytes: new Uint8Array([37, 80, 68, 70]), name: 'Roof Budget.pdf' });
    expect(navigations.at(-1)).toEqual({ view: 'documents', sub: 'documents-esign' });
    const note = takePendingOpen(ESIGN_PREFILL_PENDING);
    expect(note).toMatchObject({ title: 'Roof Budget', source: 'pdf', parties: [] });
    expect(note.file.name).toBe('Roof Budget.pdf');
    expect(note.file.type).toBe('application/pdf');
    // The envelope is a snapshot: nothing ties it back to the sheet, so the sheet is never marked final.
    expect(note.sourceDocumentId).toBeUndefined();
  });
  it('from the library sends every tab of the saved copy', async () => {
    expect(await sendSavedSheetToSign('d1')).toBe(0);
    const note = takePendingOpen(ESIGN_PREFILL_PENDING);
    const bytes = await new Promise((done) => { const r = new FileReader(); r.onload = () => done(new Uint8Array(r.result)); r.readAsArrayBuffer(note.file); });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(2);
    expect(note.title).toBe('Roof Budget');
  });
  it('a sheet that cannot be opened sends nothing', async () => {
    api.getDocument.mockRejectedValue(new Error('You no longer have access to this sheet.'));
    await expect(sendSavedSheetToSign('d1')).rejects.toThrow('no longer have access');
    expect(takePendingOpen(ESIGN_PREFILL_PENDING)).toBeNull();
  });
  it('Download from the library is the whole workbook as .xlsx', async () => {
    const clicks = [];
    const realCreate = document.createElement.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation((tag) => {
      const el = realCreate(tag);
      if (tag === 'a') el.click = () => clicks.push(el.download);
      return el;
    });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    await downloadSavedSheet('d1');
    spy.mockRestore();
    expect(clicks).toEqual(['Roof Budget.xlsx']);
  });
});

describe('the library panel for a sheet', () => {
  it('offers Open, Download, Share and Send For Signature - and still no PDF Tools or page preview', () => {
    render(<DocumentSidePanel row={ROW} folders={[]} onClose={() => {}} onEdit={() => {}} onOrganize={() => {}} />);
    const names = screen.getAllByRole('button').map((b) => b.textContent);
    expect(names).toEqual(expect.arrayContaining(['Open', 'Download', 'Share', 'Send For Signature']));
    expect(names).not.toContain('Open In PDF Tools');
    expect(api.exportDocumentPdf).not.toHaveBeenCalled();
  });
  it('Send For Signature goes to Nexus Sign with the sheet as a PDF', async () => {
    render(<DocumentSidePanel row={ROW} folders={[]} onClose={() => {}} onEdit={() => {}} onOrganize={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send For Signature' }));
    await waitFor(() => expect(navigations.at(-1)).toEqual({ view: 'documents', sub: 'documents-esign' }));
    expect(api.documentSigningPdf).not.toHaveBeenCalled();
    expect(takePendingOpen(ESIGN_PREFILL_PENDING).file.name).toBe('Roof Budget.pdf');
  });
  it('an archived sheet, or one out for signature already, is not offered for sending', () => {
    const { rerender } = render(<DocumentSidePanel row={{ ...ROW, status: 'archived' }} folders={[]} onClose={() => {}} onEdit={() => {}} onOrganize={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Send For Signature' })).toBeNull();
    rerender(<DocumentSidePanel row={{ ...ROW, canManage: false }} folders={[]} onClose={() => {}} onEdit={() => {}} onOrganize={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Send For Signature' })).toBeNull();
  });
});
