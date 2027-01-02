import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act, screen } from '@testing-library/react';

// The one place a saved punch is retried (01/01/2027). It lived on the Time
// Clock page: a punch saved from Home sat on the phone until the app was
// restarted. The real queues run; only the server is faked.
const api = vi.hoisted(() => ({ timePunch: vi.fn(), timeStatus: vi.fn(), timeSelfPunch: vi.fn(), timeBodRecord: vi.fn() }));
vi.mock('../api', () => ({ api }));
const { useParkedPunch, useParkedRetry, SETTLED_EVENT } = await import('./useParkedPunch');
const { punchDurable, clearPending, readPending } = await import('./punchQueue');
const { bodDurable, clearPendingBods, readPendingBods } = await import('./bodQueue');

const netErr = () => new Error('Failed to fetch');
const told = vi.fn();
function App() { useParkedRetry(told); const p = useParkedPunch(); return <div>{p ? `saved ${p.kind}` : 'nothing saved'}</div>; }
const go = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const down = () => { for (const f of Object.values(api)) f.mockReset().mockRejectedValue(netErr()); };
const up = () => {
  api.timeStatus.mockReset().mockResolvedValue({ allowed: ['in'], lastPunch: null });
  api.timePunch.mockReset().mockImplementation(async (b) => ({ punch: { kind: b.kind, at: b.clicked_at } }));
  api.timeBodRecord.mockReset().mockResolvedValue({ ok: true });
};
// Pressed with no signal, from whatever screen.
const press = async () => { const p = punchDurable({ kind: 'in', tzOffsetMin: 0 }); await go(6000); return p; };

beforeEach(() => { vi.useFakeTimers(); clearPending(); clearPendingBods(); told.mockReset(); down(); });
afterEach(() => { cleanup(); clearPending(); clearPendingBods(); vi.useRealTimers(); });

describe('a punch saved on the phone', () => {
  it('goes in by itself once the signal is back, with nobody pressing anything, and is told once', async () => {
    render(<App />);
    expect((await press()).queued).toBe(true);
    expect(screen.getByText('saved in')).toBeTruthy();
    const pressedAt = readPending().at;
    up();
    await go(70000);
    expect(api.timePunch).toHaveBeenCalledTimes(1);
    expect(api.timePunch.mock.calls[0][0].clicked_at).toBe(pressedAt);
    expect(screen.getByText('nothing saved')).toBeTruthy();
    expect(told).toHaveBeenCalledTimes(1);
    await go(200000);
    expect(api.timePunch).toHaveBeenCalledTimes(1);   // once, and the retries stop
  });

  it.each(['online', 'pageshow'])('goes at once on %s', async (event) => {
    render(<App />);
    await press();
    await go(30000);
    up();
    await act(async () => { window.dispatchEvent(new Event(event)); });
    await go(400);
    expect(api.timePunch).toHaveBeenCalledTimes(1);
  });

  it('a screen that says it itself is the only one that does', async () => {
    const page = vi.fn((e) => { e.detail.told = true; });
    window.addEventListener(SETTLED_EVENT, page);
    render(<App />);
    await press();
    up();
    await go(70000);
    window.removeEventListener(SETTLED_EVENT, page);
    expect(page).toHaveBeenCalledTimes(1);
    expect(told).not.toHaveBeenCalled();
  });

  it('a day message left on the phone goes the same way', async () => {
    render(<App />);
    const p = bodDurable({ kind: 'bod', message: 'Morning' });
    await go(5000);
    expect((await p).queued).toBe(true);
    up();
    await go(70000);
    expect(api.timeBodRecord).toHaveBeenCalledTimes(1);
    expect(readPendingBods()).toEqual([]);
  });
});
