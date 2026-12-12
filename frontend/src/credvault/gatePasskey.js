// Passwords - a passkey in place of the texted code (Neil, 12/11/2026, change 3
// of https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s). The browser side of
// backend/vault_passkey.py: turn the server's options into what
// navigator.credentials wants, and the answer back into JSON the server
// checks. Nothing secret passes through here - a challenge, public key ids and
// a signature. The server does every check; this file only carries.
// Not the Personal Vault's passkeys (personalCrypto.js): those unwrap a key in
// the browser and are a different list.
import { api } from "../api";

const OFFER_KEY = "nexus:passwords-passkey-offered";

export function b64uToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64u(buf) {
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Can this browser do passkeys at all? */
export function passkeysSupported() {
  return typeof window !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials?.create;
}

/** Does this device have its own fingerprint / face / PIN check? (offer only then) */
export async function deviceCanVerify() {
  try { return passkeysSupported() && await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); }
  catch { return false; }
}

/** Passkeys of mine made on this site (a dev passkey does not work on production). */
export function forThisSite(list) {
  const host = typeof window !== "undefined" ? window.location.hostname : "";
  return (list || []).filter((p) => p.site === host);
}

const ids = (list) => (list || []).map((c) => ({ ...c, id: b64uToBytes(c.id) }));

function creationArgs(o) {
  return { ...o, challenge: b64uToBytes(o.challenge), user: { ...o.user, id: b64uToBytes(o.user.id) }, excludeCredentials: ids(o.excludeCredentials) };
}

function requestArgs(o) {
  return { ...o, challenge: b64uToBytes(o.challenge), allowCredentials: ids(o.allowCredentials) };
}

function created(c) {
  return {
    id: c.id, rawId: bytesToB64u(c.rawId), type: c.type,
    response: {
      clientDataJSON: bytesToB64u(c.response.clientDataJSON),
      attestationObject: bytesToB64u(c.response.attestationObject),
      transports: typeof c.response.getTransports === "function" ? c.response.getTransports() : [],
    },
  };
}

function asserted(c) {
  return {
    id: c.id, rawId: bytesToB64u(c.rawId), type: c.type,
    response: {
      clientDataJSON: bytesToB64u(c.response.clientDataJSON),
      authenticatorData: bytesToB64u(c.response.authenticatorData),
      signature: bytesToB64u(c.response.signature),
      userHandle: c.response.userHandle ? bytesToB64u(c.response.userHandle) : null,
    },
  };
}

// The person closed the browser's own prompt, or it timed out: not an error to show.
export const cancelled = (e) => e?.name === "NotAllowedError" || e?.name === "AbortError";

/** Fingerprint / face / PIN in place of the code. Resolves once the server opened the window. */
export async function checkWithPasskey() {
  const { challengeId, options } = await api.cvPasskeyCheckOptions(window.location.origin);
  const cred = await navigator.credentials.get({ publicKey: requestArgs(options) });
  return api.cvPasskeyCheckVerify(challengeId, asserted(cred));
}

/** Add this device's passkey (after a code was checked). */
export async function addGatePasskey(label) {
  const { challengeId, options } = await api.cvPasskeyAddOptions(window.location.origin);
  const cred = await navigator.credentials.create({ publicKey: creationArgs(options) });
  return api.cvPasskeyAddVerify(challengeId, created(cred), label);
}

/** A short name for this device, for the list ("Mac", "iPhone", "Windows"). */
export function deviceLabel() {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android Phone";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows Computer";
  return "This Device";
}

// Offered once per browser after a code; Not Now is remembered here.
export function offeredHere() { try { return localStorage.getItem(OFFER_KEY) === "1"; } catch { return true; } }
export function markOffered() { try { localStorage.setItem(OFFER_KEY, "1"); } catch { /* storage off */ } }
