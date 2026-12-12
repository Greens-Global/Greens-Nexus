// A passkey in place of the texted code (Neil, 12/11/2026): with one for this
// site the check opens on Use Passkey and the code is one tap away; after a
// code, this device's own check is offered once per browser; a cancelled
// prompt opens nothing; what reaches the server is base64url JSON.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  cvOtpTargets: vi.fn(), cvOtpRequest: vi.fn(), cvOtpVerify: vi.fn(), cvPasskeys: vi.fn(),
  cvPasskeyCheckOptions: vi.fn(), cvPasskeyCheckVerify: vi.fn(), cvPasskeyAddOptions: vi.fn(), cvPasskeyAddVerify: vi.fn(),
}));
vi.mock('../api', () => ({ api }));

const { VaultOtpModal } = await import('./vaultShared');
const { b64uToBytes, bytesToB64u, forThisSite } = await import('./gatePasskey');

const buf = (...n) => new Uint8Array(n).buffer;
let get, create;

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  try { localStorage.removeItem('nexus:passwords-passkey-offered'); } catch { /* none */ }
  api.cvOtpTargets.mockResolvedValue({ email: { masked: 'p•••@greensglobal.com' }, sms: { available: false } });
  get = vi.fn(); create = vi.fn();
  window.PublicKeyCredential = { isUserVerifyingPlatformAuthenticatorAvailable: () => Promise.resolve(true) };
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get, create } });
});
afterEach(() => { delete window.PublicKeyCredential; });

describe('a passkey in place of the code', () => {
  it('base64url both ways, and only passkeys made on this site count', () => {
    expect(bytesToB64u(buf(251, 255, 0))).toBe('-_8A');
    expect([...b64uToBytes('-_8A')]).toEqual([251, 255, 0]);
    const host = window.location.hostname;
    expect(forThisSite([{ id: 'a', site: host }, { id: 'b', site: 'dev.example' }]).map((p) => p.id)).toEqual(['a']);
  });

  it('with one for this site: Use Passkey checks it and the action goes on, no code sent', async () => {
    api.cvPasskeys.mockResolvedValue({ passkeys: [{ id: 'p1', label: 'Mac', site: window.location.hostname }] });
    api.cvPasskeyCheckOptions.mockResolvedValue({ challengeId: 'ch9', options: { challenge: 'AQID', allowCredentials: [{ type: 'public-key', id: 'BAU' }] } });
    get.mockResolvedValue({ id: 'BAU', type: 'public-key', rawId: buf(4, 5),
      response: { clientDataJSON: buf(1), authenticatorData: buf(2), signature: buf(3), userHandle: null } });
    api.cvPasskeyCheckVerify.mockResolvedValue({ ok: true });
    const onVerified = vi.fn();
    render(<VaultOtpModal onClose={() => {}} onVerified={onVerified} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use Passkey' }));
    await waitFor(() => expect(onVerified).toHaveBeenCalled());
    const arg = get.mock.calls[0][0].publicKey;
    expect([...arg.challenge]).toEqual([1, 2, 3]);                                   // bytes for the browser
    expect([...arg.allowCredentials[0].id]).toEqual([4, 5]);
    expect(api.cvPasskeyCheckOptions).toHaveBeenCalledWith(window.location.origin);
    expect(api.cvPasskeyCheckVerify).toHaveBeenCalledWith('ch9', expect.objectContaining({
      id: 'BAU', rawId: 'BAU', response: { clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw', userHandle: null } }));
    expect(api.cvOtpRequest).not.toHaveBeenCalled();
  });

  it('a cancelled prompt opens nothing and says so; the code is one tap away', async () => {
    api.cvPasskeys.mockResolvedValue({ passkeys: [{ id: 'p1', label: 'Mac', site: window.location.hostname }] });
    api.cvPasskeyCheckOptions.mockResolvedValue({ challengeId: 'ch9', options: { challenge: 'AQID', allowCredentials: [] } });
    get.mockRejectedValue(Object.assign(new Error('nope'), { name: 'NotAllowedError' }));
    const onVerified = vi.fn();
    render(<VaultOtpModal onClose={() => {}} onVerified={onVerified} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use Passkey' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/cancelled/);
    expect(onVerified).not.toHaveBeenCalled();
    expect(api.cvPasskeyCheckVerify).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send a Code Instead' }));
    expect(await screen.findByRole('button', { name: 'Get Code' })).toBeTruthy();
  });

  it('after a code, the device check is offered once; Not Now goes on and is remembered', async () => {
    api.cvPasskeys.mockResolvedValue({ passkeys: [] });
    api.cvOtpRequest.mockResolvedValue({ challengeId: 'c1', target: 'p•••' });
    api.cvOtpVerify.mockResolvedValue({ ok: true });
    const onVerified = vi.fn();
    const { unmount } = render(<VaultOtpModal onClose={() => {}} onVerified={onVerified} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Get Code' }));
    fireEvent.change(await screen.findByPlaceholderText('000 000'), { target: { value: '123456' } });
    expect(await screen.findByText('Skip the Code Next Time')).toBeTruthy();
    expect(onVerified).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Not Now' }));
    expect(onVerified).toHaveBeenCalledTimes(1);
    unmount();
    const again = vi.fn();
    render(<VaultOtpModal onClose={() => {}} onVerified={again} />);                 // next time: straight through
    fireEvent.click(await screen.findByRole('button', { name: 'Get Code' }));
    fireEvent.change(await screen.findByPlaceholderText('000 000'), { target: { value: '654321' } });
    await waitFor(() => expect(again).toHaveBeenCalled());
    expect(screen.queryByText('Skip the Code Next Time')).toBeNull();
  });

  it('Set It Up adds this device, then the action goes on', async () => {
    api.cvPasskeys.mockResolvedValue({ passkeys: [] });
    api.cvOtpRequest.mockResolvedValue({ challengeId: 'c1', target: 'p•••' });
    api.cvOtpVerify.mockResolvedValue({ ok: true });
    api.cvPasskeyAddOptions.mockResolvedValue({ challengeId: 'a1', options: { challenge: 'AQID', user: { id: 'BAU', name: 'p', displayName: 'P' }, excludeCredentials: [] } });
    create.mockResolvedValue({ id: 'Bgc', type: 'public-key', rawId: buf(6, 7),
      response: { clientDataJSON: buf(1), attestationObject: buf(9), getTransports: () => ['internal'] } });
    api.cvPasskeyAddVerify.mockResolvedValue({ ok: true });
    const onVerified = vi.fn();
    render(<VaultOtpModal onClose={() => {}} onVerified={onVerified} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Get Code' }));
    fireEvent.change(await screen.findByPlaceholderText('000 000'), { target: { value: '123456' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Set It Up' }));
    await waitFor(() => expect(onVerified).toHaveBeenCalled());
    expect([...create.mock.calls[0][0].publicKey.user.id]).toEqual([4, 5]);
    expect(api.cvPasskeyAddVerify).toHaveBeenCalledWith('a1',
      { id: 'Bgc', rawId: 'Bgc', type: 'public-key', response: { clientDataJSON: 'AQ', attestationObject: 'CQ', transports: ['internal'] } },
      expect.any(String));
  });

  it('a browser with no passkeys gets the code exactly as before', async () => {
    delete window.PublicKeyCredential;
    render(<VaultOtpModal onClose={() => {}} onVerified={() => {}} />);
    expect(await screen.findByRole('button', { name: 'Get Code' })).toBeTruthy();
    expect(api.cvPasskeys).not.toHaveBeenCalled();
  });
});
