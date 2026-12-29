import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const alert = vi.hoisted(() => vi.fn());
vi.mock('../../ui/dialog', () => ({ dialog: { alert } }));
const { useRightAway } = await import('./rightAway');
const later = () => { const p = {}; p.promise = new Promise((ok, no) => { p.ok = ok; p.no = no; }); return p; };
afterEach(() => { cleanup(); alert.mockClear(); });

describe('an edit shown right away', () => {
  it('reads as made before the server answers, then follows what is kept', async () => {
    const save = later();
    const { result, rerender } = renderHook(({ kept }) => useRightAway(kept), { initialProps: { kept: 'old' } });
    let done;
    act(() => { done = result.current.put('new', () => save.promise); });
    expect([result.current.value, result.current.waiting]).toEqual(['new', true]);
    rerender({ kept: 'new' });
    await act(async () => { save.ok(); await done; });
    expect([result.current.value, result.current.waiting, result.current.error]).toEqual(['new', false, '']);
  });
  it('a refusal puts the old value back and says why', async () => {
    const { result } = renderHook(() => useRightAway('old'));
    let ok;
    await act(async () => { ok = await result.current.put('new', async () => { throw new Error('Not yours'); }); });
    expect([ok, result.current.value, result.current.error]).toEqual([false, 'old', 'Not yours']);
    expect(alert).not.toHaveBeenCalled();
  });
  it('two edits go in order, and the last one is the one shown', async () => {
    const first = later();
    const sent = [];
    const { result } = renderHook(() => useRightAway('a'));
    let end;
    act(() => { result.current.put('b', () => { sent.push('b'); return first.promise; }); });
    act(() => { end = result.current.put('c', async () => { sent.push('c'); }); });
    await act(async () => { await Promise.resolve(); });
    expect([sent, result.current.value]).toEqual([['b'], 'c']);
    await act(async () => { first.no(new Error('no')); await end; });
    expect(sent).toEqual(['b', 'c']);
  });
  it('a refusal after the cell is gone is still said', async () => {
    const save = later();
    const { result, unmount } = renderHook(() => useRightAway('old', { what: 'The note on IA-5' }));
    let done;
    act(() => { done = result.current.put('new', () => save.promise); });
    unmount();
    save.no(new Error('Could not save.'));
    await done;
    expect(alert).toHaveBeenCalledWith('The note on IA-5: Could not save.', { title: 'Not Saved' });
  });
});
