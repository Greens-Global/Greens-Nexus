import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useTabDraft, isRecordDirty } from './useTabDraft';

afterEach(cleanup);

// A tab's draft is not dropped when the record is re-read under it (People
// review, 12/29/2026): what was typed stays, the fields nobody touched follow
// the server, a save that landed leaves the tab clean and Discard still goes
// back to the saved value.
const SEED = { first: 'Ana', title: 'Analyst', personal: { dob: '', gender: '' }, wcRate: '' };
const tab = (onSave = async () => true, saved = SEED) => renderHook(
  ({ value }) => useTabDraft(value, { label: 'Overview', onSave }), { initialProps: { value: saved } });

describe('useTabDraft', () => {
  it('a re-read that changes an untouched field is followed, and the edit stays open and clean', () => {
    const { result, rerender } = tab();
    act(() => result.current.startEdit());
    rerender({ value: { ...SEED, title: 'Senior Analyst' } });
    expect(result.current.editing).toBe(true);
    expect(result.current.draft.title).toBe('Senior Analyst');
    expect(result.current.dirty).toBe(false);
    expect(isRecordDirty()).toBe(false);
  });

  it('a re-read while another field is dirty keeps what was typed', () => {
    const { result, rerender } = tab();
    act(() => result.current.startEdit());
    act(() => result.current.patch({ first: 'Anna', personal: { ...result.current.draft.personal, gender: 'Female' } }));
    // The server moved the title and the date of birth; nobody here touched them.
    rerender({ value: { ...SEED, title: 'Senior Analyst', personal: { dob: '1990-02-03', gender: '' } } });
    expect(result.current.draft).toEqual({ first: 'Anna', title: 'Senior Analyst', personal: { dob: '1990-02-03', gender: 'Female' }, wcRate: '' });
    expect(result.current.dirty).toBe(true);
    expect(isRecordDirty()).toBe(true);
    // Discard goes back to the value as it is saved NOW.
    act(() => result.current.discard());
    expect(result.current.editing).toBe(false);
    expect(result.current.draft).toEqual({ ...SEED, title: 'Senior Analyst', personal: { dob: '1990-02-03', gender: '' } });
    expect(isRecordDirty()).toBe(false);
  });

  it('a save that landed leaves the tab clean, even when the server tidied what was typed', async () => {
    let rerenderWith = () => {};
    const onSave = vi.fn(async (draft) => {
      // The page re-reads the record before the save resolves, as onSaved does.
      rerenderWith({ value: { ...SEED, first: draft.first.trim() } });
      return true;
    });
    const { result, rerender } = tab(onSave);
    rerenderWith = rerender;
    act(() => result.current.startEdit());
    act(() => result.current.patch({ first: ' Anna ' }));
    expect(result.current.dirty).toBe(true);
    let ok;
    await act(async () => { ok = await result.current.save(); });
    expect(ok).toBe(true);
    expect(onSave).toHaveBeenCalledWith({ ...SEED, first: ' Anna ' });
    expect(result.current.editing).toBe(false);
    expect(result.current.dirty).toBe(false);
    expect(result.current.draft.first).toBe('Anna');
    expect(isRecordDirty()).toBe(false);
    // The next edit starts from the saved value.
    act(() => result.current.startEdit());
    expect(result.current.draft).toEqual({ ...SEED, first: 'Anna' });
    expect(result.current.dirty).toBe(false);
  });

  it('a save that failed for part keeps that part typed when the rest is re-read', async () => {
    // "Pay saved, but the workers' comp rate was not": the pay is re-read, the rate box keeps its figure.
    let rerenderWith = () => {};
    const onSave = vi.fn(async (draft) => {
      rerenderWith({ value: { ...SEED, title: draft.title } });
      return false;
    });
    const { result, rerender } = tab(onSave);
    rerenderWith = rerender;
    act(() => result.current.startEdit());
    act(() => result.current.patch({ title: 'Lead', wcRate: '0.84' }));
    let ok;
    await act(async () => { ok = await result.current.save(); });
    expect(ok).toBe(false);
    expect(result.current.editing).toBe(true);
    expect(result.current.draft).toEqual({ ...SEED, title: 'Lead', wcRate: '0.84' });
    expect(result.current.dirty).toBe(true);   // the rate is still unsaved
    expect(result.current.busy).toBe(false);
  });

  it('a save that failed outright keeps the edit open with everything typed', async () => {
    const { result } = tab(async () => { throw new Error('offline'); });
    act(() => result.current.startEdit());
    act(() => result.current.patch({ first: 'Anna' }));
    let ok;
    await act(async () => { ok = await result.current.save(); });
    expect(ok).toBe(false);
    expect(result.current.editing).toBe(true);
    expect(result.current.draft.first).toBe('Anna');
    expect(result.current.dirty).toBe(true);
  });
});
