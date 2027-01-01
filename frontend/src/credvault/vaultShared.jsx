/* Credential Vault - shared building blocks the rebuilt screen still uses
   (Oct 14 2026): config, the compact Modal/Field pair the two
   identity dialogs are built on, VaultOtpModal (the SMS/Email code gate on
   every company reveal/share/approve), PasswordField (show/generate), and
   PersonalLockGate (the Personal Vault password: set up, unlock, OTP-verified
   reset) - which Personal Links (views/ExternalLinks.jsx) also opens. */
import { useState, useEffect, useRef } from "react";
import { LoadingState } from '../components/AsyncState';
import { useDialogFocus, trapTab } from '../lib/useDialogFocus';
import { useEscapeLayer } from '../tasks/components';
import { useIsMobile } from '../lib/useIsMobile';
import { usePanelBack } from '../lib/usePanelBack';
import {
  ShieldCheck, Eye, EyeOff, X, Lock, AlertTriangle,
  CheckCircle2, Shuffle, MessageCircle, Mail, KeyRound, FingerprintPattern,
} from "lucide-react";
import { api } from "../api";
import { generate, START } from "./generator";
import { GeneratorOptions, StrengthLine } from "./GeneratorOptions";
import { dialog } from "../ui/dialog";
import { newVault, passwordKeys, recoveryKeys, unwrapRaw, vaultKeyFrom, rewrapForPassword, holdVaultKey, convertLegacy,
  unlockWithPasskey, addPasskey, passkeySupported, passkeyError } from "./personalCrypto";
import { RecoveryKeyStep, RecoverStep, StartOverNote } from "./PersonalKeySteps";
import { PasskeyOfferStep, passkeyOffered, markPasskeyOffer } from "./PersonalPasskeys";
import { passkeysSupported, deviceCanVerify, forThisSite, checkWithPasskey, addGatePasskey, deviceLabel, cancelled,
  offeredHere, markOffered } from "./gatePasskey";

// The Microsoft four-square mark - the Personal Vault is bound to the signed-in
// Entra account, and the lock gate says so with it.
export const MsLogo = ({ size = 12 }) => (
  <svg width={size} height={size} viewBox="0 0 23 23" aria-hidden="true">
    <rect x="1" y="1" width="10" height="10" fill="#f25022" /><rect x="12" y="1" width="10" height="10" fill="#7fba00" />
    <rect x="1" y="12" width="10" height="10" fill="#00a4ef" /><rect x="12" y="12" width="10" height="10" fill="#ffb900" />
  </svg>
);

// The departments a login can sit in when the company has none of its own.
export const DEFAULT_DEPTS = ["Accounting", "HR", "Operations", "Administration", "Real Estate Development", "Construction", "IT"];
export const TIERS = ["Standard", "High", "Critical"];
// A tier is how closely a login is guarded, not something wrong with it
// (11/13/2026: a red Critical read as an error): it is a plain word on the
// row and in the sheet, never red and never a tag.
// TYPES are the STORED values (models.VaultCredential.type, the import
// template) - never change them; a screen shows typeLabel(), in Title Case.
export const TYPES = ["Password", "API key", "Access key", "Certificate"];
const TYPE_LABEL = { "API key": "API Key", "Access key": "Access Key" };
export const typeLabel = (t) => TYPE_LABEL[t] || t || "";


const ACTION_COLORS = {
  Revealed: "amber", Copied: "sky", Shared: "emerald", Edited: "violet",
  Created: "indigo", Imported: "indigo", Recovered: "emerald", Rotated: "emerald",
  Removed: "rose", Requested: null, Denied: "rose", Revoked: "rose", Transferred: "violet", Offboarded: "amber",
};
/** The action as a colored word (Neil, 11/17/2026: no tag box around a state). */
export const actionTone = (a) => {
  const c = ACTION_COLORS[a];
  return { color: c ? `var(--cv-${c})` : "var(--text-secondary)", fontWeight: 600 };
};

export function agoLabel(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

// The two identity dialogs (the code step, the Personal Vault password) and
// nothing else. `center` (Neil, 11/01/2026): a desktop popup is a sheet from
// the right (style.css "Sheets"); a question - the code prompt, the Personal
// Vault password - passes `center` and keeps the centered card (.nx-center).
// Focus moves in, Tab stays inside and comes back to the opener on close
// (useDialogFocus, as the sheets do); Escape closes only the popup on top.
export function Modal({ children, onClose, center = false, label = "" }) {
  const panel = useRef(null);
  useDialogFocus(panel);
  useEscapeLayer(() => onClose());
  usePanelBack(useIsMobile("(max-width: 767px)"), panel, onClose);   // Back answers this question, not the screen behind it
  return (
    <div className="cv-modal-overlay" data-nx-backdrop="">
      <div className="cv-modal-backdrop" data-nx-scrim="" onClick={onClose} />
      {/* 72% of the screen (CLAUDE.md popup rule) via .nx-popup. */}
      <div className={`cv-modal cv-root nx-popup${center ? " nx-center" : ""}`} role="dialog" aria-modal="true" aria-label={label || undefined}
        ref={panel} tabIndex={-1} onKeyDown={trapTab}>
        <button type="button" onClick={onClose} className="cv-modal-close" aria-label="Close"><X size={19} /></button>
        {children}
      </div>
    </div>
  );
}

// `error` (11/13/2026): the field says what to fix, in red, right under it.
export const Field = ({ label, required, children, error = "", as: Tag = "label" }) => (
  <Tag style={{ display: "block" }} data-field-error={error ? "" : undefined}>
    <span className="cv-label" style={{ marginBottom: 0, color: error ? "var(--cv-bad)" : undefined }}>{label}{required && <span style={{ color: "var(--cv-rose)", marginLeft: 2 }}>*</span>}</span>
    <div style={{ marginTop: 5 }}>{children}</div>
    {error && <span className="cv-field-error" role="alert">{error}</span>}
  </Tag>
);

// Title and subtitle, hierarchy by size and weight; the icon is a plain glyph
// beside the title, never a tinted tile (CLAUDE.md "No Claude rectangle").
export function ModalHeader({ icon, title, subtitle }) {
  return (
    <div style={{ marginBottom: 16, paddingRight: 28 }}>
      <h3 style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 15, margin: 0 }}>
        {icon && <span aria-hidden="true" style={{ display: "inline-flex", color: "var(--text-secondary)", flexShrink: 0 }}>{icon}</span>}
        {title}
      </h3>
      {subtitle && <p style={{ fontSize: 13, color: "var(--text-secondary)", margin: "2px 0 0" }}>{subtitle}</p>}
    </div>
  );
}

const rowBetween = { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 };
const rowSplit = { display: "flex", justifyContent: "space-between", gap: 8, marginTop: 16 };
const codeInput = { textAlign: "center", fontSize: 18, letterSpacing: "0.4em" };
const plainLine = { fontSize: 12, color: "var(--text-secondary)", margin: "0 0 12px" };
// Code sent / dev code / the code box: plain lines, no tinted or bordered
// panel around any of them. The dev-mode line is a warning: yellow words and
// an icon (Live accent rules: warnings stay yellow + icon).
function CodeSent({ target, devCode }) {
  return (<>
    <p style={{ ...plainLine, display: "flex", alignItems: "center", gap: 6 }} data-code-sent="">
      <CheckCircle2 size={14} style={{ color: "var(--cv-emerald)", flexShrink: 0 }} aria-hidden="true" /> Code sent to {target}
    </p>
    {devCode && (
      <p style={{ ...plainLine, display: "flex", alignItems: "flex-start", gap: 6, color: "var(--cv-amber)" }}>
        <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
        <span>Dev mode - this channel isn't fully configured yet, so nothing was actually sent. Your code: <strong className="cv-mono">{devCode}</strong></span>
      </p>
    )}
  </>);
}

// "Authenticate via SMS" action itself, not implied by clicking it.
function SmsConsent({ checked, onChange }) {
  return (
    <label style={{ display: "flex", alignItems: "flex-start", gap: 7, padding: "8px 0", borderTop: "1px solid var(--line)", borderBottom: "1px solid var(--line)", cursor: "pointer" }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)}
        style={{ marginTop: 2, flexShrink: 0, cursor: "pointer" }} />
      <span style={{ fontSize: 11, lineHeight: 1.45, color: "var(--text-secondary)" }}>
        I agree to receive SMS text messages from <strong>Greens Global</strong> at the mobile number on file, including account alerts, two-factor authentication codes, and appointment reminders. <strong>Message frequency may vary.</strong> Msg &amp; data rates may apply. Reply <strong>STOP</strong> to opt out or <strong>HELP</strong> for help at any time. Consent is not a condition of employment or any purchase. View our <a href="/privacy" target="_blank" rel="noopener noreferrer" style={{ color: "var(--text-secondary)", textDecoration: "underline" }}><strong>Privacy Policy</strong></a>.
      </span>
    </label>
  );
}

// Where the code goes (11/13/2026: picking Email or SMS sent the code at once,
// and while it was on its way nothing on screen moved - "it doesn't show
// anything after that"). Pick a channel, agree to texts for SMS, then Get Code;
// the button says Sending… until the code is out, and a failure says why.
export function ChannelPicker({ targets, busy, error, onGetCode, emailFallback = "" }) {
  const smsOk = !targets || targets.sms?.available;
  // Email is the only way in when there is no phone on file: it comes picked
  // (11/15/2026 phone pass - a choice of one was a dead tap). With both, the
  // person still chooses.
  const [pick, setPick] = useState(() => (smsOk ? "" : "email"));
  const [consent, setConsent] = useState(false);
  const ready = pick === "email" || (pick === "sms" && smsOk && consent);
  const Card = ({ ch, icon, title, sub, disabled }) => (
    <label className={`cv-channel${pick === ch ? " is-on" : ""}${disabled ? " is-off" : ""}`} data-channel={ch}>
      <input type="radio" name="cv-code-channel" value={ch} checked={pick === ch} disabled={disabled || busy} onChange={() => setPick(ch)} />
      {icon}
      <span style={{ textAlign: "left" }}>
        <span style={{ display: "block", fontWeight: 600, fontSize: 13 }}>{title}</span>
        <span style={{ display: "block", fontSize: 12, color: "var(--text-secondary)" }}>{sub}</span>
      </span>
    </label>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }} data-channel-picker="">
      <Card ch="email" icon={<Mail size={19} style={{ color: "var(--cv-sky)", flexShrink: 0 }} />} title="Authenticate via Email"
        sub={`Send a code to ${targets?.email?.masked || emailFallback || "your work email"}`} />
      <Card ch="sms" disabled={!smsOk} icon={<MessageCircle size={19} style={{ color: "var(--cv-emerald)", flexShrink: 0 }} />} title="Authenticate via SMS"
        sub={smsOk ? `Send a code to ${targets?.sms?.masked || "your phone"}` : "No phone number on file - ask HR to add one"} />
      {pick === "sms" && smsOk && <SmsConsent checked={consent} onChange={setConsent} />}
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)" }} role="alert">{error}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button type="button" className="cv-btn-dark" onClick={() => onGetCode(pick)} disabled={!ready || busy}>
          {busy ? "Sending…" : "Get Code"}
        </button>
      </div>
      {pick === "sms" && smsOk && !consent && <span className="cv-hint" style={{ textAlign: "right" }}>Tick the box above to get the code by text.</span>}
    </div>
  );
}

// reveal/share and access-request approval (require_vault_otp on the backend).
export function VaultOtpModal({ onClose, onVerified, title = "Verify Your Identity", subtitle = "This is a sensitive action - confirm it is really you." }) {
  const [targets, setTargets] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [channel, setChannel] = useState(null);
  const [challenge, setChallenge] = useState(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const tried = useRef("");                  // the last code checked (see below)
  // A passkey in place of the code (Neil, 12/11/2026, gatePasskey.js): asked first
  // when this browser has one for this site; the code stays one tap away, and
  // after a code the device's own check is offered once per browser.
  const [pk, setPk] = useState(() => (passkeysSupported() ? null : { have: false, canOffer: false }));
  const [useCode, setUseCode] = useState(false);
  const [offer, setOffer] = useState(false);

  useEffect(() => {
    api.cvOtpTargets().then(setTargets).catch((e) => setLoadErr(e.message || "Could not load verification options."));
    if (!passkeysSupported()) return;
    Promise.all([api.cvPasskeys().then((r) => forThisSite(r?.passkeys).length > 0).catch(() => false), deviceCanVerify()])
      .then(([have, canOffer]) => setPk({ have, canOffer }));
  }, []);

  async function usePasskey() {
    setBusy(true); setError("");
    try { await checkWithPasskey(); setBusy(false); onVerified(); return; }
    catch (e) { setError(cancelled(e) ? "The check was cancelled - try again, or send a code instead." : (e?.message || "That did not work - send a code instead.")); }
    setBusy(false);
  }

  async function setUpPasskey() {
    setBusy(true); setError("");
    try { await addGatePasskey(deviceLabel()); markOffered(); setBusy(false); onVerified(); return; }
    catch (e) { setError(cancelled(e) ? "Cancelled - you can set it up next time." : (e?.message || "Could not set it up.")); }
    setBusy(false);
  }
  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setInterval(() => setResendIn((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [resendIn]);

  async function sendCode(ch) {
    setBusy(true); setError("");
    try {
      const res = await api.cvOtpRequest(ch);
      setChannel(ch); setChallenge(res); setCode(""); setResendIn(30); tried.current = "";
    } catch (e) { setError(e.message || "Could not send the code."); }
    setBusy(false);
  }

  // Six digits are the whole code: it is checked as soon as they are in -
  // typed, pasted or filled from the text message (11/15/2026 phone pass).
  // A code that was refused is not sent again until it changes.
  useEffect(() => {
    if (code.length === 6 && challenge && !busy && tried.current !== code) verify();
  }, [code, challenge]); // eslint-disable-line react-hooks/exhaustive-deps

  async function verify() {
    if (code.length !== 6 || !challenge) return;
    tried.current = code;
    setBusy(true); setError("");
    try {
      await api.cvOtpVerify(challenge.challengeId, code);
      if (pk?.canOffer && !pk.have && !offeredHere()) { setBusy(false); setOffer(true); return; }
      onVerified();
    } catch (e) { setError(e.message || "Incorrect code."); }
    setBusy(false);
  }

  if (loadErr) return (
    <Modal center onClose={onClose} label={title}>
      <ModalHeader icon={<ShieldCheck size={17} />} title={title} subtitle={subtitle} />
      <div style={{ fontSize: 13, color: "var(--cv-rose)" }}>{loadErr}</div>
      <div style={rowBetween}><button type="button" onClick={onClose} className="cv-btn">Close</button></div>
    </Modal>
  );

  if (offer) return (
    <Modal center onClose={() => { markOffered(); onVerified(); }} label="Skip the Code Next Time">
      <ModalHeader icon={<FingerprintPattern size={17} />} title="Skip the Code Next Time"
        subtitle="Use this device's fingerprint, face or PIN instead of a code. Your fingerprint never leaves the device." />
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)", marginBottom: 8 }} role="alert">{error}</div>}
      <div style={rowBetween}>
        <button type="button" className="cv-btn" onClick={() => { markOffered(); onVerified(); }} disabled={busy}>Not Now</button>
        <button type="button" className="cv-btn-dark" onClick={setUpPasskey} disabled={busy}>{busy ? "Waiting…" : "Set It Up"}</button>
      </div>
    </Modal>
  );

  if (!channel && pk?.have && !useCode) return (
    <Modal center onClose={onClose} label={title}>
      <ModalHeader icon={<FingerprintPattern size={17} />} title="Confirm It's You" subtitle="Use your fingerprint, face or device PIN." />
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)", marginBottom: 8 }} role="alert">{error}</div>}
      <div style={rowSplit}>
        <button type="button" className="cv-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="cv-btn" onClick={() => { setUseCode(true); setError(""); }} disabled={busy}>Send a Code Instead</button>
        <button type="button" className="cv-btn-dark" onClick={usePasskey} disabled={busy} autoFocus>{busy ? "Waiting…" : "Use Passkey"}</button>
      </div>
    </Modal>
  );

  if (!channel) return (
    <Modal center onClose={onClose} label={title}>
      <ModalHeader icon={<ShieldCheck size={17} />} title={title} subtitle={subtitle} />
      {!targets || !pk ? <LoadingState compact /> : <ChannelPicker targets={targets} busy={busy} error={error} onGetCode={sendCode} />}
      <div style={rowBetween}><button type="button" onClick={onClose} className="cv-btn">Cancel</button></div>
    </Modal>
  );

  const channelTitle = channel === "sms" ? "SMS Authentication" : "Email Authentication";
  return (
    <Modal center onClose={onClose} label={channelTitle}>
      <ModalHeader icon={channel === "sms" ? <MessageCircle size={17} /> : <Mail size={17} />} title={channelTitle} subtitle={title} />
      <CodeSent target={challenge?.target} devCode={challenge?.devCode} />
      <label style={{ display: "block", marginBottom: 10 }}>
        <span className="cv-label">Enter the 6-digit code</span>
        <input value={code} onChange={(e) => { setCode(e.target.value.replace(/\D/g, "").slice(0, 6)); setError(""); }}
          placeholder="000 000" className="cv-ipt cv-mono" style={{ ...codeInput, marginTop: 5 }} autoFocus
          inputMode="numeric" autoComplete="one-time-code" aria-label="6-digit code"
          onKeyDown={(e) => e.key === "Enter" && code.length === 6 && verify()} />
      </label>
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)", marginBottom: 8 }}>{error}</div>}
      <div style={rowSplit}>
        <button type="button" onClick={() => { setChannel(null); setChallenge(null); setCode(""); setError(""); }} className="cv-btn">← Back</button>
        <button type="button" onClick={() => resendIn === 0 && sendCode(channel)} disabled={resendIn > 0 || busy} className="cv-btn" style={{ fontSize: 12 }}>{resendIn > 0 ? `Resend in ${resendIn}s` : "Resend Code"}</button>
        <button type="button" onClick={verify} disabled={code.length !== 6 || busy} className="cv-btn-dark">{busy ? "Checking…" : "Authenticate"}</button>
      </div>
    </Modal>
  );
}

// A company login's password is never offered to the browser's own password
// manager (11/13/2026: Chrome asked to save it to the person's Google account,
// filed under the Nexus address - a copy of a company secret in a private
// account, and no autofill on the real site anyway). Chrome finds password
// boxes by type="password", so where the browser can draw the dots with CSS
// the box is plain text; elsewhere it stays a password box.
const MASK_BY_CSS = typeof CSS !== "undefined" && !!CSS.supports?.("-webkit-text-security", "disc");

// The Personal Vault's own password follows the same rule (12/01/2026: Chrome
// offered to save it to the person's Google account), and is 12 characters
// at least, as the server asks (credvault.PERSONAL_MIN_LEN).
export const PERSONAL_MIN = 12;
export const UNLOCK_BOX = {
  type: MASK_BY_CSS ? "text" : "password", style: MASK_BY_CSS ? { WebkitTextSecurity: "disc" } : undefined,
  autoComplete: "off", spellCheck: false, "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "",
};

export function PasswordField({ value, onChange, placeholder, required = true, label = "Password", error = "" }) {
  const [show, setShow] = useState(false);
  const [gen, setGen] = useState(null);         // the generator's options, once Generate was pressed (GeneratorOptions.jsx)
  const regenerate = (o) => { setGen(o); onChange(generate(o)); };
  return (
    <div>
    <Field label={label} required={required} error={error}>
      <div style={{ display: "flex", gap: 8 }}>
        <div style={{ position: "relative", flex: 1 }}>
          <input type={show || MASK_BY_CSS ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)}
            className={`cv-ipt${error ? " cv-ipt-error" : ""}`} style={{ paddingRight: 34, ...(MASK_BY_CSS && !show ? { WebkitTextSecurity: "disc" } : null) }}
            placeholder={placeholder} aria-invalid={error ? true : undefined}
            autoComplete="off" spellCheck={false} data-1p-ignore="" data-lpignore="true" data-bwignore="" />
          <button type="button" onClick={() => setShow((v) => !v)} aria-label="Show password" aria-pressed={show} title={show ? "Hide password" : "Show password"} style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", display: "flex" }}>
            {show ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        </div>
        <button type="button" onClick={() => regenerate(gen || START)} className="cv-btn" style={{ flexShrink: 0 }}><Shuffle size={15} /> Generate</button>
      </div>
    </Field>
    <StrengthLine value={value} />
    {gen && <GeneratorOptions value={gen} onChange={regenerate} />}
    </div>
  );
}

// the old fake TOTP/SMS PersonalVaultAuthModal above.
// onUnlocked(res) receives the unlock response ({ expiresInSec }) so the caller
// knows when the server window closes.
export function PersonalLockGate({ userEmail, onClose, onUnlocked }) {
  const [step, setStep] = useState("loading"); // loading|setup|enter|forgot-choose|forgot-verify|new-password
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [targets, setTargets] = useState(null);
  const [channel, setChannel] = useState(null);
  const [challenge, setChallenge] = useState(null);
  const [code, setCode] = useState("");
  const [resendIn, setResendIn] = useState(0);
  const [status, setStatus] = useState(null);    // the lock status: encrypted in the browser, its salts
  const [pending, setPending] = useState(null);  // { vault, mode: setup | convert | startover, res } until the recovery key is saved
  const [offer, setOffer] = useState(null);      // { raw, pwVerifier, res, key } while "Set Up a Passkey?" is asked
  const triedPasskey = useRef(false);
  const offerRaw = useRef(null);                 // the offer's key bytes, wiped if the lock goes away mid-offer
  useEffect(() => () => offerRaw.current?.fill(0), []);
  const canPasskey = !!(status?.encrypted && status.passkeys?.length && globalThis.PublicKeyCredential);

  useEffect(() => {
    api.cvPersonalLockStatus()
      .then((s) => { setStatus(s); setStep(s.hasPassword ? "enter" : "setup"); })
      .catch((e) => { setStep("enter"); setError(e.message || "Could not load Personal Vault status."); });
  }, []);
  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setInterval(() => setResendIn((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [resendIn]);
  useEffect(() => {
    if (step === "forgot-choose" && !targets) api.cvOtpTargets().then(setTargets).catch(() => {});
  }, [step, targets]);

  // The Microsoft account the vault is bound to: one plain line, no box.
  const msaTag = (
    <p style={{ display: "flex", alignItems: "center", gap: 6, margin: "0 0 16px", fontSize: 12, color: "var(--text-secondary)" }}>
      <MsLogo size={13} />
      <span>{userEmail}</span>
    </p>
  );

  // Encrypted in the browser (Neil, 12/01/2026, personalCrypto.js). The vault
  // key goes into memory for the server's window, then the caller hears;
  // entries still under the old server key are sealed on the way.
  async function finish(res, key) {
    holdVaultKey(key, res?.expiresInSec);
    if (key && res?.convert) { try { await convertLegacy(key); } catch { /* they stay readable as before */ } }
    onUnlocked(res);
  }
  // A new vault made here waits, with its recovery key on screen, until the
  // person says they saved the key - nothing is sent before that.
  async function prepare(mode, res = null) {
    setPending({ vault: await newVault(password), mode, res });
    setStep("recovery-key");
  }

  async function doSetup() {
    if (password.trim().length < PERSONAL_MIN) { setError(`Password must be at least ${PERSONAL_MIN} characters.`); return; }
    if (password !== password2) { setError("Passwords don't match."); return; }
    setBusy(true); setError("");
    try { await prepare("setup"); }
    catch (e) { setError(e.message || "Could not set the password."); }
    setBusy(false);
  }

  async function doVerify() {
    if (!password) return;
    setBusy(true); setError("");
    try {
      if (status?.encrypted) {
        const pk = await passwordKeys(password, status.pwSalt, status.iter);
        const res = await api.cvPersonalLockVerify({ verifier: pk.verifier });
        const raw = await unwrapRaw(pk.wrapKey, res.pwWrapped);
        const key = await vaultKeyFrom(raw);
        // Once per browser: offer a passkey while the key's bytes are still in hand.
        if (!passkeyOffered(userEmail) && await passkeySupported()) { offerRaw.current = raw; setOffer({ raw, pwVerifier: pk.verifier, res, key }); setStep("passkey-offer"); }
        else { raw.fill(0); await finish(res, key); }
      } else {
        // Not encrypted yet: the server checks the old password ONE last time,
        // then this browser makes the vault key and converts every entry.
        await prepare("convert", await api.cvPersonalLockVerify({ password }));
      }
    } catch (e) { setError(e.message || "Incorrect password."); }
    setBusy(false);
  }

  // auto = tried once as the lock opens: a browser that wants a click first
  // (Safari) refuses it, and that refusal is not worth an error line.
  async function doPasskey(auto = false) {
    setBusy(true); setError("");
    try { const { res, key } = await unlockWithPasskey(status.passkeys); await finish(res, key); }
    catch (e) { if (!(auto && e?.name === "NotAllowedError")) setError(passkeyError(e)); }
    setBusy(false);
  }
  useEffect(() => {
    if (step !== "enter" || !canPasskey || triedPasskey.current) return;
    triedPasskey.current = true;
    doPasskey(true);
  }, [step, canPasskey]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function answerOffer(add) {
    const { raw, pwVerifier, res, key } = offer;
    if (add) {
      setBusy(true); setError("");
      try { await addPasskey({ raw, pwVerifier, userEmail, existing: status?.passkeys || [] }); }
      catch (e) {
        if (e?.name === "InvalidStateError") markPasskeyOffer(userEmail, "added");
        setError(passkeyError(e, true)); setBusy(false); return;
      }
      setBusy(false);
    }
    markPasskeyOffer(userEmail, add ? "added" : "declined");
    raw.fill(0); setOffer(null);
    await finish(add ? { ...res, passkeyAdded: true } : res, key);
  }

  async function finishPending() {
    const { vault, mode, res } = pending;
    setBusy(true); setError("");
    try {
      if (mode === "setup") await finish(await api.cvPersonalLockSetup(vault.payload), vault.vaultKey);
      else if (mode === "startover") {
        let got = null;
        const ok = await dialog.confirm("Every login in your Personal Vault is deleted for good. Nobody - a Super Administrator included - can bring them back. Your new password and recovery key take their place.",
          { title: "Start Over?", hold: true, confirmText: "Delete Everything", doneText: "Deleted",
            onConfirm: async () => { got = await api.cvPersonalLockReset(challenge.challengeId, code, "", vault.payload); } });
        if (ok && got) await finish(got, vault.vaultKey);
      } else {
        try { await convertLegacy(vault.vaultKey, vault); }
        catch (e) { onUnlocked({ ...res, convertFailed: e.message || "try again" }); return; }   // nothing lost: it opens as it was
        await finish({ ...res, encrypted: true, convert: 0 }, vault.vaultKey);
      }
    } catch (e) { setError(e.message || "Could not save your Personal Vault."); }
    setBusy(false);
  }

  async function doRecover(key, newPassword) {
    setBusy(true); setError("");
    try {
      const rk = await recoveryKeys(key, status.rkSalt, status.iter);
      const { rkWrapped } = await api.cvPersonalLockRecover({ recoveryVerifier: rk.verifier });
      const nw = await rewrapForPassword(rk.wrapKey, rkWrapped, newPassword);
      const res = await api.cvPersonalLockRecover({ recoveryVerifier: rk.verifier, verifier: nw.verifier, pwSalt: nw.pwSalt, pwWrapped: nw.pwWrapped });
      await finish(res, nw.vaultKey);
    } catch (e) { setError(e.message || "That recovery key did not open your Personal Vault."); }
    setBusy(false);
  }

  async function sendForgotCode(ch) {
    setBusy(true); setError("");
    try {
      if (!targets) setTargets(await api.cvOtpTargets());
      const res = await api.cvPersonalLockForgot(ch);
      setChannel(ch); setChallenge(res); setCode(""); setResendIn(30); setStep("forgot-verify");
    } catch (e) { setError(e.message || "Could not send the code."); }
    setBusy(false);
  }

  async function submitReset() {
    if (password.trim().length < PERSONAL_MIN) { setError(`Password must be at least ${PERSONAL_MIN} characters.`); return; }
    if (password !== password2) { setError("Passwords don't match."); return; }
    setBusy(true); setError("");
    try {
      // Encrypted: without the recovery key the only way back is to start over.
      if (status?.encrypted) await prepare("startover");
      else await prepare("convert", await api.cvPersonalLockReset(challenge.challengeId, code, password));
    } catch (e) { setError(e.message || "Could not reset the password - the code may be wrong or expired."); }
    setBusy(false);
  }

  if (step === "recovery-key") return (
    <RecoveryKeyStep recoveryKey={pending.vault.recoveryKey} userEmail={userEmail} busy={busy} error={error} onClose={onClose} onContinue={finishPending}
      confirmLabel={pending.mode === "startover" ? "Start Over" : "Continue"}
      intro={pending.mode === "convert" ? "Your Personal Vault now locks in this browser: your logins are encrypted here with your password before they are saved, and nobody else - a Super Administrator included - can read them." : ""} />
  );

  // Closing it asks again next time; the vault still opens.
  if (step === "passkey-offer") return (
    <PasskeyOfferStep busy={busy} error={error} onAdd={() => answerOffer(true)} onSkip={() => answerOffer(false)}
      onClose={() => { offer.raw.fill(0); finish(offer.res, offer.key); }} />
  );

  if (step === "recover") return <RecoverStep busy={busy} error={error} onBack={() => { setStep("forgot-choose"); setError(""); }} onClose={onClose} onRecover={doRecover} />;

  if (step === "loading") return (
    <Modal center onClose={onClose} label="Personal Vault">
      <ModalHeader icon={<Lock size={17} />} title="Personal Vault" />
      <LoadingState compact label="Loading your Personal Vault" />
    </Modal>
  );

  if (step === "setup") return (
    <Modal center onClose={onClose} label="Set Up Your Personal Vault Password">
      <ModalHeader icon={<Lock size={17} />} title="Set Up Your Personal Vault Password" subtitle="Choose a password to protect your Personal Vault." />
      {msaTag}
      <p style={{ display: "flex", alignItems: "flex-start", gap: 6, margin: "0 0 16px", fontSize: 12, color: "var(--cv-amber)" }}>
        <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
        <span>Your Personal Vault will be bound to <strong>{userEmail}</strong> and encrypted in this browser with this password. No one else - a Super Administrator included - can read it or recover it. Next you get a one-time recovery key:</span>
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Field label="New Password" required>
          <input value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }} className="cv-ipt" placeholder={`At least ${PERSONAL_MIN} characters`} autoFocus {...UNLOCK_BOX} />
        </Field>
        <Field label="Confirm Password" required>
          <input value={password2} onChange={(e) => { setPassword2(e.target.value); setError(""); }} className="cv-ipt" placeholder="Re-enter password" {...UNLOCK_BOX}
            onKeyDown={(e) => e.key === "Enter" && doSetup()} />
        </Field>
      </div>
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)", marginTop: 10 }}>{error}</div>}
      <div style={rowBetween}>
        <button type="button" onClick={onClose} className="cv-btn">Cancel</button>
        <button type="button" onClick={doSetup} disabled={busy} className="cv-btn-dark cv-btn-indigo">{busy ? "Saving…" : "Activate Vault"}</button>
      </div>
    </Modal>
  );

  if (step === "enter") return (
    <Modal center onClose={onClose} label="Unlock Personal Vault">
      <ModalHeader icon={<Lock size={17} />} title="Unlock Personal Vault" subtitle={canPasskey ? "Use your passkey or your Personal Vault password." : "Enter your Personal Vault password."} />
      {msaTag}
      {canPasskey && (<>
        <button type="button" onClick={() => doPasskey()} disabled={busy} className="cv-btn-dark cv-btn-indigo" style={{ width: "100%", justifyContent: "center" }}>
          <FingerprintPattern size={15} /> Unlock With Passkey
        </button>
        <p style={{ fontSize: 12, color: "var(--text-secondary)", margin: "14px 0 6px" }}>Or use your password:</p>
      </>)}
      <Field label="Password" required>
        <input value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }} className="cv-ipt" placeholder="Personal Vault password" autoFocus {...UNLOCK_BOX}
          onKeyDown={(e) => e.key === "Enter" && doVerify()} />
      </Field>
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)", marginTop: 10 }}>{error}</div>}
      <div style={{ marginTop: 10 }}>
        <button type="button" onClick={() => { setStep("forgot-choose"); setPassword(""); setPassword2(""); setError(""); }} style={{ background: "none", border: "none", color: "var(--cv-indigo)", fontSize: 12, cursor: "pointer", padding: 0, fontFamily: "inherit", textDecoration: "underline" }}>
          Forgot Password?
        </button>
      </div>
      <div style={rowBetween}>
        <button type="button" onClick={onClose} className="cv-btn">Cancel</button>
        <button type="button" onClick={doVerify} disabled={!password || busy} className={canPasskey ? "cv-btn" : "cv-btn-dark cv-btn-indigo"}>{busy ? "Checking…" : "Unlock Vault"}</button>
      </div>
    </Modal>
  );

  if (step === "forgot-choose") return (
    <Modal center onClose={onClose} label="Reset Personal Vault Password">
      <ModalHeader icon={<KeyRound size={17} />} title="Reset Personal Vault Password" subtitle="Verify it's you via SMS or Email, then choose a new password." />
      {status?.encrypted && (<>
        <button type="button" onClick={() => { setStep("recover"); setError(""); }} className="cv-btn-dark cv-btn-indigo" style={{ marginBottom: 12 }}><KeyRound size={15} /> Use My Recovery Key</button>
        <StartOverNote>No recovery key? Verify it's you below to start over - every login in your Personal Vault is deleted, and nobody can bring them back.</StartOverNote>
      </>)}
      <ChannelPicker targets={targets} busy={busy} error={error} onGetCode={sendForgotCode} emailFallback={userEmail} />
      <div style={rowBetween}>
        <button type="button" onClick={() => { setStep("enter"); setError(""); }} className="cv-btn">← Back</button>
        <button type="button" onClick={onClose} className="cv-btn">Cancel</button>
      </div>
    </Modal>
  );

  if (step === "forgot-verify") return (
    <Modal center onClose={onClose} label={channel === "sms" ? "SMS Authentication" : "Email Authentication"}>
      <ModalHeader icon={channel === "sms" ? <MessageCircle size={17} /> : <Mail size={17} />}
        title={channel === "sms" ? "SMS Authentication" : "Email Authentication"} subtitle="Reset Personal Vault password" />
      <CodeSent target={challenge?.target} devCode={challenge?.devCode} />
      <label style={{ display: "block", marginBottom: 10 }}>
        <span className="cv-label">Enter the 6-digit code</span>
        <input value={code} onChange={(e) => { setCode(e.target.value.replace(/\D/g, "").slice(0, 6)); setError(""); }} placeholder="000 000" className="cv-ipt cv-mono" style={{ ...codeInput, marginTop: 5 }} autoFocus
          onKeyDown={(e) => e.key === "Enter" && code.length === 6 && setStep("new-password")} />
      </label>
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)", marginBottom: 8 }}>{error}</div>}
      <div style={rowSplit}>
        <button type="button" onClick={() => { setStep("forgot-choose"); setChallenge(null); setCode(""); setError(""); }} className="cv-btn">← Back</button>
        <button type="button" onClick={() => resendIn === 0 && sendForgotCode(channel)} disabled={resendIn > 0 || busy} className="cv-btn" style={{ fontSize: 12 }}>{resendIn > 0 ? `Resend in ${resendIn}s` : "Resend Code"}</button>
        <button type="button" onClick={() => setStep("new-password")} disabled={code.length !== 6} className="cv-btn-dark cv-btn-indigo">Authenticate</button>
      </div>
    </Modal>
  );

  // step === "new-password"
  return (
    <Modal center onClose={onClose} label="Choose a New Password">
      <ModalHeader icon={<Lock size={17} />} title="Choose a New Password" subtitle="Verified - set a new Personal Vault password." />
      {status?.encrypted && <StartOverNote>Starting over deletes every login in your Personal Vault - without the recovery key nobody can open them.</StartOverNote>}
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Field label="New Password" required>
          <input value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }} className="cv-ipt" placeholder={`At least ${PERSONAL_MIN} characters`} autoFocus {...UNLOCK_BOX} />
        </Field>
        <Field label="Confirm Password" required>
          <input value={password2} onChange={(e) => { setPassword2(e.target.value); setError(""); }} className="cv-ipt" placeholder="Re-enter password" {...UNLOCK_BOX}
            onKeyDown={(e) => e.key === "Enter" && submitReset()} />
        </Field>
      </div>
      {error && <div style={{ fontSize: 12, color: "var(--cv-rose)", marginTop: 10 }}>{error}</div>}
      <div style={rowBetween}>
        <button type="button" onClick={() => setStep("forgot-verify")} className="cv-btn">← Back</button>
        <button type="button" onClick={submitReset} disabled={busy} className="cv-btn-dark cv-btn-indigo">{busy ? "Saving…" : status?.encrypted ? "Continue" : "Reset Password & Unlock"}</button>
      </div>
    </Modal>
  );
}

// Previous / Next over a list (Oct 29 2026): Activity shows 20 a page, a
// credential's History 10. Says where you are; hidden when one page is enough.
export function Pager({ page, pages, total, size, onPage, compact = false }) {
  if (pages <= 1) return null;
  const from = (page - 1) * size + 1, to = Math.min(total, page * size);
  return (
    <div className="cv-pager" data-pager="">
      <span className="cv-hint">{from}-{to} of {total}</span>
      <span style={{ flex: 1 }} />
      <button type="button" className="cv-btn" style={compact ? { padding: "3px 9px", fontSize: 12 } : undefined} onClick={() => onPage(page - 1)} disabled={page <= 1}>Previous</button>
      <span className="cv-hint" style={{ padding: "0 6px" }}>{page} / {pages}</span>
      <button type="button" className="cv-btn" style={compact ? { padding: "3px 9px", fontSize: 12 } : undefined} onClick={() => onPage(page + 1)} disabled={page >= pages}>Next</button>
    </div>
  );
}
