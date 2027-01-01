import { describe, it, expect, vi, afterEach } from 'vitest';
import { openFile, openTabNow } from './openFile';

const fakeTab = () => ({ opener: window, closed: false, close: vi.fn(), location: { href: '' }, document: {} });
afterEach(() => vi.restoreAllMocks());

describe('openFile', () => {
  it('opens the tab in the tap, before the address is known, and severs the opener', async () => {
    const tab = fakeTab();
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    let land;
    const done = openFile(() => new Promise((r) => { land = r; }));
    expect(open).toHaveBeenCalledTimes(1);           // not after the answer: Safari would block it
    expect(open.mock.calls[0][0]).toBe('');
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe('');
    land({ url: 'https://files/a.pdf' });
    await done;
    expect(tab.location.href).toBe('https://files/a.pdf');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('closes the waiting tab and throws when the file cannot be had', async () => {
    const tab = fakeTab();
    vi.spyOn(window, 'open').mockReturnValue(tab);
    await expect(openFile(() => Promise.reject(new Error('Gone')))).rejects.toThrow('Gone');
    expect(tab.close).toHaveBeenCalled();
    await expect(openFile(async () => ({}))).rejects.toThrow('could not be opened');
  });

  it('leaves a tab the person closed while it loaded alone', async () => {
    const tab = fakeTab();
    vi.spyOn(window, 'open').mockReturnValue(tab);
    await openFile(async () => { tab.closed = true; return 'https://files/a.pdf'; });
    expect(tab.location.href).toBe('');
  });

  it('opens the file in this window when no tab came back (an installed app)', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    await openFile(async () => ({ url: 'https://files/a.pdf' }));
    expect(assign).toHaveBeenCalledWith('https://files/a.pdf');
    vi.unstubAllGlobals();
  });

  it('saves a file made on this device when no tab came back', () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    openTabNow().go('blob:x', 'Sheet.pdf');
    expect(click).toHaveBeenCalledTimes(1);
  });
});
