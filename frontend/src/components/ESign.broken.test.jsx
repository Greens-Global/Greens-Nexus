import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// The Nexus Sign review's "broken today" list (Neil, 12/10/2026, plan
// https://claude.ai/artifact/3iowjG5EGs9GAgvLZPQ7WK): a stray click placed a
// signature box (B1), Enter did not pick a teammate (B3), the X threw the
// envelope away (B4), Send was grey with the reason in a tooltip (B5), a
// 3 KB file read "0.0 MB" (B8) and field forms were offered as templates (B9).
const api = vi.hoisted(() => ({
  mySignatures: vi.fn(async () => []), getSignRequests: vi.fn(async () => []), getSignTemplates: vi.fn(async () => []),
  signDrafts: vi.fn(async () => []), getCandidates: vi.fn(async () => []), getEsignExcludedCategories: vi.fn(async () => []),
  getEsignDocumentClasses: vi.fn(async () => [{ code: 'other', label: 'Other business record', electronicPermitted: true }]),
  getDocTemplates: vi.fn(async () => []), saveSignDraft: vi.fn(async () => ({ id: 'd1' })), sendSignPdf: vi.fn(),
}));
vi.mock('../api', () => ({ api: new Proxy(api, { get: (t, k) => (k in t ? t[k] : vi.fn(async () => [])) }) }));
vi.mock('./esign/PdfDoc', () => {
  const PdfDoc = ({ url, file, renderOverlay }) => <div data-testid="pdf" data-src={url || file?.name || ''} style={{ position: 'relative' }}>{renderOverlay?.(0)}</div>;
  return { PdfDoc, default: PdfDoc };
});
vi.mock('./esign/suggestFields', async () => ({ ...(await vi.importActual('./esign/suggestFields')), suggestFromPdf: vi.fn(async () => []) }));
vi.mock('./PdfEditor', () => ({ PdfEditor: () => null }));
vi.mock('./EgnyteBrowser', () => ({ default: () => null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));

const { default: ESign } = await import('./ESign');
const { DialogHost } = await import('../ui/dialog');

const toastOk = vi.fn(); const toastErr = vi.fn();
const EMPLOYEES = [{ id: 'e1', firstName: 'Priya', lastName: 'Nair', workEmail: 'priya@greensglobal.com' },
  { id: 'e2', firstName: 'Jordan', lastName: 'Avery', workEmail: 'jordan@greensglobal.com' }];
const file = () => new File([new Uint8Array(3000)], 'NDA.pdf', { type: 'application/pdf' });
const mount = (prefill = { title: 'NDA', source: 'pdf', file: file(), parties: [] }) => render(<><DialogHost />
  <ESign employees={EMPLOYEES} entities={[]} prefill={prefill} navSub="documents-esign"
    onPrefillConsumed={vi.fn()} onSentRequest={vi.fn()} toastOk={toastOk} toastErr={toastErr} /></>);
const page = () => screen.getByTestId('pdf').querySelector('[data-espage]');
const marks = () => [...page().querySelectorAll(':scope > div:not([data-field-ghost])')];
const type = (t) => document.querySelector(`[data-field-type="${t}"]`);
const nameBox = () => screen.getByPlaceholderText('Full name - type to search');

beforeEach(() => {
  for (const f of [...Object.values(api), toastOk, toastErr]) f.mockClear();
});

describe('B1 - a field goes on the page only once it is picked up', () => {
  it('places nothing on a plain click, one field after a pick, and Escape puts it back', async () => {
    mount();
    await screen.findByTestId('pdf');
    fireEvent.click(page());
    expect(marks()).toHaveLength(0);
    fireEvent.click(type('sign'));
    expect(type('sign').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(page());
    expect(marks()).toHaveLength(1);
    // Dropped: the hand is empty again, and another click places nothing.
    expect(type('sign').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(page());
    expect(marks()).toHaveLength(1);
    fireEvent.click(type('date'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(type('date').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(page());
    expect(marks()).toHaveLength(1);
  });
});

describe('B3 - picking a teammate', () => {
  it('Enter takes the highlighted suggestion and fills the email', async () => {
    mount();
    await screen.findByTestId('pdf');
    fireEvent.focus(nameBox());
    fireEvent.change(nameBox(), { target: { value: 'Jor' } });
    fireEvent.keyDown(nameBox(), { key: 'Enter' });
    expect(nameBox().value).toBe('Jordan Avery');
    expect(screen.getByDisplayValue('jordan@greensglobal.com')).toBeTruthy();
  });

  it('a full name that is one teammate fills the email when the box is left', async () => {
    mount();
    await screen.findByTestId('pdf');
    fireEvent.change(nameBox(), { target: { value: 'priya nair' } });
    fireEvent.blur(nameBox());
    await waitFor(() => expect(screen.getByDisplayValue('priya@greensglobal.com')).toBeTruthy());
  });

  it('Next names what is missing and marks that box', async () => {
    mount();
    await screen.findByTestId('pdf');
    fireEvent.change(nameBox(), { target: { value: 'Sam Okafor' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Next/ })[0]);
    expect(toastErr).toHaveBeenCalledWith("Add Sam's email.");
    const email = screen.getByPlaceholderText('email@…');
    expect(email.getAttribute('aria-invalid')).toBe('true');
    expect(email.hasAttribute('data-party-gap')).toBe(true);
    expect(nameBox().getAttribute('aria-invalid')).toBeNull();
  });
});

describe('B4 - closing asks first', () => {
  it('Keep Editing stays and Save as Draft saves', async () => {
    mount();
    await screen.findByTestId('pdf');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
    expect(await screen.findByText('Close This Envelope?')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' })); });
    expect(screen.getByTestId('pdf')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Save as Draft' })); });
    await waitFor(() => expect(api.saveSignDraft).toHaveBeenCalledTimes(1));
  });

  it('Discard leaves without saving', async () => {
    mount();
    await screen.findByTestId('pdf');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Discard' })); });
    await waitFor(() => expect(screen.queryByTestId('pdf')).toBeNull());
    expect(api.saveSignDraft).not.toHaveBeenCalled();
  });
});

describe('B5 - Review & Send says what is left', () => {
  it('names the step left beside Send, follows the signing order and reads the recipient in words', async () => {
    mount();
    await screen.findByTestId('pdf');
    fireEvent.focus(nameBox());
    fireEvent.change(nameBox(), { target: { value: 'Priya' } });
    fireEvent.keyDown(nameBox(), { key: 'Enter' });
    fireEvent.click(type('sign'));
    fireEvent.click(page());
    fireEvent.click(screen.getAllByRole('button', { name: /Next/ })[0]);
    expect(await screen.findByText('Pick the document type to send')).toBeTruthy();
    expect(screen.getByText(/Priya Nair is notified right away\. You can remind, void or track it under Sent Requests\./)).toBeTruthy();
    expect(screen.getByText(/priya@greensglobal\.com · Teammate/)).toBeTruthy();
    // No browser date box.
    expect(document.querySelector('input[type="date"]')).toBeNull();
    const typeBox = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === 'other'));
    fireEvent.change(typeBox, { target: { value: 'other' } });
    expect(screen.getByText('Tick the confirmation to send')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('checkbox').at(-1));
    expect(document.querySelector('[data-send-why]')).toBeNull();
  });
});

describe('B8 and B9 - the Document step', () => {
  it('reads a small file in KB and leaves field forms out of the templates', async () => {
    api.getDocTemplates.mockResolvedValue([
      { id: 't1', name: 'Mutual NDA', docType: 'document', usageCount: 3 },
      { id: 't2', name: 'Near Miss / Incident', docType: 'form', usageCount: 9 },
    ]);
    mount();
    await screen.findByTestId('pdf');
    fireEvent.click(screen.getByRole('button', { name: /Document/ }));
    expect(await screen.findByText('Mutual NDA')).toBeTruthy();
    expect(screen.queryByText('Near Miss / Incident')).toBeNull();
    expect(screen.getByText('3 KB · click to replace')).toBeTruthy();
  });
});
