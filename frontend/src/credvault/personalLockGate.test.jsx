import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Setting up the Personal Vault (Neil, 12/01/2026): the recovery key is shown
// once and nothing is saved until the person ticks "I saved my recovery key".
// The crypto itself has its own test (personalCrypto.test.js).
const api = vi.hoisted(() => ({ cvPersonalLockStatus: vi.fn(), cvPersonalLockSetup: vi.fn(), cvOtpTargets: vi.fn() }));
const crypto = vi.hoisted(() => ({
  newVault: vi.fn(async () => ({ vaultKey: { k: 1 }, recoveryKey: 'ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567', payload: { verifier: 'v', recoveryVerifier: 'r', keys: { v: 1 } } })),
  holdVaultKey: vi.fn(), convertLegacy: vi.fn(),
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
