import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Faster sending and tracking (Neil, 12/01/2026): Suggested Fields from the
// PDF's own lines, Send To Many as a switch on Recipients & Fields, and a
// Sent Requests list that says whose turn it is, sorts, reminds several and
// downloads as a CSV.
const api = vi.hoisted(() => ({
  mySignatures: vi.fn(async () => []), getSignRequests: vi.fn(async () => []), getSignTemplates: vi.fn(async () => []),
  signDrafts: vi.fn(async () => []), getCandidates: vi.fn(async () => []), getEsignExcludedCategories: vi.fn(async () => []),
  getEsignDocumentClasses: vi.fn(async () => [{ code: 'other', label: 'Other business record', electronicPermitted: true }]),
  sendSignPdf: vi.fn(), remindSign: vi.fn(), getSignRequest: vi.fn(), getSignRequestDocument: vi.fn(async () => ({ source: 'pdf', documents: [], body: [], bodyFields: [] })),
}));
vi.mock('../api', () => ({ api: new Proxy(api, { get: (t, k) => (k in t ? t[k] : vi.fn(async () => [])) }) }));
vi.mock('./esign/PdfDoc', () => {
  const PdfDoc = ({ url, file, renderOverlay }) => <div data-testid="pdf" data-src={url || file?.name || ''} style={{ position: 'relative' }}>{renderOverlay?.(0)}</div>;
  return { PdfDoc, default: PdfDoc };
});
const suggestFromPdf = vi.hoisted(() => vi.fn());
vi.mock('./esign/suggestFields', async () => ({ ...(await vi.importActual('./esign/suggestFields')), suggestFromPdf }));
const downloadCsv = vi.hoisted(() => vi.fn());
vi.mock('./esign/sentRequests', async () => ({ ...(await vi.importActual('./esign/sentRequests')), downloadCsv }));
vi.mock('./PdfEditor', () => ({ PdfEditor: () => null }));
vi.mock('./EgnyteBrowser', () => ({ default: () => null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));

const { default: ESign } = await import('./ESign');
const { DialogHost } = await import('../ui/dialog');

const file = () => new File([new Uint8Array([37, 80, 68, 70])], 'Rate Change Addendum.pdf', { type: 'application/pdf' });
const box = (type, y, x = 0.3) => ({ type, page: 0, x, y, w: 0.2, h: 0.04 });
const BLOCKS = [{ fields: [box('sign', 0.5), box('date', 0.5, 0.6)] }, { fields: [box('sign', 0.6), box('date', 0.6, 0.6)] }];
const toastOk = vi.fn(); const toastErr = vi.fn(); const onSentRequest = vi.fn();
const mount = (prefill, navSub = 'documents-esign') => render(<><DialogHost />
  <ESign employees={[{ id: 'e1', firstName: 'Priya', lastName: 'Nair', workEmail: 'priya@greensglobal.com' }]} entities={[]} prefill={prefill} navSub={navSub}
    onPrefillConsumed={vi.fn()} onSentRequest={onSentRequest} toastOk={toastOk} toastErr={toastErr} /></>);
const marks = () => [...screen.getByTestId('pdf').querySelectorAll('[data-espage] > div')];

beforeEach(() => {
  for (const f of [...Object.values(api), toastOk, toastErr, onSentRequest, downloadCsv, suggestFromPdf]) f.mockClear();
  suggestFromPdf.mockResolvedValue([]);
  try { localStorage.clear(); } catch { /* ignore */ }
});

describe('Suggested Fields', () => {
  it('places the first signature block for the first signer, says so, and gives the next block to a signer who is added', async () => {
    suggestFromPdf.mockResolvedValue(BLOCKS);
    mount({ title: 'Rate Change Addendum', source: 'pdf', file: file(), parties: [] });
    const note = await waitFor(() => { const el = document.querySelector('[data-suggested]'); expect(el).toBeTruthy(); return el; });
    expect(note.textContent).toContain("2 suggested fields placed from the document's own Signature and Date lines.");
    expect(note.textContent).toContain('The document has 1 more signature line.');
    expect(marks()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Signer' }));
    await waitFor(() => expect(marks()).toHaveLength(4));
    expect(document.querySelector('[data-suggested]').textContent).toContain('4 suggested fields placed');
    expect(document.querySelector('[data-suggested]').textContent).not.toContain('more signature line');
  });

  it('Undo takes back only what was suggested', async () => {
    suggestFromPdf.mockResolvedValue([BLOCKS[0]]);
    mount({ title: 'Rate Change Addendum', source: 'pdf', file: file(), parties: [] });
    await waitFor(() => expect(marks()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(marks()).toHaveLength(0));
    expect(document.querySelector('[data-suggested]')).toBeNull();
  });

  it('says nothing when the document has no lines to read', async () => {
    mount({ title: 'Rate Change Addendum', source: 'pdf', file: file(), parties: [] });
    await screen.findByTestId('pdf');
    expect(suggestFromPdf).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-suggested]')).toBeNull();
  });
});

describe('Send To Many', () => {
  async function toMany() {
    suggestFromPdf.mockResolvedValue([BLOCKS[0]]);
    mount({ title: 'Rate Change Addendum', source: 'pdf', file: file(), parties: [] });
    await waitFor(() => expect(marks()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Send To Many' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Paste a List' }));
    fireEvent.change(screen.getByLabelText('People, one a line'), { target: { value: 'Jordan Avery, jordan.avery@example.com, Unit 214\npriya@greensglobal.com\nnot a person' } });
    expect(screen.getByText('2 people read - 1 line has no email and will be left out.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 People' }));
    await waitFor(() => expect(screen.getByText('jordan.avery@example.com')).toBeTruthy());
  }
  async function review() {
    fireEvent.click(screen.getAllByRole('button', { name: /Next/ })[0]);
    await screen.findByText('2 People, a Separate Envelope Each');
    const type = await waitFor(() => { const el = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === 'other')); expect(el).toBeTruthy(); return el; });
    fireEvent.change(type, { target: { value: 'other' } });
    fireEvent.click(screen.getAllByRole('checkbox').at(-1));
  }

  it('keeps the fields for Each Person and lists who it goes to', async () => {
    await toMany();
    expect(screen.getByText(/^2 people\. Each gets a separate envelope/)).toBeTruthy();
    expect(screen.getByText('Unit 214')).toBeTruthy();
    expect(marks()).toHaveLength(2);
    expect(screen.getByDisplayValue('Each Person')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Full name - type to search')).toBeNull();
  });

  it('sends one envelope a person, each through the ordinary send, and lands on the list', async () => {
    api.sendSignPdf.mockImplementation(async () => ({ id: `r${api.sendSignPdf.mock.calls.length}`, title: 'x', parties: [] }));
    await toMany();
    await review();
    fireEvent.click(screen.getAllByRole('button', { name: 'Send 2 Envelopes' })[0]);
    await waitFor(() => expect(api.sendSignPdf).toHaveBeenCalledTimes(2));
    const sent = api.sendSignPdf.mock.calls.map(([form]) => JSON.parse(form.get('payload')));
    expect(sent.map(p => p.title)).toEqual(['Rate Change Addendum - Unit 214', 'Rate Change Addendum']);
    expect(sent.map(p => p.parties.map(q => [q.name, q.email, q.kind, q.ordinal]))).toEqual([
      [['Jordan Avery', 'jordan.avery@example.com', 'external', 1]], [['Priya', 'priya@greensglobal.com', 'internal', 1]]]);
    // The same two fields, owned by each envelope's only signer.
    for (const p of sent) { expect(p.fields).toHaveLength(2); expect(p.fields.every(f => f.role === p.parties[0].roleKey)).toBe(true); }
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Sent 2 envelopes, one to each person.'));
    expect(onSentRequest).toHaveBeenCalledTimes(1);
    // Sent Requests, and no single envelope thrown open.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sent Requests' })).toBeTruthy());
    expect(api.getSignRequest).not.toHaveBeenCalled();
  });

  it('keeps whoever could not be sent on the list with the reason, and nobody else', async () => {
    api.sendSignPdf.mockResolvedValueOnce({ id: 'r1', title: 'x', parties: [] }).mockRejectedValueOnce(new Error('That email address bounced'));
    await toMany();
    await review();
    fireEvent.click(screen.getAllByRole('button', { name: 'Send 2 Envelopes' })[0]);
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('1 sent, 1 not sent - they are still on the list with the reason.'));
    expect(await screen.findByText('1 Person, a Separate Envelope Each')).toBeTruthy();
    expect(screen.getByText('Not sent - That email address bounced')).toBeTruthy();
    expect(screen.queryByText(/Jordan Avery/)).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Send 1 Envelope' }).length).toBeGreaterThan(0);
  });
});

describe('Sent Requests', () => {
  const P = (name, status, ordinal, more = {}) => ({ id: name, name, email: 'x@example.com', partyRole: 'signer', status, ordinal, ...more });
  const days = (n) => new Date(Date.now() - n * 86400000 - 3600000).toISOString();
  const LIST = [
    { id: 'new', title: 'Unit 214 Rental Addendum', status: 'pending', routing: 'sequential', createdAt: days(0), parties: [P('Jordan Avery', 'notified', 1)] },
    { id: 'done', title: 'Old Lease', status: 'completed', routing: 'sequential', createdAt: days(40), completedAt: days(39), parties: [P('Sam Okafor', 'signed', 1, { signedAt: days(39) })] },
    { id: 'old', title: 'Gate Access Policy', status: 'pending', routing: 'sequential', createdAt: days(11), parties: [P('Priya Nair', 'notified', 1)] },
  ];
  const rows = () => [...document.querySelectorAll('[data-sent-row]')];
  async function list() {
    api.getSignRequests.mockResolvedValue(LIST);
    mount(null, 'documents-esign-requests');
    await waitFor(() => expect(rows()).toHaveLength(3));
  }

  it('puts the longest wait first and says whose turn it is in words, with no pill', async () => {
    await list();
    expect(rows().map(r => r.querySelector('[data-sent-state]').textContent)).toEqual([
      'Waiting on Priya Nair, 11 days', 'Waiting on Jordan Avery, sent today', expect.stringMatching(/^Fully Executed \d\d\/\d\d\/\d{4}$/)]);
    const state = rows()[0].querySelector('[data-sent-state]');
    expect(state.style.background).toBe('');
    expect(rows()[0].style.borderLeft).toBe('');
    expect(rows()[0].textContent).toContain('0 of 1 signed');
  });

  it('sorts by the day it was sent, and remembers the order', async () => {
    await list();
    fireEvent.click(screen.getByRole('button', { name: /Longest Waiting/ }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Newest First' }));
    await waitFor(() => expect(rows()[0].textContent).toContain('Unit 214 Rental Addendum'));
    expect(rows()[2].textContent).toContain('Old Lease');
    expect(localStorage.getItem('nexus.sign.sort')).toBe('newest');
  });

  it('reminds every envelope ticked, and only what is still out can be ticked', async () => {
    api.remindSign.mockResolvedValue({ ok: true });
    await list();
    expect(within(rows()[2]).queryByRole('checkbox')).toBeNull();
    fireEvent.click(within(rows()[0]).getByRole('checkbox'));
    fireEvent.click(within(rows()[1]).getByRole('checkbox'));
    expect(screen.getByText('2 selected')).toBeTruthy();
    // A tick is not a click on the row: no envelope opened.
    expect(api.getSignRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remind 2' }));
    await waitFor(() => expect(api.remindSign).toHaveBeenCalledTimes(2));
    expect(api.remindSign.mock.calls.map(c => c[0])).toEqual(['old', 'new']);
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Reminded the signers on 2 envelopes.'));
    expect(screen.queryByText('2 selected')).toBeNull();
  });

  it('downloads the rows on screen as a CSV', async () => {
    await list();
    fireEvent.click(screen.getByRole('button', { name: /Awaiting/ }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    const [name, csv] = downloadCsv.mock.calls[0];
    expect(name).toMatch(/^Sent Requests - \d\d-\d\d-\d{4}\.csv$/);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1].startsWith('Gate Access Policy,Awaiting Signatures,Priya Nair,11,0,1,')).toBe(true);
  });
});
