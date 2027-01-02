import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const api = vi.hoisted(() => ({ screenLock: vi.fn(), screenLockNow: vi.fn(), screenUnlock: vi.fn(), screenLockReady: vi.fn() }));
const device = vi.hoisted(() => ({ computer: true }));
vi.mock('../api', () => ({ api }));
vi.mock('./computer', () => ({ isComputer: () => device.computer }));
vi.mock('./previewSignIn', () => ({ PREVIEW_HOST: false }));
import * as L from './screenLock';
import { waits, _resetGate } from './lockGate';

const MIN = 60_000;
const SERVER = { on: true, locked: false, pinSet: true, minutes: 60, maxMinutes: 60, choices: [5, 10, 15, 30], resetPin: null, justSignedIn: false };
const me = (server = {}) => ({ email: 'Desk@example.com', name: 'Desk Person', screenLock: { ...SERVER, ...server } });
const move = () => window.dispatchEvent(new Event('pointermove'));
const settle = () => vi.advanceTimersByTimeAsync(20);

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2027-01-04T17:00:00Z'));
  localStorage.clear(); document.body.innerHTML = ''; device.computer = true;
  L._resetScreenLock(); _resetGate();
  api.screenLock.mockReset().mockResolvedValue({ ...SERVER, locked: true });
  api.screenLockNow.mockReset().mockResolvedValue({ ...SERVER, locked: true });
  api.screenUnlock.mockReset().mockResolvedValue({ ok: true });
  api.screenLockReady.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => { L._resetScreenLock(); vi.useRealTimers(); });

describe('when it locks', () => {
  it('after an hour away, not before, and the server is told', async () => {
    L.startScreenLock(me());
    await vi.advanceTimersByTimeAsync(59 * MIN);
    expect(L.lockState().covered).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(L.lockState()).toMatchObject({ covered: true, why: 'away' });
    expect(api.screenLockNow).toHaveBeenCalledTimes(1);
    expect(waits('/tasks')).toBe(true);
  });
  it('a move starts the hour again, and so does one in another tab', async () => {
    L.startScreenLock(me());
    await vi.advanceTimersByTimeAsync(50 * MIN); move();
    await vi.advanceTimersByTimeAsync(50 * MIN); localStorage.setItem('nexus:last-here', String(Date.now()));
    await vi.advanceTimersByTimeAsync(50 * MIN);
    expect(L.lockState().covered).toBe(false);
  });
  it('a laptop that slept locks on the first move, it does not count as being here', async () => {
    L.startScreenLock(me());
    vi.setSystemTime(Date.now() + 3 * 60 * MIN);         // asleep: no timer ran
    move();
    expect(L.lockState().covered).toBe(true);
  });
  it("a person's own shorter time", async () => {
    L.startScreenLock(me({ minutes: 15 }));
    await vi.advanceTimersByTimeAsync(16 * MIN);
    expect(L.lockState().covered).toBe(true);
  });
  it('not while a video plays or a meeting is recorded', async () => {
    L.startScreenLock(me());
    const v = document.createElement('video');
    Object.defineProperty(v, 'paused', { value: false, configurable: true });
    document.body.appendChild(v);
    await vi.advanceTimersByTimeAsync(90 * MIN);
    expect(L.lockState().covered).toBe(false);
    v.remove();
    const done = L.keepOpen();
    await vi.advanceTimersByTimeAsync(90 * MIN);
    expect(L.lockState().covered).toBe(false);
    done();
    await vi.advanceTimersByTimeAsync(61 * MIN);
    expect(L.lockState().covered).toBe(true);
  });
});

describe('who it never touches', () => {
  const never = async () => {
    await vi.advanceTimersByTimeAsync(5 * 60 * MIN); move(); L.lockNow();
    expect(L.lockState().covered).toBe(false);
    expect(api.screenLockNow).not.toHaveBeenCalled();
    L.offerPin(); L.openPinSetup('change');
  };
  it('a phone or a tablet, PIN or not', async () => { device.computer = false; L.startScreenLock(me()); await never(); expect(L.lockState().setup).toBe(null); });
  it('no PIN set', async () => { L.startScreenLock(me({ pinSet: false })); await never(); expect(L.lockState().setup).toBe('change'); });
  it('turned off in Settings', async () => { L.startScreenLock(me({ on: false })); await never(); expect(L.lockState().setup).toBe(null); });
  it('a sign-in without a session (local development)', async () => { L.startScreenLock({ email: 'a@example.com', mode: 'bearer', screenLock: null }); await never(); expect(api.screenLock).not.toHaveBeenCalled(); });
});

describe('one browser, several tabs and people', () => {
  const gone = () => { const replace = vi.fn(); vi.stubGlobal('location', { ...window.location, replace }); return replace; };
  afterEach(() => vi.unstubAllGlobals());
  it("somebody else's PIN never opens this person's page", async () => {
    const replace = gone();
    L.startScreenLock(me({ locked: true }));
    api.screenUnlock.mockResolvedValue({ ok: true, who: 'other@example.com' });
    L.tryPin('7391'); await settle();
    expect(replace).toHaveBeenCalledWith('/');
    expect(L.lockState().covered).toBe(true);
  });
  it('nor does their having no PIN at all', async () => {
    const replace = gone();
    L.startScreenLock(me()); L.lockNow();
    api.screenLockNow.mockRejectedValue({ status: 409, detail: { code: 'no_pin' } });
    api.screenLock.mockResolvedValue({ ...SERVER, pinSet: false, who: 'other@example.com' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(replace).toHaveBeenCalledWith('/');
    expect(L.lockState().covered).toBe(true);
  });
  it('everything wiped (signed out or in elsewhere): asked at once', async () => {
    const replace = gone();
    L.startScreenLock(me({ locked: true }));
    api.screenLock.mockResolvedValue({ ...SERVER, who: 'other@example.com' });
    window.dispatchEvent(new StorageEvent('storage', { key: null })); await settle();
    expect(replace).toHaveBeenCalled();
  });
  it('a tab opened with no signal still says somebody is here, and reads the lock when it is back', async () => {
    L.startScreenLock({ email: 'desk@example.com', offline: true });
    await vi.advanceTimersByTimeAsync(10 * MIN); move();
    expect(Number(localStorage.getItem('nexus:last-here'))).toBe(Date.now());
    api.screenLock.mockResolvedValue({ ...SERVER });
    window.dispatchEvent(new Event('online')); await settle();
    expect(L.lockState().usable).toBe(true);
  });
  it('the server could not read the lock at the start: asked again, and this tab takes part', async () => {
    api.screenLock.mockResolvedValue({ ...SERVER });
    L.startScreenLock({ email: 'desk@example.com', mode: 'session', screenLock: null }); await settle();
    expect(L.lockState().usable).toBe(true);
    await vi.advanceTimersByTimeAsync(61 * MIN);
    expect(L.lockState().covered).toBe(true);
  });
  it("a late refusal after the PIN does not leave the page covered: the server's word counts", async () => {
    L.startScreenLock(me());
    api.screenLock.mockResolvedValue({ ...SERVER });
    window.dispatchEvent(new CustomEvent('nexus:screen-locked'));
    expect(L.lockState().covered).toBe(true);
    await settle();
    expect(L.lockState().covered).toBe(false);
  });
  it('the server is told once that this is a computer, and only with a PIN', () => {
    L.startScreenLock(me({ pinSet: false })); expect(api.screenLockReady).not.toHaveBeenCalled();
    L._resetScreenLock(); L.startScreenLock(me()); expect(api.screenLockReady).toHaveBeenCalledTimes(1);
    L._resetScreenLock(); L.startScreenLock(me({ ready: true })); expect(api.screenLockReady).toHaveBeenCalledTimes(1);
  });
});

describe('opening the app', () => {
  it('opens on the lock when the server holds it', () => { L.startScreenLock(me({ locked: true })); expect(L.lockState().covered).toBe(true); });
  it('opens on the lock when the last visit was over an hour ago', () => {
    localStorage.setItem('nexus:last-here', String(Date.now() - 61 * MIN));
    L.startScreenLock(me());
    expect(L.lockState().covered).toBe(true);
  });
  it('but not straight after signing in', () => {
    localStorage.setItem('nexus:last-here', String(Date.now() - 48 * 60 * MIN));
    L.startScreenLock(me({ justSignedIn: true }));
    expect(L.lockState().covered).toBe(false);
  });
  it('with no signal a locked computer stays locked, and a phone opens', () => {
    localStorage.setItem('nexus:locked', JSON.stringify({ email: 'desk@example.com' }));
    L.startScreenLock({ email: 'desk@example.com', offline: true });
    expect(L.lockState().covered).toBe(true);
    L._resetScreenLock(); device.computer = false;
    L.startScreenLock({ email: 'desk@example.com', offline: true });
    expect(L.lockState().covered).toBe(false);
  });
  it("somebody else's mark on this browser means nothing", () => {
    localStorage.setItem('nexus:locked', JSON.stringify({ email: 'other@example.com' }));
    L.startScreenLock(me());
    expect(L.lockState().covered).toBe(false);
  });
});

describe('the PIN', () => {
  it('opens, lets the waiting requests go and frees the boot', async () => {
    L.startScreenLock(me({ locked: true }));
    const open = vi.fn(); L.whenOpen().then(open);
    await L.tryPin('4829'); await settle();
    expect(open).not.toHaveBeenCalled();
    L.openUp(); await settle();
    expect(open).toHaveBeenCalled();
    expect(L.lockState().covered).toBe(false);
    expect(waits('/tasks')).toBe(false);
    expect(localStorage.getItem('nexus:locked')).toBe(null);
  });
  it('a page covered here but open on the server locks first: no four digits walk in', async () => {
    L.startScreenLock(me({ locked: true }));
    api.screenUnlock.mockRejectedValueOnce({ detail: { code: 'not_locked' } }).mockRejectedValueOnce({ detail: { code: 'screen_pin_wrong', triesLeft: 4 } });
    await expect(L.tryPin('0000')).rejects.toMatchObject({ detail: { code: 'screen_pin_wrong' } });
    expect(api.screenLockNow).toHaveBeenCalledTimes(1);
    expect(L.lockState().covered).toBe(true);
  });
  it('the server will not lock this browser: the page comes back, the app is drawn', async () => {
    api.screenLockNow.mockRejectedValue({ status: 409, detail: { code: 'no_pin' } });
    api.screenLock.mockResolvedValue({ ...SERVER, pinSet: false });
    L.startScreenLock(me()); L.lockNow();
    const open = vi.fn(); L.whenOpen().then(open);
    expect(L.lockState().covered).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(L.lockState().covered).toBe(false);
    expect(open).toHaveBeenCalled();
  });
  it('is offered once a day, never over something open', () => {
    L.startScreenLock(me({ pinSet: false }));
    document.body.innerHTML = '<div class="modal-overlay"></div>';
    L.offerPin(); expect(L.lockState().setup).toBe(null);
    document.body.innerHTML = '';
    L.offerPin(); expect(L.lockState().setup).toBe('ask');
    L.closePinSetup(); L.offerPin(); expect(L.lockState().setup).toBe(null);
    vi.setSystemTime(Date.now() + 24 * 60 * MIN);
    L.offerPin(); expect(L.lockState().setup).toBe('ask');
  });
});
