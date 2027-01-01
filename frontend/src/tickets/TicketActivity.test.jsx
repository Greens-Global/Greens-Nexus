import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

// The Activity list: a failed read says so (it said "No activity yet."), it
// reads again when the ticket moves, and the desk's own files read as words.

const getTicketActivity = vi.fn();
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => (k === 'getTicketActivity' ? getTicketActivity : () => Promise.resolve([])) }) }));
const { TicketActivity } = await import('./TicketActivity');
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const show = (key) => <TicketActivity ticketId="t1" reloadKey={key} nameOf={(e) => e} plain />;
afterEach(() => { cleanup(); getTicketActivity.mockReset(); });

describe('TicketActivity', () => {
  it('a failed read says so and can be tried again', async () => {
    getTicketActivity.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ id: 'a', type: 'priority_changed', actorId: 'x', detail: 'set priority to high', at: '2026-12-01T10:00:00Z' }]);
    render(show('1')); await settle();
    expect(screen.queryByText('No activity yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); await settle();
    expect(screen.getByText('set priority to high')).toBeTruthy();
  });

  it('reads again when the ticket moves', async () => {
    getTicketActivity.mockResolvedValue([]);
    const { rerender } = render(show('1')); await settle();
    rerender(show('2')); await settle();
    expect(getTicketActivity).toHaveBeenCalledTimes(2);
  });

  it('an internal file is a sentence, never its stored form', async () => {
    getTicketActivity.mockResolvedValue([
      { id: 'a', type: 'attached', actorId: 'x', detail: '{"internal":true,"text":"attached \\"quote.pdf\\""}', at: '2026-12-01T10:00:00Z' },
      { id: 'b', type: 'attached', actorId: 'x', detail: 'attached "photo.jpg"', at: '2026-12-01T10:00:00Z' }]);
    render(show('1')); await settle();
    expect(screen.getByText('attached "quote.pdf" (internal)')).toBeTruthy();
    expect(screen.getByText('attached "photo.jpg"')).toBeTruthy();
  });
});
