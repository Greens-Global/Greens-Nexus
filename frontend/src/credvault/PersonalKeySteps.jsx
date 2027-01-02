// The recovery key steps of the Personal Vault lock (Neil, 12/01/2026: "Yes,
// with a recovery key"; personalCrypto.js). PersonalLockGate (vaultShared.jsx)
// shows them: the key once, after setup, conversion or starting over - the
// person ticks "I saved my recovery key" before anything is saved - and the
// forgotten-password door that uses it. Plain lines, no panels; the warning is
// yellow words with an icon.
import { useState } from "react";
import { KeyRound, Copy, Check, Download, AlertTriangle } from "lucide-react";
import { Modal, ModalHeader, Field, UNLOCK_BOX, PERSONAL_MIN } from "./vaultShared";
import { normalizeRecoveryKey } from "./personalCrypto";
import { formatDate } from "../lib/datetime";
import { copyText } from "../lib/copyText";

const plain = { fontSize: 13, color: "var(--text-secondary)", margin: "0 0 12px", lineHeight: 1.5 };
const warn = { ...plain, display: "flex", alignItems: "flex-start", gap: 6, color: "var(--cv-amber)" };
const errLine = { fontSize: 12, color: "var(--cv-rose)", marginTop: 10 };
const buttons = { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 };

export function StartOverNote({ children }) {
  return (
    <p style={warn} data-start-over="">
      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

export function RecoveryKeyStep({ recoveryKey, userEmail, intro = "", confirmLabel = "Continue", busy, error, onClose, onContinue }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  async function copy() {
    if (!await copyText(recoveryKey)) return;   // refused: the key is on screen to write down
    setCopied(true); setTimeout(() => setCopied(false), 1400);
  }
  function download() {
    const text = ["Nexus Personal Vault - Recovery Key", `Account: ${userEmail}`, `Made: ${formatDate(new Date())}`, "", recoveryKey, "",
      "This key opens your Personal Vault if you forget its password. Keep it somewhere safe and private."].join("\r\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: "nexus-personal-vault-recovery-key.txt" });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <Modal center onClose={onClose}>
      <ModalHeader icon={<KeyRound size={19} />} tint="indigo" title="Save Your Recovery Key" subtitle="Shown only this once." />
      {intro && <p style={plain}>{intro}</p>}
      <p style={plain}>If you forget your Personal Vault password, this key is the only way back in. Nexus never keeps it and cannot show it again - save it somewhere safe and private.</p>
      <p className="cv-mono" data-recovery-key="" style={{ fontSize: 18, fontWeight: 600, letterSpacing: "0.06em", margin: "0 0 10px", userSelect: "all", overflowWrap: "anywhere" }}>{recoveryKey}</p>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" className="cv-btn" onClick={copy}>{copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}</button>
        <button type="button" className="cv-btn" onClick={download}><Download size={14} /> Download</button>
      </div>
      <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 16, fontSize: 13 }}>
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I saved my recovery key
      </label>
      {error && <div style={errLine}>{error}</div>}
      <div style={buttons}>
        <button type="button" onClick={onClose} className="cv-btn">Cancel</button>
        <button type="button" onClick={onContinue} disabled={!saved || busy} className="cv-btn-dark cv-btn-indigo">{busy ? "Saving…" : confirmLabel}</button>
      </div>
    </Modal>
  );
}

export function RecoverStep({ busy, error, onBack, onClose, onRecover }) {
  const [key, setKey] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [local, setLocal] = useState("");
  function go() {
    if (normalizeRecoveryKey(key).length !== 30) { setLocal("Enter all 30 characters of your recovery key."); return; }
    if (password.trim().length < PERSONAL_MIN) { setLocal(`Password must be at least ${PERSONAL_MIN} characters.`); return; }
    if (password !== password2) { setLocal("Passwords don't match."); return; }
    setLocal(""); onRecover(key, password);
  }
  return (
    <Modal center onClose={onClose}>
      <ModalHeader icon={<KeyRound size={19} />} tint="indigo" title="Use Your Recovery Key" subtitle="Choose a new password - every login stays as it is." />
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Field label="Recovery Key" required>
          <input value={key} onChange={(e) => { setKey(e.target.value); setLocal(""); }} className="cv-ipt cv-mono" placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" autoFocus autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="New Password" required>
          <input value={password} onChange={(e) => { setPassword(e.target.value); setLocal(""); }} className="cv-ipt" placeholder={`At least ${PERSONAL_MIN} characters`} {...UNLOCK_BOX} />
        </Field>
        <Field label="Confirm Password" required>
          <input value={password2} onChange={(e) => { setPassword2(e.target.value); setLocal(""); }} className="cv-ipt" placeholder="Re-enter password" {...UNLOCK_BOX}
            onKeyDown={(e) => e.key === "Enter" && go()} />
        </Field>
      </div>
      {(local || error) && <div style={errLine}>{local || error}</div>}
      <div style={buttons}>
        <button type="button" onClick={onBack} className="cv-btn">← Back</button>
        <button type="button" onClick={go} disabled={busy} className="cv-btn-dark cv-btn-indigo">{busy ? "Opening…" : "Reset Password & Unlock"}</button>
      </div>
    </Modal>
  );
}
