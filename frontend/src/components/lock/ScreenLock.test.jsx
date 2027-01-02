import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const store = vi.hoisted(() => ({ s: {}, tryPin: vi.fn(), openUp: vi.fn(), closePinSetup: vi.fn() }));
const api = vi.hoisted(() => ({ screenPinTargets: vi.fn(), screenPinCode: vi.fn(), screenPinCheck: vi.fn(), saveScreenPin: vi.fn() }));
vi.mock('../../api', () => ({ api }));
vi.mock('../../bffAuth', () => ({ bffLogout: vi.fn() }));
vi.mock('../../lib/screenLock', () => ({ useScreenLock: () => store.s, tryPin: store.tryPin, openUp: store.openUp, closePinSetup: store.closePinSetup, setLockServer: vi.fn() }));
import ScreenLock, { guardKeys } from './ScreenLock';
import { hasUnsavedWork } from '../../lib/dialogGuard';

guardKeys();

const SERVER = { on: true, locked: true, pinSet: true, minutes: 60, maxMinutes: 60, triesLeft: 5, waiting: 3, clock: { state: 'in', minutes: 350, at: new Date().toISOString() }, lockedAt: new Date().toISOString() };
const show = (s) => { store.s = { covered: true, setup: null, why: 'away', me: { email: 'desk@example.com', name: 'Desk Person' }, server: SERVER, ...s }; return render(<ScreenLock />, { container: Object.assign(document.body.appendChild(document.createElement('div')), { id: 'nx-screen-lock' }) }); };
const type = (v) => fireEvent.change(document.querySelector('.nxlk-pin'), { target: { value: v } });
afterEach(() => { cleanup(); document.body.innerHTML = ''; vi.clearAllMocks(); });

describe('ScreenLock', () => {
  it('draws nothing while open', () => { show({ covered: false }); expect(document.querySelector('.nxlk')).toBe(null); });
  it('says who, why, the clock and only how many notifications', () => {
    show();
    expect(screen.getByText('Desk Person')).toBeTruthy();
    expect(screen.getByText('Locked after 1 hour away')).toBeTruthy();
    expect(screen.getByText('Clocked In').parentElement.textContent).toBe('Clocked In5h 50m');
    expect(screen.getByText('3 new notifications')).toBeTruthy();
    expect(document.querySelectorAll('.nxlk-seg').length).toBe(4);
  });
  it('the page behind cannot be reached, and comes back', () => {
    const app = Object.assign(document.body.appendChild(document.createElement('div')), { id: 'root' });
    const { unmount } = show();
    expect(app.inert).toBe(true);
    expect(document.title).toBe('Nexus');
    const heard = vi.fn(); window.addEventListener('keydown', heard);
    fireEvent.keyDown(document.querySelector('.nxlk-pin'), { key: 'f', ctrlKey: true });
    expect(heard).not.toHaveBeenCalled();
    unmount();
    expect(app.inert).toBe(false);
    window.removeEventListener('keydown', heard);
  });
  it('work in a popup behind it is still unsaved work, and its own box is not', () => {
    const app = Object.assign(document.body.appendChild(document.createElement('div')), { id: 'root' });
    app.innerHTML = '<div class="modal-overlay" data-nx-dirty="1" style="position:fixed"><div class="modal-content"><textarea></textarea></div></div>';
    const { unmount } = show();
    hasUnsavedWork();
    expect(app.querySelector('[data-nx-dirty]')).toBeTruthy();
    expect(document.querySelector('.nxlk').closest('[data-nx-noguard]')).toBeTruthy();
    unmount();
    expect(app.hasAttribute('data-nxlk')).toBe(false);
  });
  it('takes digits only and asks on the fourth', async () => {
    store.tryPin.mockRejectedValue({ status: 400, detail: { code: 'screen_pin_wrong', triesLeft: 1 } });
    show();
    type('48a'); expect(store.tryPin).not.toHaveBeenCalled();
    await act(async () => { type('4829'); });
    expect(store.tryPin).toHaveBeenCalledWith('4829');
    expect(screen.getByText("That PIN didn't match. 1 try left.")).toBeTruthy();
  });
  it('too many tries: only signing in', () => {
    show({ server: { ...SERVER, triesLeft: 0 } });
    expect(screen.getByText('Too many tries. Desk has been alerted.')).toBeTruthy();
    expect(screen.getByText('Sign In With Microsoft')).toBeTruthy();
    expect(document.querySelector('.nxlk-pin')).toBe(null);
  });
  it('a partner with no Microsoft account signs in their own way', () => {
    show({ server: { ...SERVER, guest: true, triesLeft: 0 } });
    expect(screen.getByText('Sign In Again')).toBeTruthy();
  });
  it('no texted code: email is offered', async () => {
    api.screenPinTargets.mockResolvedValue({ needed: true, sms: { available: true }, email: { available: true } });
    api.screenPinCode.mockRejectedValue({ status: 502, message: 'Could not send the SMS code - please try Email instead.' });
    await act(async () => { show({ covered: false, setup: 'change', server: { ...SERVER, locked: false } }); });
    expect(screen.getByText(/please try Email/)).toBeTruthy();
    expect(screen.getByText('Email It Instead')).toBeTruthy();
    expect(document.querySelectorAll('.nxlk-seg').length).toBe(6);
  });
  it('after a lock-out it says so where the new PIN is picked', async () => {
    api.screenPinTargets.mockResolvedValue({ needed: false });
    await act(async () => { show({ covered: false, setup: 'reset', server: { ...SERVER, locked: false, wrongTries: 5 } }); });
    expect(screen.getByText('5 wrong PINs were tried while you were away')).toBeTruthy();
  });
});
