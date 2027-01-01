import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen, fireEvent, waitFor } from '@testing-library/react';

const getTaskTablePrefs = vi.fn();
const saveTaskTablePrefs = vi.fn(() => Promise.resolve({}));
vi.mock('../api', () => ({ api: { getTaskTablePrefs: (...a) => getTaskTablePrefs(...a), saveTaskTablePrefs: (...a) => saveTaskTablePrefs(...a) } }));
const { useSavedViews } = await import('./opsPrefs');
const { MAX_VIEWS, withView } = await import('./SavedViews');
const { default: OpsFilterBar } = await import('./OpsFilterBar');

const view = (n, sub = 'collections') => ({ id: n, name: n, sub });
const stored = (views) => ({ prefs: { 'ops-views': { data: { views } } } });
beforeEach(() => { vi.clearAllMocks(); });

describe('Saved Views', () => {
  it('replaces the same name on the same page, and never drops one to make room', () => {
    expect(withView([view('a'), view('b')], { ...view('A'), id: 'new' }).map((v) => v.id)).toEqual(['new', 'b']);
    const full = Array.from({ length: MAX_VIEWS }, (_, i) => view(`v${i}`));
    expect(withView(full, view('one more'))).toBeNull();
    expect(withView(full, { ...view('v3'), id: 'new' })).toHaveLength(MAX_VIEWS);
  });

  it('keeps a view another tab saved since this one opened', async () => {
    getTaskTablePrefs.mockResolvedValue(stored([]));
    const { result } = renderHook(() => useSavedViews());
    await waitFor(() => expect(getTaskTablePrefs).toHaveBeenCalled());
    getTaskTablePrefs.mockResolvedValue(stored([view('from the other tab')]));
    await act(() => result.current[1]((cur) => withView(cur, view('mine'))));
    expect(saveTaskTablePrefs).toHaveBeenLastCalledWith('ops-views', { data: { views: [view('mine'), view('from the other tab')] } });
    expect(result.current[0]).toHaveLength(2);
  });

  it('writes nothing when the stored list cannot be read or is full', async () => {
    const { result } = renderHook(() => useSavedViews());
    getTaskTablePrefs.mockRejectedValueOnce(new Error('offline'));
    await expect(result.current[1]((cur) => withView(cur, view('x')))).rejects.toThrow('offline');
    getTaskTablePrefs.mockResolvedValue(stored(Array.from({ length: MAX_VIEWS }, (_, i) => view(`v${i}`))));
    expect(await result.current[1]((cur) => withView(cur, view('x')))).toBeNull();
    expect(saveTaskTablePrefs).not.toHaveBeenCalled();
  });
});

describe('the period arrows', () => {
  const bar = (props) => {
    const onPeriod = vi.fn();
    render(<OpsFilterBar page="overview" data={{}} facilities={[]} ids={[]} onIds={() => {}} showPeriod onPeriod={onPeriod} first="2025-05-12" last="2026-06-15" {...props} />);
    return onPeriod;
  };
  const arrow = (name) => screen.getByRole('button', { name });

  it('stop at the last day Cubby has, whatever the date on this computer, and step by month', () => {
    const onPeriod = bar({ period: 'this-month', range: { key: 'this-month', from: '2026-06-01', to: '2026-06-15' } });
    expect(arrow('Next period').disabled).toBe(true);
    fireEvent.click(arrow('Previous period'));
    expect(onPeriod).toHaveBeenCalledWith({ period: 'custom', from: '2026-05-01', to: '2026-05-31' });
  });
  it('step This Year by a whole year', () => {
    const onPeriod = bar({ first: '2024-01-01', period: 'this-year', range: { key: 'this-year', from: '2026-01-01', to: '2026-06-15' } });
    fireEvent.click(arrow('Previous period'));
    expect(onPeriod).toHaveBeenCalledWith({ period: 'custom', from: '2025-01-01', to: '2025-12-31' });
  });
  it('do not go back before the first day with figures', () => {
    bar({ period: 'last-12', range: { key: 'last-12', from: '2025-06-16', to: '2026-06-15' } });
    expect(arrow('Previous period').disabled).toBe(true);
    expect(arrow('Previous period').title).toBe('Daily figures start 05/12/2025');
  });
});
