// Passwords - the Personal section of the one list (Neil, 11/18/2026; it was
// its own tab since the Oct 14 2026 rebuild). Private to the signed-in
// account: nobody else, admins included, can read it. It sits folded and
// locked in the list; one password unlock opens it for the server's window
// (Settings > Security, Personal Vault unlock time) and it locks itself when
// that window ends or on Lock Now. A password shown on a row hides again 30
// seconds after the last one was shown, and at once when the tab is hidden
// (useAutoHide, 12/01/2026). The list's search narrows it once it is open; "+ New >
// Personal Login" (`addSignal`) unlocks first when it has to.
// Encrypted in the browser (Neil, 12/01/2026, personalCrypto.js): the rows
// arrive as blobs and are opened with the vault key the unlock left in
// memory; locking forgets it.
import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, Eye, EyeOff, Copy, Check, Pencil, ShieldCheck, ExternalLink, FingerprintPattern } from "lucide-react";
import { api } from "../api";
import HoldButton from "../ui/HoldButton";
import { formatTime } from "../lib/datetime";
import { copyText } from "../lib/copyText";
import { isTouchScreen } from "../lib/touch";
import { Modal } from "../tasks/components";
import { PersonalLockGate, Field, PasswordField, TYPES, typeLabel } from "./vaultShared";
import { readRow, revealPersonal, sealEntry, openEntry, heldVaultKey, forgetVaultKey, passkeySupported } from "./personalCrypto";
import { Monogram } from "./vaultCards";
import { useAutoHide } from "./useAutoHide";
import { PasskeysDialog } from "./PersonalPasskeys";

function PersonalForm({ row, onClose, onSave }) {
  const editing = !!row;
  const [form, setForm] = useState({ name: row?.name || "", url: row?.url || "", username: row?.username === "-" ? "" : row?.username || "", secret: "", type: row?.type || "Password", note: row?.note || "" });
  const [initial] = useState(form);
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const valid = form.name.trim() && (editing || form.secret);
  async function save() { if (!valid) return; setBusy(true); try { await onSave(form); } finally { setBusy(false); } }
  return (
    <Modal title={editing ? "Edit Personal Login" : "Add Personal Login"} onClose={onClose} isDirty={JSON.stringify(form) !== JSON.stringify(initial)} onSave={valid ? save : undefined} width="clamp(440px, 44vw, 620px)"
      footer={<>
        <button type="button" className="cv-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="cv-btn-dark" onClick={save} disabled={!valid || busy}>{busy ? "Saving…" : "Save"}</button>
      </>}>
      <div className="cv-root cv-form-stack" style={{ animation: "none" }}>
        <Field label="Name" required><input value={form.name} onChange={(e) => set("name", e.target.value)} className="cv-ipt" placeholder="e.g. Personal Gmail, Home Wi-Fi" autoFocus /></Field>
        <div className="cv-form-grid">
          <Field label="Username / Email"><input value={form.username} onChange={(e) => set("username", e.target.value)} className="cv-ipt" placeholder="account@…" autoComplete="off" /></Field>
          <Field label="Type"><select value={form.type} onChange={(e) => set("type", e.target.value)} className="cv-ipt">{TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}</select></Field>
        </div>
        <PasswordField value={form.secret} onChange={(v) => set("secret", v)} required={!editing} label={editing ? "New Password" : "Password"} placeholder={editing ? "Unchanged if left blank" : "Enter or generate a password"} />
        <Field label="Link"><input value={form.url} onChange={(e) => set("url", e.target.value)} className="cv-ipt" placeholder="https://… (Open signs you in from the list)" /></Field>
        <Field label="Note"><input value={form.note} onChange={(e) => set("note", e.target.value)} className="cv-ipt" placeholder="Security question, recovery hint…" /></Field>
        <p className="cv-hint"><ShieldCheck size={12} style={{ verticalAlign: -2 }} /> Encrypted in this browser before it is saved - nobody else, a Super Administrator included, can read it.</p>
      </div>
    </Modal>
  );
}

export default function PersonalVault({ myEmail, flash, clip, onOpenNext, query = "", addSignal = 0, openSignal = 0 }) {
  const [rows, setRows] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [hasPassword, setHasPassword] = useState(null);         // null = not known yet
  const [unlockedUntil, setUnlockedUntil] = useState(0);       // ms; 0 = locked
  const [encrypted, setEncrypted] = useState(false);           // the unlock said: encrypted in the browser
  const [gate, setGate] = useState(false);
  const [passkeys, setPasskeys] = useState(false);              // the Passkeys dialog
  const [pkCount, setPkCount] = useState(null);                 // how many passkeys; null = not known
  const [pkCan, setPkCan] = useState(false);                    // this device can make one
  const countPasskeys = useCallback(() => api.cvPersonalLockStatus().then((s) => setPkCount(s?.passkeys?.length || 0)).catch(() => {}), []);
  useEffect(() => { passkeySupported().then(setPkCan); }, []);
  const [form, setForm] = useState(null);                     // null | { row }
  const [open, setOpen] = useState({});                        // id -> secret
  const [copied, setCopied] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const unlocked = unlockedUntil > now;
  const wantAdd = useRef(false);
  const root = useRef(null);
  useAutoHide(Object.keys(open).join(","), () => setOpen({}));

  // The list itself is behind the unlock (12/01/2026): it is read only while
  // the vault is open and dropped when it locks. Locked, the fold knows only
  // whether a Personal Vault password exists.
  // An encrypted row is opened here with the key in memory; none in memory reads as locked.
  const load = useCallback(() => api.cvPersonal().then((r) => Promise.all((r || []).map(readRow)))
    .then((r) => { setRows(r); setLoaded(true); })
    .catch((e) => { setLoaded(true); if (e?.status === 403) { forgetVaultKey(); setUnlockedUntil(0); setRows([]); setGate(true); } }), []);
  useEffect(() => { api.cvPersonalLockStatus().then((s) => setHasPassword(!!s?.hasPassword)).catch(() => {}); }, []);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (unlockedUntil && unlockedUntil <= now) { forgetVaultKey(); setOpen({}); setRows([]); setLoaded(false); setUnlockedUntil(0); flash("Personal Vault locked.", "info"); }
  }, [now, unlockedUntil, flash]);
  // "+ New > Personal Login": the form when it is open, the unlock first when it is not.
  const seenAdd = useRef(addSignal);
  useEffect(() => {
    if (addSignal === seenAdd.current) return;
    seenAdd.current = addSignal;
    if (unlockedUntil > Date.now()) setForm({ row: null }); else { wantAdd.current = true; setGate(true); }
  }, [addSignal, unlockedUntil]);
  // A deep link to Personal (the old tab's address, a bell): bring it into view and ask to unlock.
  const seenOpen = useRef(0);
  useEffect(() => {
    if (!openSignal || openSignal === seenOpen.current) return;
    seenOpen.current = openSignal;
    root.current?.scrollIntoView?.({ block: "center" });
    if (!(unlockedUntil > Date.now())) setGate(true);
  }, [openSignal, unlockedUntil]);

  function lock() { onOpenNext?.(null); forgetVaultKey(); setOpen({}); setRows([]); setLoaded(false); setUnlockedUntil(0); flash("Personal Vault locked.", "info"); }
  function onUnlocked(res) {
    setGate(false);
    setHasPassword(true);
    setEncrypted(!!res?.encrypted && !res?.convertFailed);
    load();
    countPasskeys();
    setUnlockedUntil(Date.now() + ((res?.expiresInSec || 600) * 1000));
    // A conversion that failed lost nothing: the vault opens as it was and tries again next time.
    flash(res?.convertFailed ? `Personal Vault unlocked - it could not be encrypted in this browser yet (${res.convertFailed}). Nothing was lost; it tries again next time you unlock.`
      : res?.passkeyAdded ? "Personal Vault unlocked - next time, unlock with your passkey." : "Personal Vault unlocked.", res?.convertFailed ? "info" : undefined);
    if (wantAdd.current) { wantAdd.current = false; setForm({ row: null }); }
  }
  const relock = (e) => { if (e?.status === 403) { forgetVaultKey(); setUnlockedUntil(0); setRows([]); setLoaded(false); setGate(true); return true; } return false; };
  async function reveal(r) {
    try { const secret = await revealPersonal(r.id); setOpen((o) => ({ ...o, [r.id]: secret })); }
    catch (e) { if (!relock(e)) flash(e?.message || "Could not reveal.", "info"); }
  }
  // Through the screen's clip(): wiped from the clipboard after 30 seconds like a company password.
  // `source`: the text, or a function that fetches it - called in the tap, so a phone takes the copy.
  async function copy(source, id, then, what = "This") {
    const said = () => { setCopied(id); setTimeout(() => setCopied((c) => (c === id ? "" : c)), 1400); then?.(); };
    if (clip) { await clip(source, `personal:${id}`, said, { what }); return; }
    if (await copyText(source)) said();
  }
  // Copy from the row: fetched for the copy when it is not on screen, never shown.
  async function copyPassword(r) {
    try { await copy(open[r.id] || (() => revealPersonal(r.id)), r.id, null, `The password for ${r.name}`); }
    catch (e) { if (!relock(e)) flash(e?.message || "Could not copy.", "info"); }
  }
  // Open (Oct 29 2026): copy the password, then open the site - same as the
  // company rows. The clipboard cannot be written once the new tab has focus.
  async function openSite(r) {
    const then = () => {
      // A phone opens no tab once the password has been waited for: the screen offers a link of its own.
      if (isTouchScreen() && onOpenNext) onOpenNext(r); else window.open(r.url, "_blank", "noopener,noreferrer");
      say(r);
    };
    try { await copy(open[r.id] || (() => revealPersonal(r.id)), r.id, then, `The password for ${r.name}`); }
    catch (e) { if (!relock(e)) flash(e?.message || "Could not open.", "info"); }
  }
  function say(r) {
    flash(`Password copied - paste it on the site.${r.username && r.username !== "-" ? ` Username: ${r.username}` : ""}`);
  }
  async function save(f) {
    try {
      const body = encrypted ? await sealed(f, form?.row) : f;
      if (form?.row) await api.cvPersonalUpdate(form.row.id, body); else await api.cvPersonalCreate(body);
    } catch (e) { if (relock(e)) { setForm(null); return; } throw e; }
    setForm(null); setOpen((o) => { const n = { ...o }; if (form?.row) delete n[form.row.id]; return n; });
    await load();
    flash(form?.row ? "Personal login updated." : "Saved to your Personal Vault.");
  }
  // An encrypted vault sends the whole entry as one blob, sealed here; a blank
  // password keeps the current one. The link rule is the server's _clean_url.
  async function sealed(f, row) {
    const url = (f.url || "").trim();
    if (url && !/^https?:\/\//i.test(url)) throw new Error("The link must start with http:// or https://");
    const key = heldVaultKey();
    // Never a plaintext fallback for an encrypted vault: no key in memory = unlock again.
    if (!key) throw Object.assign(new Error("Unlock your Personal Vault to continue."), { status: 403 });
    const secret = f.secret || (row ? (row.blob ? (await openEntry(key, row.blob)).secret : await revealPersonal(row.id)) : "");
    return { blob: await sealEntry(key, { name: f.name.trim(), username: (f.username || "").trim(), type: f.type, note: (f.note || "").trim(), url, secret }) };
  }
  // Held on the row (Neil, Oct 30 2026 - hold to confirm): one record, no
  // dialog. A refusal throws so the button rewinds with the reason.
  async function remove(r) {
    try { await api.cvPersonalDelete(r.id); } catch (e) { throw new Error(e?.message || "Could not delete.", { cause: e }); }
    await load(); flash("Deleted.");
  }

  const gateEl = gate && <PersonalLockGate userEmail={myEmail} onClose={() => { wantAdd.current = false; setGate(false); }} onUnlocked={onUnlocked} />;

  if (!unlocked) {
    const none = hasPassword === false;
    // Shown under the sentence's Personal Vault phrase: say what it is and offer the one way in.
    return (
      <div ref={root} data-personal="locked">
        <div className="cv-none">
          <strong>{none ? "Set Up Your Personal Vault" : "Your Personal Vault Is Locked"}</strong>
          <span>{none ? "Keep the passwords only you should hold. They are encrypted in this browser - nobody else, a Super Administrator included, can read them."
            : `Private to ${myEmail} - nobody else, a Super Administrator included, can read it.`}</span>
          <button type="button" className="cv-btn-dark cv-btn-indigo" onClick={() => setGate(true)}>
            <Lock size={14} /> {none ? "Set Up Personal Vault" : "Unlock"}
          </button>
        </div>
        {gateEl}
      </div>
    );
  }

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = rows.filter((r) => { const hay = `${r.name} ${r.username} ${r.note} ${r.url} ${r.type}`.toLowerCase(); return words.every((w) => hay.includes(w)); });

  return (
    <section ref={root} data-personal="open">
      <h3 className="cv-sec cv-sec-row">
        <span>Personal Vault</span>
        <span className="cv-sec-note">private to you - unlocked, locks at {formatTime(new Date(unlockedUntil))}</span>
        {encrypted && <button type="button" className="cv-sum-btn" onClick={() => setPasskeys(true)}>
          <FingerprintPattern size={12} style={{ verticalAlign: -1 }} aria-hidden="true" /> Passkeys{pkCount ? ` (${pkCount})` : ""}
        </button>}
        <button type="button" className="cv-sum-btn" onClick={lock}>Lock Now</button>
      </h3>
      {/* No passkey yet on a device that can make one: one quiet line, not a box. */}
      {encrypted && pkCan && pkCount === 0 && (
        <p data-passkey-offer="" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, margin: "4px 0 12px", fontSize: 13, color: "var(--text-secondary)" }}>
          <FingerprintPattern size={15} aria-hidden="true" />
          <span>Skip the password next time - unlock with your fingerprint, face or PIN.</span>
          <button type="button" className="cv-sum-btn" onClick={() => setPasskeys(true)}>Set Up a Passkey</button>
        </p>
      )}
      {passkeys && <PasskeysDialog userEmail={myEmail} flash={flash} onClose={() => { setPasskeys(false); countPasskeys(); }} />}
      {/* "+ New > Personal Login" is the create button; an empty section may name the thing once. */}
      {rows.length === 0 && <div className="cv-none"><strong>Nothing here yet</strong><span>Add the passwords only you should hold. They never leave this account.</span>
        <button type="button" className="cv-sum-btn" onClick={() => setForm({ row: null })}>New Personal Login</button></div>}
      {rows.length > 0 && shown.length === 0 && <div className="cv-none"><span>No personal login matches.</span></div>}
      {shown.map((r) => {
        const secret = open[r.id];
        const hasUser = r.username && r.username !== "-";
        return (
          <div key={r.id} className="cv-l" data-personal-row={r.id}>
            <span className="cv-l-open is-plain">
              <Monogram name={r.name} dept="" depts={[]} size={28} />
              <span className="cv-l-main">
                <span className="cv-l-name"><span>{r.name}</span></span>
                <span className="cv-l-sub">{[hasUser ? r.username : "no username", r.type && r.type !== "Password" ? typeLabel(r.type) : "", r.note].filter(Boolean).join(" - ")}</span>
                {secret && <span className="cv-mono cv-l-secret">{secret}</span>}
              </span>
            </span>
            <span className="cv-l-acts">
              {hasUser && <button type="button" className={`cv-l-btn is-x${copied === r.id + ":u" ? " is-done" : ""}`} title="Copy Username" aria-label="Copy Username" onClick={() => copy(r.username, r.id + ":u")}>{copied === r.id + ":u" ? <Check size={13} /> : <Copy size={13} />} User</button>}
              {secret
                ? <button type="button" className="cv-l-btn is-x" title="Hide" aria-label="Hide Password" onClick={() => setOpen((o) => { const n = { ...o }; delete n[r.id]; return n; })}><EyeOff size={13} /> Hide</button>
                : <button type="button" className="cv-l-btn is-x" title="Reveal" aria-label="Reveal Password" onClick={() => reveal(r)}><Eye size={13} /> Show</button>}
              <button type="button" className="cv-l-btn is-x" title="Edit" aria-label="Edit" onClick={() => setForm({ row: r })}><Pencil size={13} /> Edit</button>
              <span className="is-x"><HoldButton size="sm" label="Delete" doneLabel="Deleted" ariaLabel={`Delete ${r.name}`} onConfirm={() => remove(r)}
                fallbackMessage={`Delete ${r.name} from your Personal Vault? There is no trash for personal logins.`} /></span>
              {r.url && <button type="button" className={`cv-l-btn is-x${copied === r.id ? " is-done" : ""}`} title="Copy Password" aria-label="Copy Password" onClick={() => copyPassword(r)}>{copied === r.id ? <Check size={13} /> : <Copy size={13} />} Password</button>}
              {r.url
                ? <button type="button" className="cv-l-btn" title="Copy the password and open the site" aria-label={`Open ${r.name}`} onClick={() => openSite(r)}><ExternalLink size={13} /> Open</button>
                : <button type="button" className={`cv-l-btn${copied === r.id ? " is-done" : ""}`} title="Copy Password" aria-label="Copy Password" onClick={() => copyPassword(r)}>{copied === r.id ? <Check size={13} /> : <Copy size={13} />} Copy</button>}
            </span>
          </div>
        );
      })}
      <p className="cv-hint cv-personal-foot"><ShieldCheck size={12} style={{ verticalAlign: -2 }} /> Bound to {myEmail} via Microsoft Entra ID - encrypted in this browser with your Personal Vault password - nobody else can read or recover it.</p>
      {form && <PersonalForm row={form.row} onClose={() => setForm(null)} onSave={save} />}
      {gateEl}
    </section>
  );
}
