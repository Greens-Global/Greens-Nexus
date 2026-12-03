// The Personal Vault is encrypted in the browser (Neil, 12/01/2026: "Yes,
// with a recovery key"). WebCrypto only. A random 256-bit AES-GCM vault key
// per person is wrapped twice - by a key derived from the Personal Vault
// password and by one derived from a one-time recovery key. Each derivation is
// ONE PBKDF2-SHA256 (600,000 rounds, its own 16-byte salt) split by HKDF into
// the wrapping key, which never leaves this page, and a VERIFIER, which is all
// the server checks (it stores a hash of it). Every entry is one AES-GCM blob
// of the whole entry. The vault key lives in this module's memory only - never
// localStorage, sessionStorage or IndexedDB - and is forgotten on lock.
import { api } from "../api";

export const ITERATIONS = 600000;
const te = new TextEncoder();
const td = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;
const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const b64 = (buf) => { let s = ""; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// Crockford's alphabet - no I, L, O or U to misread. 30 characters = 150 bits,
// shown as six groups of five.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newRecoveryKey() {
  const chars = Array.from(rand(30), (b) => ALPHABET[b & 31]).join("");
  return chars.match(/.{5}/g).join("-");
}
// Typed back in: case, spaces and dashes do not matter, O reads as 0, I and L as 1.
export const normalizeRecoveryKey = (s) => (s || "").toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

async function derive(secret, saltB64, iterations) {
  const base = await subtle().importKey("raw", te.encode(secret), "PBKDF2", false, ["deriveBits"]);
  return split(await subtle().deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64(saltB64), iterations }, base, 256));
}
// 32 secret bytes -> the wrapping key (stays here) and the verifier (the server checks its hash).
async function split(master) {
  const hk = await subtle().importKey("raw", master, "HKDF", false, ["deriveBits", "deriveKey"]);
  const info = (s) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode(s) });
  const wrapKey = await subtle().deriveKey(info("nexus-personal-vault/wrap"), hk, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const verifier = b64(await subtle().deriveBits(info("nexus-personal-vault/verify"), hk, 256));
  return { wrapKey, verifier };
}
export const passwordKeys = (password, saltB64, iterations = ITERATIONS) => derive(password, saltB64, iterations);
export const recoveryKeys = (recoveryKey, saltB64, iterations = ITERATIONS) => derive(normalizeRecoveryKey(recoveryKey), saltB64, iterations);

async function seal(key, bytes) {
  const iv = rand(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, key, bytes));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64(out);
}
async function open(key, blobB64) {
  const all = unb64(blobB64);
  return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, key, all.slice(12)));
}
const asVaultKey = (raw) => subtle().importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

// A wrapped key that will not open = the wrong password or recovery key (AES-GCM checks).
// unwrapRaw keeps the bytes for adding a passkey right after a password unlock; the caller wipes them.
export async function unwrapRaw(wrapKey, wrappedB64) {
  try { return await open(wrapKey, wrappedB64); }
  catch { throw new Error("That did not open your Personal Vault."); }
}
export const unwrapVaultKey = async (wrapKey, wrappedB64) => asVaultKey(await unwrapRaw(wrapKey, wrappedB64));
export const vaultKeyFrom = (raw) => asVaultKey(raw);

// ── Passkey unlock (12/03/2026) ────────────────────────────────────────────
// WebAuthn's PRF extension gives this page 32 bytes only that passkey makes
// (for a salt we pick); split() turns them into a wrapping key and a verifier,
// like the password. The same vault key is wrapped once more under it - the
// password and the recovery key stay. rpId is left to the browser: the site's
// own address, so a passkey made on dev never opens prod.
const NO_PRF = "This device cannot unlock the Personal Vault with a passkey - use your password.";
const unb64url = (s) => unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
const asCred = (id) => ({ type: "public-key", id: unb64url(id) });

// A computer or phone that can make a passkey here and says it can do PRF.
export async function passkeySupported() {
  try {
    const PKC = globalThis.PublicKeyCredential;
    if (!PKC || !(await PKC.isUserVerifyingPlatformAuthenticatorAvailable())) return false;
    const caps = await PKC.getClientCapabilities?.();
    return caps ? caps["extension:prf"] !== false : true;
  } catch { return false; }
}

// The words for a WebAuthn refusal; anything else keeps its own message.
export function passkeyError(e, adding = false) {
  if (e?.name === "InvalidStateError") return "This device already unlocks your Personal Vault.";
  if (e?.name === "NotAllowedError" || e?.name === "AbortError") return adding ? "The passkey was not set up." : "The passkey was canceled - use your password.";
  return e?.message || NO_PRF;
}

async function prfFrom(passkeys) {
  const cred = await navigator.credentials.get({ publicKey: {
    challenge: rand(32), userVerification: "required", timeout: 60000,
    allowCredentials: passkeys.map((p) => asCred(p.id)),
    extensions: { prf: { evalByCredential: Object.fromEntries(passkeys.map((p) => [p.id, { first: unb64(p.salt) }])) } },
  } });
  const first = cred?.getClientExtensionResults?.()?.prf?.results?.first;
  if (!first) throw new Error(NO_PRF);
  return { id: cred.id, prf: new Uint8Array(first) };
}

// status.passkeys ({ id, salt }) -> the server's unlock answer and the vault key.
export async function unlockWithPasskey(passkeys) {
  const { id, prf } = await prfFrom(passkeys);
  const k = await split(prf);
  const res = await api.cvPersonalPasskeyUnlock({ id, verifier: k.verifier });
  return { res, key: await unwrapVaultKey(k.wrapKey, res.pkWrapped) };
}

function deviceLabel() {
  const ua = navigator.userAgent || "";
  const hit = [[/iPhone/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/Mac/, "Mac"], [/Windows/, "Windows"], [/CrOS/, "Chromebook"]].find(([re]) => re.test(ua));
  return hit ? hit[1] : "This Device";
}

// raw = the vault key's bytes from a password unlock; pwVerifier = that
// password's verifier, which the server asks for before it keeps a passkey.
export async function addPasskey({ raw, pwVerifier, userEmail, existing = [] }) {
  const salt = rand(32);
  const cred = await navigator.credentials.create({ publicKey: {
    rp: { name: "Nexus Personal Vault" },
    user: { id: new Uint8Array(await subtle().digest("SHA-256", te.encode(`nexus-personal-vault:${userEmail}`))), name: userEmail, displayName: "Nexus Personal Vault" },
    challenge: rand(32), timeout: 60000,
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    excludeCredentials: existing.map((p) => asCred(p.id)),
    extensions: { prf: { eval: { first: salt } } },
  } });
  const ext = cred?.getClientExtensionResults?.()?.prf;
  if (!ext?.enabled && !ext?.results?.first) throw new Error(NO_PRF);
  // Some devices (Windows Hello among them) answer PRF only when the passkey is used, not made.
  const prf = ext.results?.first ? new Uint8Array(ext.results.first) : (await prfFrom([{ id: cred.id, salt: b64(salt) }])).prf;
  const k = await split(prf);
  return api.cvPersonalPasskeyAdd({ id: cred.id, salt: b64(salt), wrapped: await seal(k.wrapKey, raw), verifier: k.verifier, pwVerifier, label: deviceLabel() });
}
// A brand-new vault: setup, conversion and starting over all send `payload`.
export async function newVault(password) {
  const raw = rand(32);
  const recoveryKey = newRecoveryKey();
  const pwSalt = b64(rand(16)), rkSalt = b64(rand(16));
  const [pw, rk] = await Promise.all([passwordKeys(password, pwSalt), recoveryKeys(recoveryKey, rkSalt)]);
  const keys = { v: 1, iter: ITERATIONS, pwSalt, pwWrapped: await seal(pw.wrapKey, raw), rkSalt, rkWrapped: await seal(rk.wrapKey, raw) };
  return { vaultKey: await asVaultKey(raw), recoveryKey, payload: { verifier: pw.verifier, recoveryVerifier: rk.verifier, keys } };
}

// Forgot the password, has the recovery key: the same vault key, wrapped under a new password.
export async function rewrapForPassword(rkWrapKey, rkWrappedB64, newPassword) {
  let raw;
  try { raw = await open(rkWrapKey, rkWrappedB64); } catch { throw new Error("That recovery key did not open your Personal Vault."); }
  const pwSalt = b64(rand(16));
  const pw = await passwordKeys(newPassword, pwSalt);
  return { vaultKey: await asVaultKey(raw), verifier: pw.verifier, pwSalt, pwWrapped: await seal(pw.wrapKey, raw) };
}

// One entry = one blob of the whole entry (name, type, username, secret, link, note).
export const sealEntry = (vaultKey, entry) => seal(vaultKey, te.encode(JSON.stringify(entry)));
export const openEntry = async (vaultKey, blobB64) => JSON.parse(td.decode(await open(vaultKey, blobB64)));

// ── The key in memory, for the server's unlock window only ─────────────────
let held = null;
let timer = null;
export function holdVaultKey(key, expiresInSec = 600) {
  clearTimeout(timer);
  held = key;
  timer = key ? setTimeout(() => { held = null; }, expiresInSec * 1000) : null;
}
export const forgetVaultKey = () => holdVaultKey(null);
export const heldVaultKey = () => held;

const locked = () => Object.assign(new Error("Unlock your Personal Vault to continue."), { status: 403, detail: { code: "personal_vault_locked" } });

// A row from GET /credvault/personal, readable: an encrypted one is opened
// here (its secret left out - reveal opens it again when asked).
export async function readRow(row) {
  if (!row.blob) return row;
  if (!held) throw locked();
  const entry = await openEntry(held, row.blob);
  delete entry.secret;
  return { ...entry, username: entry.username || "-", id: row.id, blob: row.blob, createdAt: row.createdAt };
}

// The password of one entry, through the logged reveal: a legacy entry answers
// its secret, an encrypted one its blob, opened here. A page with no key in
// memory (unlocked elsewhere) answers like a locked vault, so the caller asks.
export async function revealPersonal(id) {
  const res = await api.cvPersonalReveal(id);
  if (!res.blob) return res.secret;
  if (!held) throw locked();
  return (await openEntry(held, res.blob)).secret || "";
}

// Every entry still under the server key, sealed in ONE request - all or
// nothing on the server; the old rows stay until the new ones are saved.
// `vault` is newVault()'s result for a vault not yet encrypted, else null.
export async function convertLegacy(vaultKey, vault = null) {
  const source = await api.cvPersonalConvertSource();
  const entries = await Promise.all((source || []).map(async ({ id, ...entry }) => ({ id, blob: await sealEntry(vaultKey, entry) })));
  return api.cvPersonalConvert({ ...(vault?.payload || {}), entries });
}
