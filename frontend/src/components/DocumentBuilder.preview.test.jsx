import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor, fireEvent, screen, within } from '@testing-library/react';

// Preview in the Document Builder (Neil, 12/01/2026): one toolbar row that
// ends in Send for Signature, one Export menu where four buttons stood, the
// page drawn by Nexus (not the browser's PDF viewer), and Print that prints
// the PDF itself.
const api = vi.hoisted(() => ({
  getDocument: vi.fn(), updateDocument: vi.fn(async () => ({})), getDocLetterheads: vi.fn(async () => []),
  getDocVariables: vi.fn(async () => []), getEmployees: vi.fn(async () => []),
  exportDocumentPdf: vi.fn(), exportDocumentDocx: vi.fn(), documentSigningPdf: vi.fn(),
}));
vi.mock('../api', () => ({ api: new Proxy(api, { get: (t, k) => (k in t ? t[k] : async () => []) }) }));
vi.mock('./EgnyteBrowser', () => ({ default: () => <div /> }));
const printPdf = vi.hoisted(() => vi.fn());
vi.mock('../lib/printPdf', () => ({ printPdf }));
// jsdom draws no PDF: the page drawer is stood in for by one that says what
// it was handed and reports three pages, the second in view.
vi.mock('./esign/PdfDoc', () => {
  const PdfDoc = ({ file, zoom, labels, onPageInView }) => {
    React.useEffect(() => { onPageInView?.(1, 3); }, []);  // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="pages" data-bytes={file?.size || 0} data-zoom={zoom} data-labels={String(labels)} />;
  };
  return { PdfDoc, default: PdfDoc };
});

const DocumentBuilder = (await import('./DocumentBuilder')).default;
const PDF = new Blob(['%PDF-1.4 preview'], { type: 'application/pdf' });

async function preview() {
  render(<DocumentBuilder docId="d1" kind="document" onClose={() => {}} toastErr={() => {}} toastOk={() => {}} />);
  await waitFor(() => expect(document.querySelector('.doc-page .ProseMirror')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: /Preview & Send/ }));
  return screen.findByTestId('pages');
}
const head = () => document.querySelector('.nx-docb-head');
const headButtons = () => [...head().querySelectorAll('button')].map((b) => (b.textContent.trim() || b.getAttribute('aria-label') || b.title).trim());

beforeEach(() => {
  try { localStorage.clear(); } catch { /* ignore */ }
  for (const f of [api.exportDocumentPdf, api.exportDocumentDocx, api.documentSigningPdf, printPdf]) f.mockReset();
  api.getDocument.mockResolvedValue({
    id: 'd1', title: 'Vendor Service Agreement', letterheadId: '', employeeId: '', entityId: '', mergeOverrides: {}, fieldDefs: [], status: 'draft',
    currentVersion: 1, access: 'owner', sharedWith: [],
    content: { pages: [{ id: 'p1', json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }] } }], header: null, footer: null },
  });
  api.exportDocumentPdf.mockResolvedValue({ blob: PDF, filename: 'Vendor Service Agreement.pdf' });
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});

describe('Preview in the Document Builder', () => {
  it('is one row: the way back first, Send for Signature last, one Export button', async () => {
    await preview();
    const names = headButtons();
    expect(names).toEqual(['Close', 'Back to Edit', 'Share', 'Print', 'Export', 'Version History', 'Full Screen', 'Send for Signature']);
    for (const gone of ['Export PDF', 'Export DOCX', 'Open in Word', 'Save as Template']) {
      expect(within(head()).queryByRole('button', { name: gone })).toBeNull();
    }
  });

  it('draws the page itself, with the page in view and the zoom in one quiet line', async () => {
    const pages = await preview();
    expect(document.querySelector('iframe[title="Document Preview"]')).toBeNull();
    expect(Number(pages.getAttribute('data-bytes'))).toBe(PDF.size);
    expect(pages.getAttribute('data-labels')).toBe('false');
    expect(await screen.findByText('Page 2 of 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom In' }));
    expect(screen.getByText('110%')).toBeTruthy();
    expect(screen.getByTestId('pages').getAttribute('data-zoom')).toBe('1.1');
  });

  it('keeps every export under Export', async () => {
    api.exportDocumentDocx.mockResolvedValue({ blob: new Blob(['docx']), filename: 'a.docx' });
    await preview();
    fireEvent.click(within(head()).getByRole('button', { name: 'Export' }));
    const menu = await screen.findByRole('menu', { name: 'Export' });
    expect([...menu.querySelectorAll('[role=menuitem]')].map((b) => b.textContent.trim()))
      .toEqual(['Export PDF', 'Export DOCX', 'Open in Word', 'Save as Template']);
    api.exportDocumentPdf.mockClear();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Export PDF' }));
    await waitFor(() => expect(api.exportDocumentPdf).toHaveBeenCalledWith('d1'));
    await waitFor(() => expect(screen.queryByRole('menu', { name: 'Export' })).toBeNull());
  });

  it('Print prints the PDF on screen', async () => {
    await preview();
    fireEvent.click(within(head()).getByRole('button', { name: 'Print' }));
    expect(printPdf).toHaveBeenCalledTimes(1);
    expect(printPdf.mock.calls[0][0].size).toBe(PDF.size);
  });

  it('Back to Edit returns to the editor and lets the PDF go', async () => {
    await preview();
    fireEvent.click(within(head()).getByRole('button', { name: 'Back to Edit' }));
    await waitFor(() => expect(screen.queryByTestId('pages')).toBeNull());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
    expect(screen.getByRole('button', { name: /Preview & Send/ })).toBeTruthy();
  });
});
