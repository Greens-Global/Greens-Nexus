// @vitest-environment jsdom
// Leaving a document halfway and coming back to it (Neil, 12/22/2026).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: '' }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => ({
    getViewport: () => ({ width: 600, height: 800, convertToViewportRectangle: r => r }),
    render: () => ({ promise: Promise.resolve() }),
    getAnnotations: async () => [
      { subtype: 'Link', url: 'https://dir.ca.gov/notice.pdf', rect: [60, 80, 180, 100] },
      { subtype: 'Link', rect: [0, 0, 10, 10] },          // unsafe address: pdf.js gives no url
    ],
  }) }) }),
}));

// A packet draws several PDFs at once, which vitest's pdf.js mock cannot do
// (the second gets the real library), so its pages are one-line stand-ins.
vi.mock('./PdfDoc', async (original) => {
  const { useEffect } = await import('react');
  const Page = ({ onPageCount, renderOverlay, firstPage = 1, totalPages = 0, links }) => {
    useEffect(() => { onPageCount?.(1); }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-links={links ? '' : undefined}><span>{`Page ${firstPage} of ${totalPages || 1}`}</span>{renderOverlay?.(0)}</div>;
  };
  return { PdfDoc: Page, RealPdfDoc: (await original()).PdfDoc };
});

const { SigningDoc } = await import('../ESign');
const { RealPdfDoc } = await import('./PdfDoc');

const field = (id, y, extra = {}) => ({ id, type: 'text', role: 'a', page: 0, x: 0.1, y, w: 0.3, h: 0.03, label: id, ...extra });
// Listed out of page order, the way a sender may have placed them.
const payload = {
  partyId: 'p1', requestId: 'r1', title: 'Packet', status: 'pending', source: 'pdf', myTurn: true, myRole: 'a',
  myPartyRole: 'signer', myName: 'Ana Diaz', myStatus: 'viewed', parties: [], gate: '', consentAt: 'x', otpChannels: [],
  pdfUrl: '/a.pdf',
  fields: [field('Phone', 0.6), field('Nickname', 0.2, { required: false }), field('SSN', 0.4, { format: 'ssn', sensitive: true })],
  documents: [{ id: 'd1', title: 'W-4', pdfUrl: '/b.pdf', fields: [] }],
};

beforeEach(() => {
  HTMLCanvasElement.prototype.getContext = () => ({ setTransform() {}, scale() {}, drawImage() {}, fillRect() {} });
  HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AA';
  Element.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn();
  global.fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1), blob: async () => new Blob() }));
});
afterEach(() => { vi.useRealTimers(); cleanup(); });

const mount = (props = {}, pl = payload) => render(
  <SigningDoc payload={pl} busy={false} onSubmit={vi.fn()} onDecline={vi.fn()} onAct={vi.fn()} historyApi={async () => []} {...props} />);

describe('answers save as they are typed', () => {
  it('sends them a few seconds after the last change, and at once when the page is hidden', async () => {
    const saveApi = vi.fn(async () => ({ ok: true }));
    mount({ saveApi });
    const box = await screen.findByPlaceholderText('Phone');
    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: '949' } });
    fireEvent.change(box, { target: { value: '949 555' } });
    expect(saveApi).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect(saveApi).toHaveBeenCalledTimes(1);
    expect(saveApi.mock.calls[0][0]).toEqual({ Phone: '949 555' });
    fireEvent.change(box, { target: { value: '949 555 0100' } });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    delete document.visibilityState;
    expect(saveApi).toHaveBeenLastCalledWith({ Phone: '949 555 0100' }, { keepalive: true });
  });

  it('says so when a save fails', async () => {
    mount({ saveApi: vi.fn(async () => { throw new Error('offline'); }) });
    const box = await screen.findByPlaceholderText('Phone');
    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: '9' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect(document.querySelector('[data-save-line]').textContent).toMatch(/not saved yet/);
  });
});

describe('coming back', () => {
  it('shows what was typed, only a mask of the private answer, and goes to the first empty box', async () => {
    mount({ saveApi: vi.fn() }, { ...payload, myValues: { Nickname: 'Annie' }, savedMasks: { SSN: '***-**-6789' } });
    expect((await screen.findByDisplayValue('Annie'))).toBeTruthy();
    expect(screen.getByPlaceholderText('Saved ***-**-6789').value).toBe('');
    // Nickname and SSN are answered, so it stops at Phone and nothing follows.
    await screen.findByRole('button', { name: /Go to the end of the document/i });
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });
});

describe('Start visits every empty box, down the page', () => {
  it('goes Nickname (optional), SSN, Phone', async () => {
    mount();
    await screen.findByPlaceholderText('Phone');
    fireEvent.click(await screen.findByRole('button', { name: /Start signing/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Next field: SSN/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Next field: Phone/i }));
    await screen.findByRole('button', { name: /Go to the end of the document/i });
  });
});

describe('the pages', () => {
  it('count as one packet, with links on', async () => {
    mount();
    await screen.findByText('Page 1 of 2');
    await screen.findByText('Page 2 of 2');
    expect(document.querySelectorAll('[data-links]')).toHaveLength(2);
  });

  it('open their links in a new tab, and skip an unsafe address', async () => {
    render(<RealPdfDoc url="/a.pdf" links />);
    const link = await screen.findByRole('link', { name: /dir\.ca\.gov/ });
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    expect(link.style.left).toBe('10%');
  });

  it('carry no links where a click places a field', async () => {
    render(<RealPdfDoc url="/a.pdf" />);
    await screen.findByText('Page 1 of 1');
    await waitFor(() => expect(screen.queryByRole('link')).toBeNull());
  });
});
