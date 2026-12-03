// Passkey unlock for the Personal Vault (Pranshu, 12/03/2026; personalCrypto.js
// has the crypto). PasskeyOfferStep is shown by PersonalLockGate right after a
// password unlock on a device that can make one; PasskeysDialog (Personal >
// Passkeys) lists them, adds this device (the password once more - it is what
// unwraps the vault key to wrap it again) and removes one with a hold. The
// password and the recovery key always keep working.
import { useEffect, useState } from "react";
import { FingerprintPattern } from "lucide-react";
import { api } from "../api";
import HoldButton from "../ui/HoldButton";
import { formatDate } from "../lib/datetime";
import { Modal, ModalHeader, Field, UNLOCK_BOX } from "./vaultShared";
import { addPasskey, passkeyError, passkeySupported, passwordKeys, unwrapRaw } from "./personalCrypto";

const plain = { fontSize: 13, color: "var(--text-secondary)", margin: "0 0 12px", lineHeight: 1.5 };
const errLine = { fontSize: 12, color: "var(--cv-rose)", marginTop: 10 };
const buttons = { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 };

// Per browser, per person: "added" or "declined" - only so the offer is not asked twice. Never a key.
const offerKey = (email) => `nexus.vaultPasskey:${(email || "").toLowerCase()}`;
export const passkeyOffered = (email) => { try { return !!localStorage.getItem(offerKey(email)); } catch { return true; } };
export const markPasskeyOffer = (email, v) => { try { localStorage.setItem(offerKey(email), v); } catch { /* private mode - it asks again */ } };

export function PasskeyOfferStep({ busy, error, onAdd, onSkip, onClose }) {
  return (
    <Modal center onClose={onClose} label="Unlock With a Passkey">
      <ModalHeader icon={<FingerprintPattern size={19} />} tint="indigo" title="Unlock With a Passkey Next Time" subtitle="Your fingerprint, face or PIN instead of typing your password." />
      <p style={plain}>The passkey stays on this device and opens your Personal Vault the same way your password does. Your password and recovery key still work.</p>
      {error && <div style={errLine}>{error}</div>}
      <div style={buttons}>
        <button type="button" onClick={onSkip} disabled={busy} className="cv-btn">Not Now</button>
        <button type="button" onClick={onAdd} disabled={busy} className="cv-btn-dark cv-btn-indigo"><FingerprintPattern size={15} /> {busy ? "Waiting…" : "Set Up Passkey"}</button>
      </div>
    </Modal>
  );
}

export function PasskeysDialog({ userEmail, onClose, flash }) {
  const [status, setStatus] = useState(null);
  const [can, setCan] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = () => api.cvPersonalLockStatus().then(setStatus).catch((e) => setError(e?.message || "Could not load your passkeys."));
  useEffect(() => { load(); passkeySupported().then(setCan); }, []);

  async function addThis() {
    if (!password || !status?.encrypted) return;
    setBusy(true); setError("");
    let raw = null;
    try {
      const pk = await passwordKeys(password, status.pwSalt, status.iter);
      const res = await api.cvPersonalLockVerify({ verifier: pk.verifier });
      raw = await unwrapRaw(pk.wrapKey, res.pwWrapped);
      await addPasskey({ raw, pwVerifier: pk.verifier, userEmail, existing: status.passkeys || [] });
      markPasskeyOffer(userEmail, "added");
      setPassword("");
      flash?.("Passkey added - unlock with it next time.");
      await load();
    } catch (e) { setError(passkeyError(e, true)); }
    finally { raw?.fill(0); setBusy(false); }
  }

  async function remove(p) {
    try { await api.cvPersonalPasskeyRemove(p.id); } catch (e) { throw new Error(e?.message || "Could not remove the passkey.", { cause: e }); }
    await load();
  }

  const list = status?.passkeys || [];
  return (
    <Modal center onClose={onClose} label="Passkeys">
      <ModalHeader icon={<FingerprintPattern size={19} />} tint="indigo" title="Passkeys" subtitle="Unlock your Personal Vault with your fingerprint, face or PIN." />
      {status && list.length === 0 && <p style={plain}>No passkeys yet.</p>}
      {list.map((p) => (
        <div key={p.id} data-passkey={p.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
          <FingerprintPattern size={16} aria-hidden="true" />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 13, fontWeight: 600 }}>{p.label || "Passkey"}</span>
            <span style={{ display: "block", fontSize: 12, color: "var(--text-secondary)" }}>
              Added {formatDate(p.createdAt)}{p.lastUsed ? ` - last used ${formatDate(p.lastUsed)}` : " - not used yet"}
            </span>
          </span>
          <HoldButton label="Remove" doneLabel="Removed" size="sm" ariaLabel={`Remove the ${p.label || "passkey"} passkey`} onConfirm={() => remove(p)} />
        </div>
      ))}
      {can ? (
        <div style={{ marginTop: 18 }}>
          <Field label="Add This Device - Personal Vault Password" required>
            <input value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }} className="cv-ipt" placeholder="Personal Vault password" {...UNLOCK_BOX}
              onKeyDown={(e) => e.key === "Enter" && addThis()} />
          </Field>
        </div>
      ) : status && <p style={{ ...plain, marginTop: 16 }}>This browser cannot make a passkey for the Personal Vault - try Chrome, Edge or Safari on a device with a fingerprint, face or PIN sign-in.</p>}
      {error && <div style={errLine}>{error}</div>}
      <div style={buttons}>
        <button type="button" onClick={onClose} className="cv-btn">Close</button>
        {can && <button type="button" onClick={addThis} disabled={!password || busy} className="cv-btn-dark cv-btn-indigo">{busy ? "Waiting…" : "Add Passkey"}</button>}
      </div>
    </Modal>
  );
}
