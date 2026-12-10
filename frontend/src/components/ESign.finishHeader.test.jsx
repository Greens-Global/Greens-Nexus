import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// Finish stays at the top right of the signing screen's header, outside what
// scrolls, so it never sits over the document (Neil, 12/10/2026: "It's weird
// that the finish button doesn't just stay fixed on the top right and instead
// covers the document while you are signing it").
const api = vi.hoisted(() => ({
  mySignRender: vi.fn(),
  mySignSubmit: vi.fn(),
  mySignHistory: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../api', () => ({ api }));

const { SignModal, SigningDoc } = await import('./ESign');

const PAYLOAD = {
  id: 'r1', title: 'Offer Letter', status: 'pending', source: 'template', myTurn: true, myRole: 'a', myPartyRole: 'signer',
  myName: 'Jane Doe', consentAt: '2026-11-02T10:00:00Z', mySignature: { kind: 'typed', data: 'Jane Doe' },
  body: ['Start date: [[text:a:Start]]', 'Signed: [[sign:a]]'],
  parties: [{ roleKey: 'a', name: 'Jane Doe', status: 'viewed' }],
};

beforeEach(() => {
  api.mySignRender.mockReset().mockResolvedValue(PAYLOAD);
});

describe('Nexus Sign - Finish in the header', () => {
  it('puts progress and Finish in the panel header, not over the document', async () => {
    render(<SignModal partyId="p1" onClose={vi.fn()} onDone={vi.fn()} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const bar = await screen.findByTestId('finish-bar');
    const slot = document.querySelector('[data-finish-slot]');
    expect(slot.contains(bar)).toBe(true);
    expect(bar.style.position).not.toBe('sticky');
    // The header holds the title and Back too - Finish shares their row.
    expect(slot.parentElement.textContent).toContain('Offer Letter');
    expect(bar.querySelector('button.primary-btn').textContent).toMatch(/Finish/);
  });

  it('pins the bar over the page only when there is no header to hold it', () => {
    render(<SigningDoc payload={PAYLOAD} busy={false} onSubmit={vi.fn()} onAct={vi.fn()} onDecline={vi.fn()} />);
    expect(screen.getByTestId('finish-bar').style.position).toBe('sticky');
  });
});
