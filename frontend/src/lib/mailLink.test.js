import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../api', () => ({ api: {} }));
const { captureMailLink, takeMailLink, openMailLink } = await import('./mailLink');

// An email's Approve / Reject link (12/09/2026): read once, kept for the tab
// through sign-in, taken off the address, and opened in Approvals - never
// decided here.
function fakeWin(href) {
  const store = new Map();
  const win = {
    location: { href },
    history: { state: null, replaced: null, replaceState(state, _t, url) { this.replaced = url; } },
    sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  };
  return win;
}

function deps(answer) {
  return {
    api: { mailLinkOpen: vi.fn(() => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer))) },
    openApproval: vi.fn(),
    alert: vi.fn(),
  };
}

function keep(token) {
  sessionStorage.setItem('nx-mail-link', JSON.stringify({ token, at: Date.now() }));
}

describe('mailLink', () => {
  beforeEach(() => sessionStorage.clear());

  it('keeps the link for the tab, cleans the address and hands it over once', () => {
    const win = fakeWin('https://nexus.test/dashboard/approvals?mailLink=abc.def&x=1');
    expect(captureMailLink(win, 1000)).toBe('abc.def');
    expect(win.history.replaced).toBe('/dashboard/approvals?x=1');
    expect(takeMailLink(win, 2000)).toBe('abc.def');
    expect(takeMailLink(win, 2000)).toBe('');
  });

  it('drops a link nobody took within ten minutes, and ignores an address without one', () => {
    const win = fakeWin('https://nexus.test/?mailLink=t');
    captureMailLink(win, 0);
    expect(takeMailLink(win, 11 * 60 * 1000)).toBe('');
    expect(captureMailLink(fakeWin('https://nexus.test/dashboard'))).toBe('');
  });

  it('opens the named request in Approvals and decides nothing', async () => {
    keep('tok');
    const d = deps({ keys: ['time_off:r1', 'time_off_hr:r1'], group: 'timeoff', decided: '' });
    expect(await openMailLink(d)).toBe('opened');
    expect(d.api.mailLinkOpen).toHaveBeenCalledWith('tok');
    expect(d.openApproval).toHaveBeenCalledWith(['time_off:r1', 'time_off_hr:r1'], 'timeoff');
    expect(d.alert).not.toHaveBeenCalled();
    expect(Object.keys(d.api)).toEqual(['mailLinkOpen']);   // no decide call exists here
  });

  it('says so when the request was already decided', async () => {
    keep('tok');
    const d = deps({ keys: ['task_approval:t1'], group: 'work', decided: 'Already approved.' });
    expect(await openMailLink(d)).toBe('decided');
    expect(d.alert).toHaveBeenCalledWith('Already approved.');
  });

  it("shows the server's words when the link was sent to someone else", async () => {
    keep('tok');
    const err = Object.assign(new Error('403'), { status: 403, detail: 'This link was sent to Sagar Kumar. Sign in as them to act on it.' });
    const d = deps(err);
    expect(await openMailLink(d)).toBe('refused');
    expect(d.alert).toHaveBeenCalledWith('This link was sent to Sagar Kumar. Sign in as them to act on it.');
    expect(d.openApproval).not.toHaveBeenCalled();
  });

  it('does nothing with no link waiting', async () => {
    const d = deps({});
    expect(await openMailLink(d)).toBe('');
    expect(d.api.mailLinkOpen).not.toHaveBeenCalled();
  });
});
