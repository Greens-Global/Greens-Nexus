// The three holes the 01/01/2027 review found in the two hand-written autosaves.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { hasUnsavedWork } from '../lib/dialogGuard';
import useAutosave from './useAutosave';

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const setup = (send, onError = vi.fn()) => ({ ...renderHook(() => useAutosave(send, { key: 't', label: 'Page', onError })), onError });

describe('useAutosave', () => {
  it('words typed while a save is on its way are sent by the next one', async () => {
    let text = 'a'; const sent = []; let land;
    const { result } = setup(() => { sent.push(text); return new Promise((r) => { land = r; }); });
    act(() => result.current.touch());
    await settle(1500);
    text = 'ab'; act(() => result.current.touch());
    await act(async () => { land({}); });
    expect(result.current.dirty).toBe(true);   // not "Saved"
    await settle(1500);
    await act(async () => { land({}); });
    expect(sent).toEqual(['a', 'ab']);
    expect(result.current.dirty).toBe(false);
  });

  it('a save that failed is tried again, and says so until then', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
    const { result, onError } = setup(send);
    act(() => result.current.touch());
    await settle(1500);
    expect([result.current.words, onError.mock.calls.length]).toEqual(['Not saved yet', 1]);
    await settle(8000);
    expect([send.mock.calls.length, result.current.dirty]).toEqual([2, false]);
  });

  it("somebody else's version is not overwritten by trying again", async () => {
    const send = vi.fn().mockRejectedValue(Object.assign(new Error('changed'), { status: 409 }));
    const { result } = setup(send);
    act(() => result.current.touch());
    await settle(60000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('leaving the module asks while something is unsaved', async () => {
    const { result } = setup(() => Promise.resolve({}));
    act(() => result.current.touch());
    expect(hasUnsavedWork()).toBe(true);
    await settle(1500);
    expect(hasUnsavedWork()).toBe(false);
  });
});
