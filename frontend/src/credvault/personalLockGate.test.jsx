import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Setting up the Personal Vault (Neil, 12/01/2026): the recovery key is shown
// once and nothing is saved until the person ticks "I saved my recovery key".
// The crypto itself has its own test (personalCrypto.test.js).
const api = vi.hoisted(() => ({ cvPersonalLockStatus: vi.fn(), cvPersonalLockSetup: vi.fn(), cvOtpTargets: vi.fn(), cvPersonalLockVerify: vi.fn() }));
const crypto = vi.hoisted(() => ({
  newVault: vi.fn(async () => ({ vaultKey: { k: 1 }, recoveryKey: 'ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567', payload: { verifier: 'v', recoveryVerifier: 'r', keys: { v: 1 } } })),
  holdVaultKey: vi.fn(), convertLegacy: vi.fn(),
  unlockWithPasskey: vi.fn(), addPasskey: vi.fn(), passkeySupported: vi.fn(async () => true),
  passwordKeys: vi.fn(async () => ({ wrapKey: 'wk', verifier: 'pv' })), unwrapRaw: vi.fn(async () => new Uint8Array([1, 2, 3])), vaultKeyFrom: vi.fn(async () => ({ k: 2 })),
}));
vi.mock('../api', () => ({ api }));
vi.mock('./personalCrypto', async (importOriginal) => ({ ...(await importOriginal()), ...crypto }));

const { PersonalLockGate } = await import('./vaultShared');

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.cvPersonalLockStatus.mockResolvedValue({ hasPassword: false, encrypted: false });
  api.cvPersonalLockSetup.mockResolvedValue({ ok: true, expiresInSec: 600, encrypted: true, convert: 0 });
});

describe('PersonalLockGate setup', () => {
  it('shows the recovery key once and cannot continue until it is saved', async () => {
    const onUnlocked = vi.fn();
    render(<PersonalLockGate userEmail="olive@x.com" onClose={vi.fn()} onUnlocked={onUnlocked} />);
    const [pw, pw2] = await screen.findAllByPlaceholderText(/characters|Re-enter/);
    fireEvent.change(pw, { target: { value: 'a long enough one' } });
    fireEvent.change(pw2, { target: { value: 'a long enough one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activate Vault' }));
    expect(await screen.findByText('Save Your Recovery Key')).toBeTruthy();
    expect(screen.getByText('ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567')).toBeTruthy();
    expect(screen.getByText(/the only way back in/)).toBeTruthy();
    const go = screen.getByRole('button', { name: 'Continue' });
    expect(go.disabled).toBe(true);
    fireEvent.click(go);
    expect(api.cvPersonalLockSetup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: /I saved my recovery key/ }));
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(api.cvPersonalLockSetup).toHaveBeenCalledWith({ verifier: 'v', recoveryVerifier: 'r', keys: { v: 1 } });
    expect(crypto.holdVaultKey).toHaveBeenCalledWith({ k: 1 }, 600);
  });
});

// Passkey unlock (12/03/2026): offered once after a password unlock, tried as
// the lock opens when the person has one, the password always beside it.
describe('PersonalLockGate passkeys', () => {
  const encrypted = { hasPassword: true, encrypted: true, iter: 600000, pwSalt: 's', rkSalt: 'r' };
  beforeEach(() => {
    localStorage.clear();
    Object.values(crypto).forEach((f) => f.mockClear());
    api.cvPersonalLockVerify.mockResolvedValue({ ok: true, expiresInSec: 600, encrypted: true, pwWrapped: 'w' });
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
  });

  it('offers a passkey once after a password unlock and wipes the key bytes either way', async () => {
    api.cvPersonalLockStatus.mockResolvedValue({ ...encrypted, passkeys: [] });
    const onUnlocked = vi.fn();
    const { unmount } = render(<PersonalLockGate userEmail="olive@x.com" onClose={vi.fn()} onUnlocked={onUnlocked} />);
    fireEvent.change(await screen.findByPlaceholderText('Personal Vault password'), { target: { value: 'a long enough one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock Vault' }));
    expect(await screen.findByText('Unlock With a Passkey Next Time')).toBeTruthy();
    expect(onUnlocked).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Set Up Passkey/ }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledWith(expect.objectContaining({ passkeyAdded: true })));
    const sent = crypto.addPasskey.mock.calls[0][0];
    expect(sent).toMatchObject({ pwVerifier: 'pv', userEmail: 'olive@x.com' });
    expect([...sent.raw]).toEqual([0, 0, 0]);   // wiped once it was wrapped
    expect(crypto.holdVaultKey).toHaveBeenCalledWith({ k: 2 }, 600);
    unmount();

    // The same browser is not asked again.
    onUnlocked.mockClear();
    render(<PersonalLockGate userEmail="olive@x.com" onClose={vi.fn()} onUnlocked={onUnlocked} />);
    fireEvent.change(await screen.findByPlaceholderText('Personal Vault password'), { target: { value: 'a long enough one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock Vault' }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Unlock With a Passkey Next Time')).toBeNull();
  });

  it('tries the passkey as the lock opens and keeps the password when it is canceled', async () => {
    api.cvPersonalLockStatus.mockResolvedValue({ ...encrypted, passkeys: [{ id: 'cred-1', salt: 'c2FsdA==' }] });
    crypto.unlockWithPasskey.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotAllowedError' }))
      .mockResolvedValueOnce({ res: { ok: true, expiresInSec: 600, encrypted: true }, key: { k: 3 } });
    const onUnlocked = vi.fn();
    render(<PersonalLockGate userEmail="olive@x.com" onClose={vi.fn()} onUnlocked={onUnlocked} />);
    await waitFor(() => expect(crypto.unlockWithPasskey).toHaveBeenCalledWith([{ id: 'cred-1', salt: 'c2FsdA==' }]));
    expect(screen.getByPlaceholderText('Personal Vault password')).toBeTruthy();
    expect(screen.queryByText(/canceled/)).toBeNull();   // the automatic try fails quietly
    fireEvent.click(screen.getByRole('button', { name: /Unlock With Passkey/ }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(crypto.holdVaultKey).toHaveBeenCalledWith({ k: 3 }, 600);
  });
});
