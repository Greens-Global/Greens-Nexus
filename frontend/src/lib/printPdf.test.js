import { describe, it, expect, vi, afterEach } from 'vitest';
import { printPdf } from './printPdf';

// Print a PDF in hand (12/01/2026): a hidden frame on a computer, a new tab on
// a touch browser - never a picture of the screen.
const media = (coarse) => { window.matchMedia = vi.fn(() => ({ matches: coarse })); };

afterEach(() => { document.querySelectorAll('iframe').forEach((f) => f.remove()); vi.restoreAllMocks(); });

describe('printPdf', () => {
  it('puts the file in a hidden frame and prints it there', () => {
    media(false);
    URL.createObjectURL = vi.fn(() => 'blob:print');
    expect(printPdf(new Uint8Array([37, 80, 68, 70]))).toBe('frame');
    const frame = document.querySelector('iframe[aria-hidden="true"]');
    expect(frame.getAttribute('src')).toBe('blob:print');
    expect(frame.style.visibility).toBe('hidden');
    const made = URL.createObjectURL.mock.calls[0][0];
    expect(made).toBeInstanceOf(Blob);
    expect(made.type).toBe('application/pdf');
    const print = vi.fn();
    Object.defineProperty(frame, 'contentWindow', { value: { focus: vi.fn(), print }, configurable: true });
    frame.onload();
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('opens a new tab when the frame will not print', () => {
    media(false);
    URL.createObjectURL = vi.fn(() => 'blob:print');
    const tab = { location: { href: '' } };
    vi.spyOn(window, 'open').mockReturnValue(tab);
    printPdf(new Blob(['%PDF'], { type: 'application/pdf' }));
    const frame = document.querySelector('iframe[aria-hidden="true"]');
    Object.defineProperty(frame, 'contentWindow', { value: { focus: () => { throw new Error('blocked'); } }, configurable: true });
    frame.onload();
    expect(tab.location.href).toBe('blob:print');
  });

  it('opens a new tab on a touch browser', () => {
    media(true);
    URL.createObjectURL = vi.fn(() => 'blob:print');
    const tab = { location: { href: '' } };
    vi.spyOn(window, 'open').mockReturnValue(tab);
    expect(printPdf(new Blob(['%PDF']))).toBe('tab');
    expect(tab.location.href).toBe('blob:print');
    expect(document.querySelector('iframe[aria-hidden="true"]')).toBeNull();
  });

  it('opens that tab in the tap, before a PDF still being made is ready', async () => {
    media(true);
    URL.createObjectURL = vi.fn(() => 'blob:print');
    const tab = { location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    let land;
    const done = printPdf(() => new Promise((r) => { land = r; }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(tab.location.href).toBe('');
    land(new Uint8Array([37]));
    expect(await done).toBe('tab');
    expect(tab.location.href).toBe('blob:print');
    await expect(printPdf(() => Promise.reject(new Error('No figures')))).rejects.toThrow('No figures');
    expect(tab.close).toHaveBeenCalled();
  });
});
