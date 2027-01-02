import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// The envelope panel and the shorter send (Neil, 12/01/2026): the document
// beside the trail with every field marked, Send Again, Change Expiration,
// the state as words, "1 party" - and a document that arrives attached opens
// the wizard on Recipients & Fields and lands on its envelope once sent.
const api = vi.hoisted(() => ({
  getSignRequest: vi.fn(), getSignRequestDocument: vi.fn(), getSignAgain: vi.fn(), changeSignExpiration: vi.fn(),
  remindSign: vi.fn(), voidSign: vi.fn(), mySignatures: vi.fn(async () => []), getSignRequests: vi.fn(async () => []),
  getSignTemplates: vi.fn(async () => []), signDrafts: vi.fn(async () => []), getCandidates: vi.fn(async () => []),
  getEsignExcludedCategories: vi.fn(async () => []), getEsignDocumentClasses: vi.fn(async () => [{ code: 'subcontract', label: 'Subcontract', electronicPermitted: true }]),
  sendSignPdf: vi.fn(), getDocTemplates: vi.fn(async () => []), getDocumentTemplates: vi.fn(async () => []),
}));
vi.mock('../api', () => ({ api: new Proxy(api, { get: (t, k) => (k in t ? t[k] : vi.fn(async () => [])) }) }));
// jsdom draws no PDF: the page drawer is stood in for by one page that still
// runs the caller's overlay, which is where the field marks are.
vi.mock('./esign/PdfDoc', () => {
  const PdfDoc = ({ url, file, renderOverlay, onPageInView }) => {
    onPageInView?.(0, 3);
    return <div data-testid="pdf" data-src={url || file?.name || ''} style={{ position: 'relative' }}>{renderOverlay?.(0)}</div>;
  };
  return { PdfDoc, default: PdfDoc };
});
vi.mock('./PdfEditor', () => ({ PdfEditor: () => null }));
vi.mock('./EgnyteBrowser', () => ({ default: () => null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));

const { default: ESign, RequestDetailModal } = await import('./ESign');
const { fieldSummary } = await import('./esign/EnvelopeDocument');
const { DialogHost } = await import('../ui/dialog');

const PARTIES = [
  { id: 'p-1', name: 'Jordan Avery', email: 'jordan@example.com', kind: 'external', partyRole: 'signer', status: 'signed', ordinal: 1, signedAt: '2026-12-01T20:00:00Z' },
  { id: 'p-2', name: 'Dana Whitfield', email: 'dana@example.com', kind: 'external', partyRole: 'signer', status: 'notified', ordinal: 2 },
];
const REQ = {
  id: 'r1', title: 'Unit 214 Rental Addendum', status: 'pending', routing: 'sequential', hasFinalPdf: false,
  createdAt: '2026-12-01T21:07:00Z', expiresOn: '2099-12-15', canSend: true, canSendAgain: true, parties: PARTIES,
  events: [{ type: 'created', detail: 'by neil@greensglobal.com - 1 parties (sequential)', at: '2026-12-01T21:07:00Z', ip: '127.0.0.1' },
    { type: 'expiration_changed', detail: 'expires 12/15/2099 (had none) - by neil@greensglobal.com', at: '2026-12-01T21:09:00Z' }],
};
const F = (id, type, partyId, state) => ({ id, type, page: 0, x: 0.1, y: 0.6, w: 0.3, h: 0.05, label: '', partyId, state });
const DOC = { source: 'pdf', body: [], bodyFields: [], documents: [{ name: 'Addendum.pdf', url: 'http://storage/a.pdf',
  fields: [F('sig1', 'sign', 'p-1', 'signed'), F('date1', 'date', 'p-1', 'signed'), F('sig2', 'sign', 'p-2', 'waiting'), F('date2', 'date', 'p-2', 'waiting')] }] };

const panel = (props = {}) => render(<><DialogHost /><RequestDetailModal requestId="r1" onClose={vi.fn()} onChanged={vi.fn()} toastOk={vi.fn()} toastErr={vi.fn()} {...props} /></>);

beforeEach(() => {
  for (const f of Object.values(api)) f.mockClear?.();
  api.getSignRequest.mockResolvedValue(REQ);
  api.getSignRequestDocument.mockResolvedValue(DOC);
});

describe('fieldSummary', () => {
  const two = [F('a', 'sign', 'p-2', 'waiting'), F('b', 'date', 'p-2', 'waiting')];
  it('names who everything is waiting on', () => {
    expect(fieldSummary(two, PARTIES)).toBe('2 fields, both waiting on Dana Whitfield');
    expect(fieldSummary([two[0]], PARTIES)).toBe('1 field, waiting on Dana Whitfield');
  });
  it('counts what is signed and what is not', () => {
    expect(fieldSummary(DOC.documents[0].fields, PARTIES)).toBe('4 fields - 2 signed, 2 waiting on Dana Whitfield');
    expect(fieldSummary(two.map(f => ({ ...f, state: 'signed' })), PARTIES)).toBe('2 fields, both signed');
    expect(fieldSummary([...two, F('c', 'text', 'p-2', 'signed')].map(f => ({ ...f, state: 'signed' })), PARTIES)).toBe('3 fields, all signed');
  });
  it('waits on nobody once the envelope is no longer out', () => {
    expect(fieldSummary(two, PARTIES, false)).toBe('2 fields, both not signed');
    expect(fieldSummary([], PARTIES)).toBe('No fields on this document');
  });
});

describe('the envelope panel', () => {
  // Phone review, 01/01/2027: an iPhone refuses a copy made after an await, and this one failed there every time.
  it('a signing link the browser would not copy by itself is copied with one more tap', async () => {
    let allow = false;
    const writeText = vi.fn(() => (allow ? Promise.resolve() : Promise.reject(new Error('NotAllowedError'))));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    api.getSignPartyLink = vi.fn(async () => ({ url: 'https://nexus.test/sign/abc' }));
    const toastOk = vi.fn();
    panel({ toastOk });
    fireEvent.click(await screen.findByTitle('Copy their signing link'));
    const tap = await screen.findByRole('button', { name: 'Tap to Copy' });
    expect(toastOk).not.toHaveBeenCalled();
    allow = true;
    fireEvent.click(tap);
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Signing link copied to clipboard.'));
    expect(writeText).toHaveBeenLastCalledWith('https://nexus.test/sign/abc');
    expect(screen.queryByRole('button', { name: 'Tap to Copy' })).toBeNull();
  });

  it('shows the document with every field marked signed or waiting, and no pill for the state', async () => {
    panel();
    const pdf = await screen.findByTestId('pdf');
    expect(pdf.getAttribute('data-src')).toBe('http://storage/a.pdf');
    const marks = [...pdf.querySelectorAll('[data-field-state]')];
    expect(marks.map(m => m.getAttribute('data-field-state'))).toEqual(['signed', 'signed', 'waiting', 'waiting']);
    expect(marks[0].getAttribute('aria-label')).toBe('Signature - Jordan Avery - signed');
    expect(marks[3].getAttribute('aria-label')).toBe('Date - Dana Whitfield - not signed yet');
    // Each signer keeps the color of their place in the envelope.
    expect(marks[0].style.borderColor).not.toBe(marks[2].style.borderColor);
    expect(screen.getByText('4 fields - 2 signed, 2 waiting on Dana Whitfield')).toBeTruthy();
    const status = document.querySelector('[data-envelope-status]');
    expect(status.textContent).toBe('Partially Executed, 1 of 2 signed');
    expect(status.style.background).toBe('');
    expect(status.style.borderRadius).toBe('');
  });

  it('reads "1 party" on an old trail and keeps headings in Title Case', async () => {
    panel();
    expect(await screen.findByText(/- 1 party \(sequential\)/)).toBeTruthy();
    expect(screen.queryByText(/1 parties/)).toBeNull();
    for (const h of ['Recipients, In Order', 'Audit Trail']) {
      const el = screen.getByRole('heading', { name: h });
      expect(el.style.textTransform).toBe('');
    }
    expect(document.querySelector('[data-envelope-dates]').textContent).toBe('Sent 12/01/2026 - expires 12/15/2099');
  });

  it('says why when the document may not be shown', async () => {
    api.getSignRequestDocument.mockRejectedValue(new Error('This envelope shows pay - Pay & Benefits access is needed'));
    panel();
    expect((await screen.findByRole('alert')).textContent).toBe('This envelope shows pay - Pay & Benefits access is needed');
    expect(screen.getByRole('button', { name: /Remind/ })).toBeTruthy();
  });

  it('changes the expiration date and can take it off', async () => {
    api.changeSignExpiration.mockResolvedValue({ ...REQ, expiresOn: '' });
    const toastOk = vi.fn();
    panel({ toastOk });
    fireEvent.click(await screen.findByRole('button', { name: 'Change Expiration' }));
    // Nothing changed yet: Save waits for a different day.
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'No Expiration' }));
    await waitFor(() => expect(api.changeSignExpiration).toHaveBeenCalledWith('r1', ''));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('No expiration date now.'));
    expect(screen.queryByRole('button', { name: 'No Expiration' })).toBeNull();
  });

  it('offers Send Again and Change Expiration only where the server says so', async () => {
    api.getSignRequest.mockResolvedValue({ ...REQ, canSend: false, canSendAgain: false });
    panel({ onSendAgain: vi.fn() });
    await screen.findByRole('button', { name: /Remind/ });
    expect(screen.queryByRole('button', { name: 'Send Again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change Expiration' })).toBeNull();
  });

  it('hands the envelope to Send Again', async () => {
    const onSendAgain = vi.fn(async () => {});
    panel({ onSendAgain });
    fireEvent.click(await screen.findByRole('button', { name: 'Send Again' }));
    await waitFor(() => expect(onSendAgain).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' })));
  });
});

describe('fewer steps to send', () => {
  const file = () => new File([new Uint8Array([37, 80, 68, 70])], 'Vendor Agreement.pdf', { type: 'application/pdf' });
  const mount = (prefill, extra = {}) => render(<><DialogHost />
    <ESign employees={[]} entities={[]} prefill={prefill} navSub="documents-esign" onPrefillConsumed={vi.fn()} toastOk={vi.fn()} toastErr={vi.fn()} {...extra} /></>);

  it('opens on Recipients & Fields when the document arrives attached, with Document one click back', async () => {
    mount({ title: 'Vendor Agreement', source: 'pdf', file: file(), parties: [] });
    // The field editor is on screen: its page, its own page count, the field list.
    const pdf = await screen.findByTestId('pdf');
    expect(pdf.getAttribute('data-src')).toBe('Vendor Agreement.pdf');
    expect(await screen.findByText('Page 1 of 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Document/ }));
    expect(await screen.findByText(/click to replace/)).toBeTruthy();
  });

  it('starts on Document when nothing came with it', async () => {
    mount(null, { navSub: 'documents-esign-send' });
    expect(await screen.findByText(/Or choose a PDF/i)).toBeTruthy();
    expect(screen.queryByTestId('pdf')).toBeNull();
  });

  it('Send Again opens the wizard on the same document, fields and people', async () => {
    api.getSignRequests.mockResolvedValue([{ ...REQ }]);
    api.getSignAgain.mockResolvedValue({
      title: 'Unit 214 Rental Addendum', source: 'pdf', routing: 'sequential', message: '', entityId: '', documentClass: 'subcontract',
      governingLaw: '', fileUrl: 'http://storage/a.pdf', fileName: 'Unit 214 Rental Addendum.pdf',
      fields: [{ id: 'sig1', role: 'p1', type: 'sign', page: 0, x: 0.1, y: 0.6, w: 0.3, h: 0.05 }],
      parties: [{ roleKey: 'p1', name: 'Jordan Avery', email: 'jordan@example.com', kind: 'external', partyRole: 'signer', ordinal: 1 }],
    });
    const fetchWas = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }) }));
    try {
      mount(null, { navSub: 'documents-esign-requests' });
      fireEvent.click(await screen.findByText('Unit 214 Rental Addendum'));
      fireEvent.click(await screen.findByRole('button', { name: 'Send Again' }));
      // The envelope panel closes and the wizard's own page takes its place.
      await waitFor(() => expect(screen.getByTestId('pdf').getAttribute('data-src')).toBe('Unit 214 Rental Addendum.pdf'));
      const pdf = screen.getByTestId('pdf');
      expect(globalThis.fetch).toHaveBeenCalledWith('http://storage/a.pdf');
      expect(screen.getAllByDisplayValue('Jordan Avery').length).toBeGreaterThan(0);
      expect(screen.getByDisplayValue('jordan@example.com')).toBeTruthy();
      expect(within(pdf).getByText('Signature')).toBeTruthy();
    } finally { globalThis.fetch = fetchWas; }
  });
});

describe('what the envelope is about (Neil, 12/05/2026)', () => {
  it('opens the record that sent it - a change order its job - and closes the panel', async () => {
    api.getSignRequest.mockResolvedValue({ ...REQ, about: { ref: 'job:pa', label: 'Change Order CO-001 - Temecula Roof', email: '' } });
    const onClose = vi.fn();
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    panel({ onClose });
    fireEvent.click(await screen.findByRole('button', { name: 'About Change Order CO-001 - Temecula Roof' }));
    expect(onClose).toHaveBeenCalled();
    expect(nav.mock.calls[0][0].detail).toEqual({ view: 'ops', sub: 'project:pa' });
    window.removeEventListener('nexus:navigate', nav);
  });

  it('says nothing when the envelope is about no record this person may open', async () => {
    panel();
    await screen.findByTestId('pdf');
    expect(document.querySelector('[data-envelope-about]')).toBeNull();
  });
});
