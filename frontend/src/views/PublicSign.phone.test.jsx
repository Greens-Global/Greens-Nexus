import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';

// Nexus Sign on a phone (Neil, 12/10/2026, after DocuSign's phone screens:
// "look at how clear this is on mobile"). The consent step is short with
// I Agree pinned at the foot; the document sits under ONE green bar with
// Start / Next / Finish and "..."; and a session whose code ran out says so
// and comes back to the document with what was filled in.

vi.mock('../api', () => ({ API_BASE: '', api: {} }));
vi.mock('../components/esign/PdfDoc', () => {
  const PdfDoc = ({ renderOverlay }) => <div data-testid="pdf" style={{ position: 'relative' }}>{renderOverlay?.(0)}</div>;
  return { PdfDoc, default: PdfDoc };
});

const PublicSign = (await import('./PublicSign')).default;

const base = {
  partyId: 'p1', requestId: 'r1', title: 'Propane Supply Agreement', status: 'pending', source: 'pdf',
  myTurn: true, myRole: 'a', myPartyRole: 'signer', myName: 'Dana Fields', myStatus: 'notified', parties: [],
  consentText: 'I agree to use electronic records.', consentVersion: '2.0',
  disclosures: [{ heading: 'Paper copies', body: 'You may ask for a paper copy at any time.' }],
  message: 'Please sign and submit the agreement.', copyUrl: '/copy', expiresOn: '',
  sender: { name: 'Caleb Boyer', email: 'caleb@example.com', title: 'Sales Representative', entity: 'AmeriGas' },
};
const docPayload = {
  ...base, gate: '', consentAt: '2026-12-10T10:00:00Z', pdfUrl: '/doc.pdf',
  verifiedUntil: new Date(Date.now() + 30 * 60000).toISOString(),
  fields: [
    { id: 't1', type: 'text', role: 'a', page: 0, x: 0.1, y: 0.1, w: 0.3, h: 0.03, label: 'Phone', required: true },
    { id: 's1', type: 'sign', role: 'a', page: 0, x: 0.1, y: 0.8, w: 0.3, h: 0.05, required: true },
  ],
};

let queue = [];
const realMatch = globalThis.matchMedia;
beforeEach(() => {
  queue = [];
  // A phone: every width query in this page asks for 720px or less.
  globalThis.matchMedia = (q) => ({ matches: /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  global.fetch = vi.fn(async () => {
    const next = queue.shift();
    if (!next) throw new Error('unexpected fetch');
    return { ok: true, json: async () => next };
  });
  window.scrollTo = () => {};
  globalThis.IntersectionObserver = class { constructor(cb) { this.cb = cb; } observe() { this.cb([{ isIntersecting: true }]); } disconnect() {} };
});
afterEach(() => { globalThis.matchMedia = realMatch; vi.restoreAllMocks(); vi.useRealTimers(); });

describe('consent on a phone', () => {
  it('is short, with the agreement pinned at the foot and the disclosure a sheet', async () => {
    queue.push({ ...base, gate: 'consent', consentAt: '' });
    render(<PublicSign token="tok" />);
    expect(await screen.findByText('Review and Continue')).toBeTruthy();
    expect(screen.getByText('Message From Caleb Boyer, AmeriGas')).toBeTruthy();
    const actions = document.querySelector('[data-consent-actions]');
    expect(actions.style.position).toBe('sticky');
    // Not agreeable before the disclosure is read.
    const box = screen.getByRole('checkbox');
    expect(box.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'I Agree' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Electronic Records and Signatures Disclosure' }));
    expect(await screen.findByText('You may ask for a paper copy at any time.')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('checkbox').disabled).toBe(false));
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'I Agree' }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'I would rather sign on paper' })).toBeTruthy();
  });
});

describe('the document on a phone', () => {
  it('stands under one green bar with Start and "..." - no intro box, no floating tab', async () => {
    queue.push(docPayload);
    render(<PublicSign token="tok" />);
    await screen.findByTestId('pdf');
    const slot = document.querySelector('[data-finish-slot]');
    expect(slot.dataset.tone).toBe('green');
    const primary = await waitFor(() => { const b = slot.querySelector('[data-phone-primary]'); expect(b).toBeTruthy(); return b; });
    expect(primary.textContent).toContain('Start');
    expect(slot.textContent).toContain('2 Left');
    expect(document.querySelector('[data-intro-line]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start signing' })).toBe(primary);
    // The sender and the message wait in "...", About This Document.
    expect(document.querySelector('[data-sender-lines]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    const sheet = await waitFor(() => { const el = document.querySelector('[data-more-sheet]'); expect(el).toBeTruthy(); return el; });
    expect(sheet.textContent).toContain('Download a Copy');
    expect(sheet.textContent).toContain('Decline to Sign');
    expect(sheet.querySelector('[data-more-about]').textContent).toContain('Please sign and submit the agreement.');
    expect(sheet.querySelector('[data-more-about]').textContent).toContain('Caleb Boyer');
  });

  it('turns Start into Next once used', async () => {
    queue.push(docPayload);
    render(<PublicSign token="tok" />);
    await screen.findByTestId('pdf');
    const primary = await waitFor(() => { const b = document.querySelector('[data-phone-primary]'); expect(b).toBeTruthy(); return b; });
    fireEvent.click(primary);
    await waitFor(() => expect(document.querySelector('[data-phone-primary]').textContent).toContain('Next'));
  });
});

// Phone review, 01/01/2027: a phone prints no framed PDF and opens no tab after
// an await, and a download that failed in "..." said nothing at all.
describe('the copy, on a phone', () => {
  const more = async (name) => {
    queue.push(docPayload);
    render(<PublicSign token="tok" />);
    await screen.findByTestId('pdf');
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    return screen.findByRole('button', { name });
  };
  const finger = () => { const wide = globalThis.matchMedia; globalThis.matchMedia = (q) => ({ ...wide(q), matches: /max-width|pointer: coarse/.test(q) }); window.matchMedia = globalThis.matchMedia; };

  it('says why a download failed', async () => {
    const button = await more(/Download a Copy/);
    global.fetch = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ detail: 'Your code ran out.' }) }));
    fireEvent.click(button);
    const said = await waitFor(() => { const el = document.querySelector('[data-copy-error]'); expect(el).toBeTruthy(); return el; });
    expect(said.textContent).toContain('Your code ran out.');
    expect(said.getAttribute('role')).toBe('alert');
  });

  it('Print opens the document in a tab opened by the tap itself, never a hidden frame', async () => {
    const real = window.matchMedia; finger();
    const tab = { location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    URL.createObjectURL = vi.fn(() => 'blob:copy'); URL.revokeObjectURL = vi.fn();
    try {
      const button = await more(/Print/);
      let land;
      global.fetch = vi.fn(() => new Promise((r) => { land = r; }));
      fireEvent.click(button);
      expect(open).toHaveBeenCalledTimes(1);
      expect(tab.location.href).toBe('');
      await act(async () => { land({ ok: true, blob: async () => new Blob(['%PDF']) }); });
      await waitFor(() => expect(tab.location.href).toBe('blob:copy'));
      expect(document.querySelector('iframe')).toBeNull();
    } finally { window.matchMedia = real; }
  });
});

describe('a session that timed out', () => {
  it('asks for a new code, then comes back to the document with what was typed', async () => {
    const soon = { ...docPayload, verifiedUntil: new Date(Date.now() + 1000).toISOString() };
    queue.push(soon);
    render(<PublicSign token="tok" />);
    await screen.findByTestId('pdf');
    const phone = document.querySelector('input[aria-label], input');
    fireEvent.change(phone, { target: { value: '+1 949 555 0100' } });
    // The deadline passes; the phone comes back to the tab.
    queue.push({ ...base, gate: 'otp', consentAt: '2026-12-10T10:00:00Z', otpChannels: [{ channel: 'email', masked: 'd***@x.com' }] });
    await act(async () => { await new Promise(r => setTimeout(r, 1100)); window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Your Session Timed Out')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Send a New Code/ })).toBeTruthy();
    // A new code clears the gate and the document comes back as it was left.
    queue.push({ channel: 'email', masked: 'd***@x.com' });
    fireEvent.click(screen.getByRole('button', { name: /Send a New Code/ }));
    const input = await screen.findByPlaceholderText('000000');
    fireEvent.change(input, { target: { value: '123456' } });
    queue.push({ ok: true, gate: '' });
    queue.push(docPayload);
    fireEvent.click(screen.getByRole('button', { name: /Verify & Continue/ }));
    await screen.findByTestId('pdf');
    await waitFor(() => expect(document.querySelector('input').value).toBe('+1 (949) 555-0100'));
  });
});
