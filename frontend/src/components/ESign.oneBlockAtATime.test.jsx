import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Each signature block takes its own click (Pranshu, 12/24/2026): signing the
// one at the top used to sign the one on the last page too.
vi.mock('../api', () => ({ api: {} }));
const { SigningDoc } = await import('./ESign');

const payload = {
  id: 'r1', title: 'Offer Letter', status: 'pending', source: 'template', myTurn: true, myRole: 'a', myPartyRole: 'signer',
  myName: 'Jane Doe', consentAt: '2026-12-24T10:00:00Z',
  body: ['Offer: [[sign:a]]', 'NDA: [[sign:a]]'],
  parties: [{ roleKey: 'a', name: 'Jane Doe', status: 'viewed' }],
};
// jsdom draws nothing: the pad only needs a canvas that answers.
HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({ width: 10 }), set: () => true });
HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,x';
const signed = () => screen.queryAllByTitle('Change signature').length;
const finish = () => screen.getByTestId('finish-bar').querySelector('button.primary-btn');

describe('Nexus Sign - one signature block at a time', () => {
  it('signs only the block that was clicked, and Finish waits for every one', async () => {
    const onSubmit = vi.fn();
    render(<SigningDoc payload={payload} busy={false} onSubmit={onSubmit} onAct={vi.fn()} onDecline={vi.fn()} />);
    const blocks = () => screen.getAllByRole('button', { name: /^Sign( here)?$/i });
    expect(blocks()).toHaveLength(2);
    fireEvent.click(blocks()[0]);
    fireEvent.click(screen.getByRole('button', { name: /Adopt & Sign/ }));
    await waitFor(() => expect(signed()).toBe(1));          // the typed name waits for its letters
    expect(blocks()).toHaveLength(1);
    fireEvent.click(finish());
    expect(onSubmit).not.toHaveBeenCalled();

    // The second takes one click, with the same signature - no pad again.
    fireEvent.click(blocks()[0]);
    expect(screen.queryByRole('button', { name: /Adopt & Sign/ })).toBeNull();
    expect(signed()).toBe(2);
    fireEvent.click(finish());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('someone who already signed sees every block signed', () => {
    render(<SigningDoc payload={{ ...payload, mySignature: { kind: 'typed', data: 'Jane Doe' } }} busy={false} onSubmit={vi.fn()} onAct={vi.fn()} onDecline={vi.fn()} />);
    expect(signed()).toBe(2);
  });
});
