// Passwords - Change Password (Neil, 12/11/2026, change 4 of
// https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s; Google's Checkup has the
// same button). A flagged login - reused, weak, leaked, overdue - is fixed in
// three steps: copy a strong new password, change it on the site, save it here.
// The new password waits in this sheet until it is saved: closing after
// copying it asks first, because a site that took it and a vault that did not
// leaves the team locked out. Saving goes through POST /credentials/<id>/password
// - the new password only, everything else on the login unchanged - and the old
// one stays as Previous, so a change the site rejected can be undone.
import { useMemo, useState } from "react";
import { Copy, Check, ExternalLink, RefreshCw, Eye, EyeOff, KeyRound } from "lucide-react";
import { Modal, ModalHeader } from "./vaultShared";
import { generate, START } from "./generator";
import { flagWords, healthFlags, siteOf } from "./vaultModel";
import LoadingButton from "../ui/LoadingButton";
import { dialog } from "../ui/dialog";

export default function ChangePassword({ cred, clip, onSave, onClose }) {
  const [secret, setSecret] = useState(() => generate(START));
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState("");
  const site = siteOf(cred.url);
  const why = useMemo(() => healthFlags(cred).map((f) => flagWords(f, cred)).join(" - "), [cred]);

  function copy() { clip(secret, `change:${cred.id}`, () => setCopied(true), { what: "The new password" }); }
  function another() { setSecret(generate(START)); setCopied(false); setError(""); }
  function openSite() { window.open(cred.url, "_blank", "noopener,noreferrer"); setOpened(true); }
  async function close() {
    if (copied) {
      const ok = await dialog.confirm("You copied a new password but have not saved it here. If the site took it, nobody else will have it. Close anyway?",
        { title: "Close Without Saving", confirmText: "Close Without Saving", danger: true });
      if (!ok) return;
    }
    onClose();
  }
  async function save() {
    setError("");
    try { await onSave(secret); }
    catch (e) { setError(e?.message || "Could not save the new password."); throw e; }
    return () => onClose();
  }

  return (
    <Modal onClose={close} label={`Change the password for ${cred.name}`}>
      <ModalHeader icon={<KeyRound size={17} />} title={`Change the Password for ${cred.name}`}
        subtitle={why ? `${why[0].toUpperCase()}${why.slice(1)}.` : "Make a strong new password and save it here."} />
      <ol className="cv-change">
        <li className={copied ? "is-done" : ""}>
          <span className="cv-change-n" aria-hidden="true">{copied ? <Check size={13} /> : "1"}</span>
          <div>
            <strong>Copy the new password</strong>
            <div className="cv-change-pw">
              <span className={`cv-field-value cv-mono ${show ? "is-open" : "is-secret"}`} data-new-password="">{show ? secret : "••••••••••••••••"}</span>
              <button type="button" className="cv-iconbtn" aria-label={show ? "Hide" : "Show"} title={show ? "Hide" : "Show"} onClick={() => setShow((v) => !v)}>{show ? <EyeOff size={14} /> : <Eye size={14} />}</button>
              <button type="button" className="cv-iconbtn" aria-label="Make Another" title="Make Another" onClick={another}><RefreshCw size={14} /></button>
              <button type="button" className="cv-btn" onClick={copy}>{copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}</button>
            </div>
          </div>
        </li>
        <li className={opened ? "is-done" : ""}>
          <span className="cv-change-n" aria-hidden="true">{opened ? <Check size={13} /> : "2"}</span>
          <div>
            <strong>Change it on {site || "the site or device"}</strong>
            <p className="cv-hint">Sign in, find its change-password page and paste the new one there.</p>
            {site && <button type="button" className="cv-btn" style={{ marginTop: 8 }} onClick={openSite}><ExternalLink size={14} /> Open {site}</button>}
          </div>
        </li>
        <li>
          <span className="cv-change-n" aria-hidden="true">3</span>
          <div>
            <strong>Did it take? Save it here</strong>
            <p className="cv-hint">The old password stays as Previous, in case you need to undo.</p>
          </div>
        </li>
      </ol>
      {error && <p className="cv-hint tone-bad" role="alert" style={{ marginTop: 12 }}>{error}</p>}
      <div className="cv-change-foot">
        <button type="button" className="secondary-btn" onClick={close}>Not Now</button>
        <LoadingButton onClick={save} busyLabel="Saving…" doneLabel="Saved">Yes, Save New Password</LoadingButton>
      </div>
    </Modal>
  );
}
