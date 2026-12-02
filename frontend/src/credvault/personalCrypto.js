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
  const master = await subtle().deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64(saltB64), iterations }, base, 256);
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
export async function unwrapVaultKey(wrapKey, wrappedB64) {
  try { return await asVaultKey(await open(wrapKey, wrappedB64)); }
  catch { throw new Error("That did not open your Personal Vault."); }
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
