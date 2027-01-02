import { describe, it, expect, vi, afterEach } from 'vitest';
import { copyText } from './copyText';

const clipboard = (v) => Object.defineProperty(navigator, 'clipboard', { value: v, configurable: true });
afterEach(() => { clipboard(undefined); delete window.ClipboardItem; });

// Safari: a write is taken only in the tap itself.
function safari() {
  let inTap = true;
  const held = [];
  window.ClipboardItem = class { constructor(items) { this.items = items; } };
  clipboard({
    write: vi.fn((items) => (inTap ? Promise.resolve(items[0].items['text/plain']).then((b) => { held.push(b); }) : Promise.reject(new Error('NotAllowedError')))),
    writeText: vi.fn(() => (inTap ? Promise.resolve() : Promise.reject(new Error('NotAllowedError')))),
  });
  return { held, endTap: () => { inTap = false; } };
}

describe('copyText', () => {
  it('starts the copy in the tap when the text still has to be fetched', async () => {
    const s = safari();
    let land;
    const done = copyText(() => new Promise((r) => { land = r; }));
    expect(navigator.clipboard.write).toHaveBeenCalledTimes(1);
    s.endTap();
    land('hunter2');
    expect(await done).toBe(true);
    expect(s.held).toHaveLength(1);
    expect(s.held[0].size).toBe(7);
  });

  it('writes a text that is here already in the tap itself', async () => {
    const s = safari();
    const done = copyText('abc');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('abc');
    s.endTap();
    expect(await done).toBe(true);
  });

  it('says false when the browser refused', async () => {
    const s = safari();
    s.endTap();
    expect(await copyText('hunter2')).toBe(false);
    expect(await copyText(async () => 'hunter2')).toBe(false);
    clipboard(undefined);
    expect(await copyText('hunter2')).toBe(false);
  });

  it('throws what fetching the text threw, and never claims an empty copy', async () => {
    safari();
    await expect(copyText(() => Promise.reject(new Error('Code needed')))).rejects.toThrow('Code needed');
    expect(await copyText(async () => '')).toBe(false);
  });

  it('writes it once it is here on a browser with no promise copy', async () => {
    clipboard({ writeText: vi.fn(() => Promise.resolve()) });
    expect(await copyText(async () => 'abc')).toBe(true);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('abc');
  });
});
