import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import esign from './ESign.jsx?raw';

// 12/16/2026 (Sahil, Shivani, Charmi: "no one is able to sign"): on a phone
// the consent step's disclosure sheet opened at z 1450 BEHIND Workday's
// signing screen (z 4000), so it could never be read and I Agree never
// unlocked. The third time a popup was left under that screen (11/04 the pad,
// 11/23 the Workday door). The rule is now structural: the screen provides a
// LayerLift and every Modal / menu inside adds it - these tests open the real
// popups inside a z 4000 host and check they sit above it.
const api = vi.hoisted(() => ({
  mySignRender: vi.fn(),
  mySignConsent: vi.fn(),
  mySignHistory: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../api', () => ({ api }));

const { SignModal } = await import('./ESign');

const GATE = {
  id: 'r1', title: 'Time Sheet - Jeff Tomacruz', status: 'pending', myTurn: true, myRole: 'a', myPartyRole: 'signer',
  myName: 'Jeff Tomacruz', gate: 'consent', consentVersion: '3', consentText: 'I agree to use electronic records.',
  message: 'Please review and sign the time sheet.', sender: { name: 'Greens Nexus', entity: 'Aarav Construction' },
  disclosures: [{ heading: 'Paper copies', body: 'You may ask for a paper copy.' }],
  parties: [{ roleKey: 'a', name: 'Jeff Tomacruz', status: 'viewed' }],
};

const realMM = window.matchMedia;
const phone = () => { window.matchMedia = (q) => ({ matches: /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }); };

// The highest z-index on the way from `el` up to <body>.
function zOf(el) {
  let z = 0;
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    const v = Number(n.style?.zIndex);
    if (Number.isFinite(v) && v > z) z = v;
  }
  return z;
}

beforeEach(() => { phone(); api.mySignRender.mockReset().mockResolvedValue(GATE); });
afterEach(() => { window.matchMedia = realMM; });

describe('popups of the signing screen open above its host layer', () => {
  it('the phone consent disclosure opens above a z 4000 signing screen', async () => {
    render(
      <div style={{ position: 'fixed', inset: 0, zIndex: 4000 }}>
        <SignModal partyId="p1" layer={3000} onClose={vi.fn()} onDone={vi.fn()} toastOk={vi.fn()} toastErr={vi.fn()} />
      </div>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Electronic Records and Signatures Disclosure' }));
    const sheet = document.querySelector('[data-disclosure-sheet]');
    expect(sheet).toBeTruthy();
    expect(zOf(sheet)).toBeGreaterThan(4000);
  });

  it('without a host layer the sheet keeps its old place', async () => {
    render(<SignModal partyId="p1" onClose={vi.fn()} onDone={vi.fn()} toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Electronic Records and Signatures Disclosure' }));
    expect(zOf(document.querySelector('[data-disclosure-sheet]'))).toBe(1450);
  });

  it('no popup in ESign adds the layer by hand - LayerLift does it for all', () => {
    expect(esign).not.toMatch(/\d+ \+ layer\b/);
    expect(esign).toMatch(/<LayerLift\.Provider value=\{Math\.max\(layer, outerLift\)\}>/);
    expect(esign).toMatch(/<LayerLift\.Provider value=\{Math\.max\(layer, outer\)\}><SigningDocBody/);
  });
});
