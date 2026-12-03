// @vitest-environment node
// The Personal Vault encrypted in the browser (Neil, 12/01/2026): the vault
// key opens with the password and with the recovery key, a wrong password
// opens nothing, and a conversion sends ciphertext only. Node's environment:
// jsdom's own crypto has no subtle, and Node's WebCrypto is what browsers run.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const api = vi.hoisted(() => ({ cvPersonalConvertSource: vi.fn(), cvPersonalConvert: vi.fn(), cvPersonalReveal: vi.fn(),
  cvPersonalPasskeyAdd: vi.fn(), cvPersonalPasskeyUnlock: vi.fn() }));
vi.mock('../api', () => ({ api }));

const C = await import('./personalCrypto');

beforeEach(() => { Object.values(api).forEach((f) => f.mockReset()); C.forgetVaultKey(); });

describe('personalCrypto', () => {
  it('opens the vault key with the password and with the recovery key, never with a wrong password', async () => {
    const vault = await C.newVault('correct horse battery');
    const { keys } = vault.payload;
    expect(keys).toMatchObject({ v: 1, iter: 600000 });
    expect(vault.recoveryKey).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){5}[0-9A-HJKMNP-TV-Z]{5}$/);
    const blob = await C.sealEntry(vault.vaultKey, { name: 'Bank', secret: 'b4nk-Secret' });

    const pw = await C.passwordKeys('correct horse battery', keys.pwSalt, keys.iter);
    expect(pw.verifier).toBe(vault.payload.verifier);
    expect(await C.openEntry(await C.unwrapVaultKey(pw.wrapKey, keys.pwWrapped), blob)).toEqual({ name: 'Bank', secret: 'b4nk-Secret' });

    // The recovery key as a person types it back: lower case, spaces, an O for a zero.
    const typed = vault.recoveryKey.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o');
    const rk = await C.recoveryKeys(typed, keys.rkSalt, keys.iter);
    expect(rk.verifier).toBe(vault.payload.recoveryVerifier);
    expect((await C.openEntry(await C.unwrapVaultKey(rk.wrapKey, keys.rkWrapped), blob)).secret).toBe('b4nk-Secret');

    const wrong = await C.passwordKeys('wrong horse battery', keys.pwSalt, keys.iter);
    expect(wrong.verifier).not.toBe(vault.payload.verifier);
    await expect(C.unwrapVaultKey(wrong.wrapKey, keys.pwWrapped)).rejects.toThrow(/did not open/);

    // The verifier is never the wrapping key: it cannot open the wrapped vault key.
    const asKey = await globalThis.crypto.subtle.importKey('raw', Uint8Array.from(atob(pw.verifier), (c) => c.charCodeAt(0)), 'AES-GCM', false, ['decrypt']);
    await expect(C.unwrapVaultKey(asKey, keys.pwWrapped)).rejects.toThrow();

    // Forgot the password: the recovery key re-wraps the SAME vault key under a new one.
    const nw = await C.rewrapForPassword(rk.wrapKey, keys.rkWrapped, 'a brand new password');
    const pw2 = await C.passwordKeys('a brand new password', nw.pwSalt);
    expect(pw2.verifier).toBe(nw.verifier);
    expect((await C.openEntry(await C.unwrapVaultKey(pw2.wrapKey, nw.pwWrapped), blob)).name).toBe('Bank');
  }, 60000);

  it('a conversion uploads ciphertext only, every entry in one request', async () => {
    api.cvPersonalConvertSource.mockResolvedValue([
      { id: 'p1', name: 'Bank of Olive', username: 'olive', type: 'Password', note: 'pin 4321', url: 'https://bank.example', secret: 'b4nk-Secret-9' },
      { id: 'p2', name: 'Home Wi-Fi', username: '', type: 'Password', note: '', url: '', secret: 'w1fi-Secret-7' },
    ]);
    api.cvPersonalConvert.mockResolvedValue({ ok: true, converted: 2 });
    const vault = await C.newVault('correct horse battery');
    await C.convertLegacy(vault.vaultKey, vault);
    expect(api.cvPersonalConvert).toHaveBeenCalledTimes(1);
    const body = api.cvPersonalConvert.mock.calls[0][0];
    const sent = JSON.stringify(body);
    for (const plain of ['b4nk-Secret-9', 'w1fi-Secret-7', 'Bank of Olive', 'Home Wi-Fi', 'pin 4321', 'bank.example', 'correct horse battery', vault.recoveryKey]) {
      expect(sent).not.toContain(plain);
    }
    expect(body.entries.map((e) => e.id)).toEqual(['p1', 'p2']);
    expect(body.keys.pwWrapped).toBe(vault.payload.keys.pwWrapped);
    expect((await C.openEntry(vault.vaultKey, body.entries[0].blob)).secret).toBe('b4nk-Secret-9');
  }, 60000);

  it('holds the key in memory only, and a reveal with none answers like a locked vault', async () => {
    api.cvPersonalReveal.mockResolvedValue({ blob: 'AAAA' });
    await expect(C.revealPersonal('p1')).rejects.toMatchObject({ status: 403, detail: { code: 'personal_vault_locked' } });
    const vault = await C.newVault('correct horse battery');
    C.holdVaultKey(vault.vaultKey, 600);
    api.cvPersonalReveal.mockResolvedValue({ blob: await C.sealEntry(vault.vaultKey, { secret: 's3cret' }) });
    expect(await C.revealPersonal('p1')).toBe('s3cret');
    C.forgetVaultKey();
    expect(C.heldVaultKey()).toBeNull();
  }, 60000);

  // A stand-in authenticator: its PRF is HMAC-SHA256(its own secret, salt),
  // and like Windows Hello it answers PRF only when the passkey is used.
  function authenticator(secret) {
    const prf = async (salt) => {
      const k = await globalThis.crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return globalThis.crypto.subtle.sign('HMAC', k, salt);
    };
    return {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0)',
      credentials: {
        create: vi.fn(async () => ({ id: 'cred-AbC_123xyz', getClientExtensionResults: () => ({ prf: { enabled: true } }) })),
        get: vi.fn(async ({ publicKey }) => {
          const [[id, { first }]] = Object.entries(publicKey.extensions.prf.evalByCredential);
          const out = await prf(first);
          return { id, getClientExtensionResults: () => ({ prf: { results: { first: out } } }) };
        }),
      },
    };
  }

  it('a passkey wraps the same vault key, sends no secret, and only its own authenticator opens it', async () => {
    const vault = await C.newVault('correct horse battery');
    const { keys } = vault.payload;
    const pw = await C.passwordKeys('correct horse battery', keys.pwSalt, keys.iter);
    const raw = await C.unwrapRaw(pw.wrapKey, keys.pwWrapped);
    const rawB64 = btoa(String.fromCharCode(...raw));
    vi.stubGlobal('navigator', authenticator(new Uint8Array(32).fill(7)));
    api.cvPersonalPasskeyAdd.mockResolvedValue({ ok: true });
    await C.addPasskey({ raw, pwVerifier: pw.verifier, userEmail: 'olive@x.com' });
    const body = api.cvPersonalPasskeyAdd.mock.calls[0][0];
    expect(body).toMatchObject({ id: 'cred-AbC_123xyz', pwVerifier: pw.verifier, label: 'Windows' });
    expect(JSON.stringify(body)).not.toContain(rawB64);
    expect(navigator.credentials.get).toHaveBeenCalledTimes(1);   // PRF read on use, as Windows Hello does

    const blob = await C.sealEntry(vault.vaultKey, { secret: 's3cret' });
    api.cvPersonalPasskeyUnlock.mockResolvedValue({ ok: true, pkWrapped: body.wrapped });
    const { key } = await C.unlockWithPasskey([{ id: body.id, salt: body.salt }]);
    expect((await C.openEntry(key, blob)).secret).toBe('s3cret');
    expect(api.cvPersonalPasskeyUnlock.mock.calls[0][0]).toEqual({ id: body.id, verifier: body.verifier });

    // Another authenticator under the same id: a different verifier, and the wrapped key will not open.
    vi.stubGlobal('navigator', authenticator(new Uint8Array(32).fill(9)));
    await expect(C.unlockWithPasskey([{ id: body.id, salt: body.salt }])).rejects.toThrow(/did not open/);
    expect(api.cvPersonalPasskeyUnlock.mock.calls[1][0].verifier).not.toBe(body.verifier);
    vi.unstubAllGlobals();

    expect(C.passkeyError({ name: 'InvalidStateError' }, true)).toMatch(/already unlocks/);
    expect(C.passkeyError({ name: 'NotAllowedError' })).toMatch(/canceled/);
  }, 60000);
});
