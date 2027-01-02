// Passwords - the sign-in card (Neil, 12/11/2026, approved plan
// https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s, change 2). Open copies
// the USERNAME first - sites ask for it first, and it is not a secret, so it
// needs no code - opens the site, and leaves this card on the Nexus tab until
// it is closed: Copy Password (or Enter when you come back to Nexus) copies
// the password through the screen's own gated, logged copy. A login with no
// username copies its password at Open, as before, and the card says so.
// Like Safari, a password that is weak or was found in a breach says so here,
// at the moment it is used. The 11/17 look: one quiet floating card like the
// toast, words and one button - no colored bar, no pill.
import { useEffect, useRef } from "react";
import { X, Check, Copy } from "lucide-react";
import { SiteIcon } from "./vaultCards";
import { signInWarning, siteOf } from "./vaultModel";

// Something typed into, or a popup over the page, keeps its own Enter.
const busyElsewhere = (t) => !!(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(t.tagName)))
  || !!document.querySelector(".cv-modal-overlay, .modal-overlay, [role='dialog'][aria-modal='true']");

/**
 * `state`: { cred, step } - step "user" (username copied, password next),
 * "pass" (password copied) or "both" (no username: password copied at Open).
 */
export default function SignInCard({ state, depts, clipLeft = 0, onCopyPassword, onCopyUser, onClose }) {
  const { cred, step } = state;
  const btn = useRef(null);
  const site = siteOf(cred.url);
  const hasUser = !!cred.username && cred.username !== "-";
  const warning = signInWarning(cred);

  // Back on the Nexus tab: the button has the focus, so Enter (or Space) copies.
  useEffect(() => {
    if (step !== "user") return undefined;
    const onFocus = () => { if (!busyElsewhere(document.activeElement) || document.activeElement === document.body) btn.current?.focus({ preventScroll: true }); };
    const onKey = (e) => {
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return;
      if (e.target === btn.current || busyElsewhere(e.target)) return;
      e.preventDefault(); onCopyPassword();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("focus", onFocus); window.removeEventListener("keydown", onKey); };
  }, [step, onCopyPassword]);

  return (
    <div className="cv-signin" role="region" aria-label={`Signing in to ${site || cred.name}`} data-signin={cred.id}>
      <div className="cv-signin-head">
        <SiteIcon cred={cred} depts={depts} size={32} />
        <div className="cv-signin-title">
          <strong>Signing in to {site || cred.name}</strong>
          {site && <span>Opened in a new tab</span>}
        </div>
        <button type="button" className="cv-iconbtn" aria-label="Close" onClick={onClose}><X size={15} /></button>
      </div>
      {hasUser && (
        <div className={`cv-signin-step${state.userMissed ? "" : " is-done"}`}>
          <span className="cv-signin-mark" aria-hidden="true">{state.userMissed ? "1" : <Check size={13} />}</span>
          <span className="cv-signin-words">
            {state.userMissed ? "Username not copied" : "Username copied"}
            <small>{cred.username} - {state.userMissed ? "copy it first. " : "paste it on the site. "}<button type="button" className="cv-sum-btn" onClick={onCopyUser}>{state.userMissed ? "Copy Username" : "Copy Again"}</button></small>
          </span>
        </div>
      )}
      <div className={`cv-signin-step${step === "user" ? "" : " is-done"}`}>
        <span className="cv-signin-mark" aria-hidden="true">{step === "user" ? (hasUser ? "2" : "1") : <Check size={13} />}</span>
        {step === "user" ? (<>
          <span className="cv-signin-words">Then the password</span>
          <button ref={btn} type="button" className="primary-btn cv-signin-btn" onClick={onCopyPassword}><Copy size={14} aria-hidden="true" /> Copy Password</button>
        </>) : (
          <span className="cv-signin-words">
            Password copied
            <small>{clipLeft > 0 ? `Paste it on the site. The clipboard clears in ${clipLeft}s.` : "Paste it on the site."} <button type="button" className="cv-sum-btn" onClick={onCopyPassword}>Copy Again</button></small>
          </span>
        )}
      </div>
      {warning && <p className="cv-signin-warn tone-bad" data-signin-warn="">{warning}</p>}
      {step === "user" && <p className="cv-signin-hint">Press Enter here to copy the password. Copying is logged.</p>}
    </div>
  );
}
