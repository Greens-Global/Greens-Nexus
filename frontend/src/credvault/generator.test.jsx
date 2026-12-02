import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { generatePassword, generatePassphrase, passwordStrength, randomInt, WORDS } from './generator';
import { useAutoHide, HIDE_AFTER_MS } from './useAutoHide';

describe('password generator (12/01/2026)', () => {
  it('makes the length asked for, 8 to 64, with every kind switched on', () => {
    for (const length of [8, 20, 64]) {
      const p = generatePassword({ length });
      expect(p).toHaveLength(length);
      expect(passwordStrength(p)).toBe('strong');         // a capital, a number and a symbol, always
    }
    expect(generatePassword({ length: 3 })).toHaveLength(8);
    expect(generatePassword({ length: 500 })).toHaveLength(64);
    expect(generatePassword({ length: 30, letters: false, symbols: false })).toMatch(/^[2-9]{30}$/);
    expect(generatePassword({ length: 30, numbers: false, symbols: false })).toMatch(/^[A-Za-z]{30}$/);
    expect(generatePassword({ letters: false, numbers: false, symbols: false })).toMatch(/[A-Za-z]/);   // never empty
  });
  it('makes a passphrase of 4 to 8 capitalized words with one digit', () => {
    const p = generatePassphrase({ words: 6, separator: '.' });
    const parts = p.split('.');
    expect(parts).toHaveLength(6);
    expect(parts.every((w) => WORDS.includes(w.replace(/\d$/, '').toLowerCase()))).toBe(true);
    expect(p.match(/\d/g)).toHaveLength(1);
    expect(passwordStrength(p)).toBe('strong');
    expect(generatePassphrase({ words: 20 }).split('-')).toHaveLength(8);
    expect(generatePassphrase({ words: 1, separator: '<' }).split('-')).toHaveLength(4);   // unknown separator = hyphen
  });
  it('draws every value in range', () => {
    const seen = new Set(Array.from({ length: 400 }, () => randomInt(7)));
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
  it('rates strength exactly as the server does (routers/credvault._eval_strength)', () => {
    expect(passwordStrength('')).toBe('weak');
    expect(passwordStrength('password')).toBe('weak');
    expect(passwordStrength('passwordpassword')).toBe('weak');          // length only
    expect(passwordStrength('Password1')).toBe('fair');
    expect(passwordStrength('Password-12345')).toBe('strong');
    expect(passwordStrength('abcdefghijk\u{1F600}')).toBe('fair');       // 12 code points, as Python counts: length + symbol
    expect(passwordStrength('abcdefghij\u{1F600}')).toBe('weak');        // 11 code points (12 UTF-16 units)
  });
});

describe('useAutoHide', () => {
  afterEach(() => vi.useRealTimers());
  it('hides 30 seconds after something is shown, and again after a new reveal', () => {
    vi.useFakeTimers();
    const hide = vi.fn();
    const { rerender } = renderHook(({ shown }) => useAutoHide(shown, hide), { initialProps: { shown: '' } });
    act(() => { vi.advanceTimersByTime(HIDE_AFTER_MS * 2); });
    expect(hide).not.toHaveBeenCalled();                  // nothing on screen
    rerender({ shown: 'a' });
    act(() => { vi.advanceTimersByTime(HIDE_AFTER_MS - 1000); });
    rerender({ shown: 'a,b' });                           // a second reveal starts the clock again
    act(() => { vi.advanceTimersByTime(HIDE_AFTER_MS - 1000); });
    expect(hide).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(hide).toHaveBeenCalledTimes(1);
  });
  it('hides at once when the tab is hidden', () => {
    const hide = vi.fn();
    renderHook(() => useAutoHide('a', hide));
    const was = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    } finally {
      if (was) Object.defineProperty(document, 'visibilityState', was); else delete document.visibilityState;
    }
    expect(hide).toHaveBeenCalledTimes(1);
  });
});
