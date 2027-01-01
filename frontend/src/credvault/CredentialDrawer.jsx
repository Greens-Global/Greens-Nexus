// Passwords - one login in full (Oct 14 2026 rebuild; one column in Google's
// order, Neil 12/11/2026, change 4 of https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s):
// sign-in (username, password behind the identity check - with Large Type for
// a keypad or a device - previous password for owners), what is wrong with it
// and the one button that fixes it (Change Password), a few facts with the
// rotation in one line, then Access and History folded under one line, and
// the owner's actions. It opens as a sheet
// from the right on a computer and full screen on a phone (CredentialSheet;
// Neil, 11/18/2026 - the side pane beside the list is gone, so the list has
// the whole width). Its state reads as words, never tags (Neil, 11/17/2026).
// The screen owns the data and the gated calls; this file only lays them out.
import { useEffect, useRef, useState } from "react";
import {
  X, Copy, Check, Eye, EyeOff, ExternalLink, Pencil, Trash2, RefreshCw, Share2, Star,
  Clock, UserMinus, Send, Users, Type, ChevronDown, ChevronRight, KeyRound,
} from "lucide-react";
import { api } from "../api";
import { useDialogFocus, trapTab } from "../lib/useDialogFocus";
import { useEscapeLayer } from "../tasks/components";
import { formatDate, formatDateTime } from "../lib/datetime";
import { agoLabel, actionTone, Pager, typeLabel } from "./vaultShared";
import PersonActions from "../components/PersonActions";
import { BREACH_HINT, flagWords, healthFlags, rotationDaysLeft, rotationDueDate, secondOwners, siteOf, timeLeft } from "./vaultModel";
import { Face, SiteIcon } from "./vaultCards";
import HoldButton from "../ui/HoldButton";
import { useAutoHide } from "./useAutoHide";
import { copyText } from "../lib/copyText";
import { usePanelBack } from "../lib/usePanelBack";
import { useIsMobile } from "../lib/useIsMobile";
import LargeType from "./LargeType";

// `clip` (the screen's): a secret copied here is wiped from the clipboard
// after 30 seconds like one copied from the list (12/01/2026).
function CopyButton({ text, onCopied, clip, title = "Copy", disabled = false }) {
  const [done, setDone] = useState(false);
  async function copy() {
    const said = () => { setDone(true); setTimeout(() => setDone(false), 1400); onCopied?.(); };
    if (clip) { await clip(text, `sheet:${title}`, said, { what: `The ${title.replace(/^Copy\s*/, "").toLowerCase() || "text"}` }); return; }
    if (await copyText(text)) said();
  }
  return (
    <button type="button" className="cv-iconbtn" title={title} aria-label={title} disabled={disabled || !text} onClick={copy}>
      {done ? <Check size={14} style={{ color: "var(--cv-ok)" }} /> : <Copy size={14} />}
    </button>
  );
}

// The authenticator code (Oct 29 2026): comes with the reveal, counts down,
// and fetches the next one when it rolls over while the drawer is open.
function TotpRow({ credId, first, onCopied, clip }) {
  const [totp, setTotp] = useState(first);
  const [left, setLeft] = useState(first.left);
  useEffect(() => { setTotp(first); setLeft(first.left); }, [first]);
  useEffect(() => {
    const t = setInterval(() => setLeft((n) => n - 1), 1000);
    return () => clearInterval(t);
  }, []);
  // The key's own period (a site's otpauth link may say 60 seconds, 12/01/2026).
  const period = totp.period || 30;
  useEffect(() => {
    if (left > 0) return;
    api.cvTotp(credId).then((r) => { setTotp(r); setLeft(r.left); }).catch(() => setLeft(period));
  }, [left, credId, period]);
  const half = Math.ceil(totp.code.length / 2);     // 123 456, or 1234 5678 for an 8-digit key
  return (
    <div className="cv-field" data-totp="">
      <span className="cv-field-label">Code</span>
      <span className="cv-field-value cv-mono is-open" style={{ letterSpacing: ".18em", fontWeight: 700 }}>{totp.code.slice(0, half)} {totp.code.slice(half)}</span>
      <span className="cv-hint" style={{ minWidth: 60, textAlign: "right" }}>{Math.max(0, left)}s</span>
      <div className="cv-field-actions"><CopyButton text={totp.code} title="Copy Code" onCopied={onCopied} clip={clip} /></div>
    </div>
  );
}

/** One line of the Access list (12/09/2026): the person's photo (or a group's
 *  glyph), the name, and what they are to this login in quiet words under it. */
function Who({ email = "", name, group = false, children }) {
  return (
    <span className="cv-who">
      {group ? <span className="cv-av cv-av-group" aria-hidden="true"><Users size={14} /></span> : <Face email={email} name={name} size={28} />}
      <span className="cv-who-words"><span className="cv-who-name">{name}</span><span className="cv-muted">{children}</span></span>
    </span>
  );
}

// "Copied" -> "copied the password": what happened, said as a line of the login's story.
const DID = {
  Created: "added this login", Imported: "imported this login", Edited: "edited it", Rotated: "changed the password", Revealed: "revealed the password",
  Copied: "copied the password", Shared: "shared it", Requested: "asked for access", Denied: "turned down a request", Revoked: "ended someone's access",
  Removed: "moved it to the trash", Recovered: "recovered it from the trash", Transferred: "gave it a new owner", Offboarded: "was offboarded",
};

export function CredentialDetail({
  cred, logs, myEmail, nameOf, depts = [], siteName = "", favorite, onToggleFavorite,
  revealed, onReveal, onHide, onCopiedSecret, onClip, onCopyPassword, onCopyCode, onOpenSite, done = "",
  onEdit, onTrash, onRestore, onPurge, onShare, onRequest, onClose, onChanged, onLargeType, onChangePassword,
}) {
  const [access, setAccess] = useState(null);
  const [showPrev, setShowPrev] = useState(false);
  // Large Type shows the revealed password; asking for it reveals first (the code step, logged).
  const [large, setLarge] = useState(false);
  const bigOpen = large && !!revealed?.secret;
  // Access and History fold under one line; a yearly check that is due opens it.
  const [unfolded, setUnfolded] = useState(!!cred.accessReviewDue);
  // A revealed password (and the previous one) hides itself after 30 seconds,
  // and at once when the tab is hidden (useAutoHide, 12/01/2026).
  useAutoHide(revealed ? `${cred.id}:${showPrev}` : "", () => { setShowPrev(false); setLarge(false); onHide?.(); });
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState("");
  // The yearly access check (vault_review): Still Right stamps it; Change is Edit.
  async function stillRight() {
    setReviewing(true); setReviewError("");
    try { await api.cvAccessReviewed(cred.id); onChanged?.(); }
    catch (e) { setReviewError(e?.message || "Could not save - try again."); }
    finally { setReviewing(false); }
  }
  // The drawer keeps its own second clock for the grant countdowns, so the
  // list behind it is not re-rendered every second.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const inTrash = !!cred.deletedAt;
  const flags = healthFlags(cred);
  // Two people agree before a login is erased (11/13/2026): whoever trashed it waits for the other owner.
  const waitingOn = inTrash && (cred.deletedBy || "").toLowerCase() === (myEmail || "").toLowerCase() ? secondOwners(cred) : [];

  // The parent keys this drawer by credential id, so state starts fresh per
  // credential; this only fetches who has access (owners only).
  useEffect(() => {
    if (!cred.canEdit) return undefined;
    let alive = true;
    api.cvAccess(cred.id).then((a) => { if (alive) setAccess(a); }).catch(() => {});
    return () => { alive = false; };
  }, [cred.id, cred.canEdit, cred.sharedWith, cred.sharedOutside]);   // an outside share does not move sharedWith


  // End access is held on the row (Neil, Oct 30 2026 - hold to confirm). A
  // refusal rewinds the button and says why; the row leaves once the check
  // has shown. No undo: giving it back is a new Share, with its own code
  // and a fresh notice to the person.
  async function revoke(g) {
    try { await api.cvRevokeGrant(g.id); }
    catch (e) { throw new Error(e?.message || "Could not end this access.", { cause: e }); }
    onChanged?.();
  }
  const dropGrant = (g) => setAccess((a) => a && { ...a, grants: a.grants.filter((x) => x.id !== g.id) });
  // An outside share (11/13/2026): ended at once; the owners are then asked to change the password.
  async function endExternal(x) {
    try { await api.cvEndExternal(x.id); }
    catch (e) { throw new Error(e?.message || "Could not end this share.", { cause: e }); }
    setAccess((a) => a && { ...a, externals: (a.externals || []).map((y) => (y.id === x.id ? { ...y, state: "ended" } : y)) });
    onChanged?.();
  }

  const left = rotationDaysLeft(cred);
  // History, 10 a page (Pranshu, Oct 29 2026).
  const allHistory = logs.filter((e) => e.credId === cred.id);
  const [histPage, setHistPage] = useState(1);
  const histPages = Math.max(1, Math.ceil(allHistory.length / 10));
  const history = allHistory.slice((histPage - 1) * 10, histPage * 10);

  return (
    <div className="cv-detail">
        <div className="cv-drawer-head">
          <SiteIcon cred={cred} depts={depts} size={48} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h3>{cred.name}</h3>
            {cred.url && /^https?:\/\//i.test(cred.url) && <a className="cv-link cv-detail-domain" href={cred.url} target="_blank" rel="noopener noreferrer">{cred.url.replace(/^https?:\/\//, "").replace(/\/.*$/, "")}<ExternalLink size={11} /></a>}
            {(cred.tier !== "Standard" && cred.tier || inTrash) && (
              <p className="cv-detail-words">
                {cred.tier && cred.tier !== "Standard" ? `${cred.tier} login` : ""}
                {inTrash && <span className="tone-bad">{cred.tier && cred.tier !== "Standard" ? " - " : ""}In Trash</span>}
              </p>
            )}
            {/* The one thing most people open a login for: the same Open as its row (copies the password, opens the site). */}
            {onOpenSite && !inTrash && cred.canReveal && siteOf(cred.url) && (
              <button type="button" className="cv-btn-dark cv-detail-go" onClick={onOpenSite} title={`Copy the password and open ${siteOf(cred.url)}`}><ExternalLink size={14} /> Open Site</button>
            )}
          </div>
          {!inTrash && (
            <button type="button" className={`cv-star${favorite ? " is-on" : ""}`} aria-label={favorite ? "Remove from Favorites" : "Add to Favorites"} aria-pressed={favorite} onClick={onToggleFavorite}>
              <Star size={17} fill={favorite ? "currentColor" : "none"} />
            </button>
          )}
          <button type="button" className="cv-iconbtn" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="cv-drawer-body is-one">
          {/* Sign-in */}
          <section className="cv-section">
            {(cred.canReveal || cred.access === "view") && (
              <div className="cv-field">
                <span className="cv-field-label">Username</span>
                <span className="cv-field-value" title={cred.username}>{cred.username || "-"}</span>
                <div className="cv-field-actions"><CopyButton text={cred.username} title="Copy Username" /></div>
              </div>
            )}
            {cred.canReveal ? (<>
              <div className="cv-field">
                <span className="cv-field-label">Password</span>
                <span className={`cv-field-value cv-mono ${revealed ? "is-open" : "is-secret"}`}>{revealed ? revealed.secret : "••••••••••"}</span>
                <div className="cv-field-actions">
                  {!inTrash && (revealed
                    ? <button type="button" className="cv-iconbtn" title="Hide" aria-label="Hide Password" onClick={onHide}><EyeOff size={14} /></button>
                    : <button type="button" className="cv-iconbtn" title="Reveal" aria-label="Reveal Password" onClick={onReveal}><Eye size={14} /></button>)}
                  {!inTrash && onLargeType && (
                    <button type="button" className="cv-iconbtn" title="Show in Large Type - for typing it into a keypad or a device" aria-label="Show in Large Type"
                      onClick={() => { setLarge(true); if (!revealed) onLargeType(); }}><Type size={14} /></button>
                  )}
                  {revealed || !onCopyPassword
                    ? <CopyButton text={revealed?.secret} title="Copy Password" disabled={!revealed} onCopied={onCopiedSecret} clip={onClip} />
                    : !inTrash && (
                      // Not on screen: copied behind the same code step, logged, never shown.
                      <button type="button" className="cv-iconbtn" title="Copy Password" aria-label="Copy Password" onClick={onCopyPassword}>
                        {done === `${cred.id}:p` ? <Check size={14} style={{ color: "var(--cv-ok)" }} /> : <Copy size={14} />}
                      </button>
                    )}
                </div>
              </div>
              {revealed?.totp && <TotpRow credId={cred.id} first={revealed.totp} onCopied={onCopiedSecret} clip={onClip} />}
              {!revealed && cred.hasTotp && !inTrash && (
                <div className="cv-field" data-totp="">
                  <span className="cv-field-label">Code</span>
                  <span className="cv-field-value is-secret">••• •••</span>
                  <div className="cv-field-actions">
                    {onCopyCode && (
                      <button type="button" className="cv-iconbtn" title="Copy the current authenticator code" aria-label="Copy Code" onClick={onCopyCode}>
                        {done === `${cred.id}:t` ? <Check size={14} style={{ color: "var(--cv-ok)" }} /> : <Copy size={14} />}
                      </button>
                    )}
                  </div>
                </div>
              )}
              {!revealed && cred.hasTotp && !inTrash && <p className="cv-hint">This login has two-step sign-in: Reveal also shows the current authenticator code.</p>}
              {revealed?.previousSecret && (
                <div className="cv-field">
                  <span className="cv-field-label">Previous</span>
                  <span className={`cv-field-value cv-mono ${showPrev ? "is-open" : "is-secret"}`}>{showPrev ? revealed.previousSecret : "••••••••••"}</span>
                  <div className="cv-field-actions">
                    <button type="button" className="cv-iconbtn" title={showPrev ? "Hide" : "Show the password before the last rotation"} aria-label="Toggle Previous Password" onClick={() => setShowPrev((v) => !v)}>{showPrev ? <EyeOff size={14} /> : <Eye size={14} />}</button>
                    <CopyButton text={revealed.previousSecret} title="Copy Previous Password" disabled={!showPrev} onCopied={onCopiedSecret} clip={onClip} />
                  </div>
                </div>
              )}
              {revealed?.previousSecret && revealed.prevRotatedAt && <p className="cv-hint">Previous password kept from the rotation on {formatDate(revealed.prevRotatedAt)}. It goes when the password is rotated again.</p>}
              {revealed && <p className="cv-hint">It hides again after 30 seconds, or as soon as you leave this tab.</p>}
              {!revealed && !inTrash && <p className="cv-hint">{cred.homeDept ? "Your department's login - it opens without a code. Revealing is logged." : "Revealing is logged. The first reveal asks for a code by text or email."}</p>}
            </>) : (
              <p className="cv-hint" data-not-shared="">
                {cred.access === "view" ? "You can see this login but not its password. " : cred.tier === "Critical" ? "This is a Critical login. " : "This login is not shared with you. "}
                Ask {nameOf(cred.owner)} for timed access - they, the department head or an admin approve it, and it appears here when they do.
              </p>
            )}
          </section>

          {/* What is wrong with it, and the one button that fixes it (Google's Checkup has the same). */}
          {cred.canReveal && !inTrash && flags.length > 0 && (
            <div className="cv-problem" data-problem="">
              <div className="cv-problem-words">
                {flags.map((f, i) => <span key={f.key} className={`tone-${f.tone}`} title={f.hint || f.label}>{i > 0 ? " - " : ""}{i === 0 ? `${flagWords(f, cred)[0].toUpperCase()}${flagWords(f, cred).slice(1)}` : flagWords(f, cred)}</span>)}
                {flags.some((f) => f.key === "breached") && <p className="cv-hint" data-breach-why="">{BREACH_HINT}</p>}
                {!cred.canEdit && <p className="cv-hint">Ask {nameOf(cred.owner)} to change it.</p>}
              </div>
              {cred.canEdit && onChangePassword && <button type="button" className="cv-btn" onClick={onChangePassword}><KeyRound size={14} /> Change Password</button>}
            </div>
          )}

          {/* A few facts, the rotation in one line (it was a bar and two fields saying the same dates). */}
          <dl className="cv-kv cv-one-facts">
            <dt>Owner</dt><dd>{nameOf(cred.owner)}{cred.backupOwner ? <span className="cv-muted"> - backup {nameOf(cred.backupOwner)}</span> : null}</dd>
            {(cred.dept || siteName) && <><dt>Department</dt><dd>{[cred.dept, siteName].filter(Boolean).join(" - ")}</dd></>}
            {cred.rotatedAt && !inTrash && (<><dt>Rotation</dt>
              <dd data-rotation="">Changed {formatDate(cred.rotatedAt)} - {left < 0
                ? <span className="tone-bad">{-left} {left === -1 ? "day" : "days"} overdue since {rotationDueDate(cred)}</span>
                : `next due ${rotationDueDate(cred)}`}</dd></>)}
            {cred.expiresAt && <><dt>Expires</dt><dd>{formatDate(cred.expiresAt)}{cred.expiresInDays != null && cred.expiresInDays < 0 ? <span className="tone-bad"> (expired)</span> : ""}</dd></>}
            {cred.type && cred.type !== "Password" && <><dt>Type</dt><dd>{typeLabel(cred.type)}</dd></>}
            {cred.note && <><dt>Notes</dt><dd className="cv-note-text">{cred.note}</dd></>}
          </dl>

          <button type="button" className="cv-unfold" aria-expanded={unfolded} onClick={() => setUnfolded((v) => !v)} data-unfold="">
            {unfolded ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
            Access and History
            {cred.accessReviewDue && <span className="cv-unfold-sum tone-warn">Yearly check due</span>}
          </button>
          {unfolded && (<>
          {/* Access */}
          <section className="cv-section">
            <div className="cv-section-title">
              <span>Access</span>
              {cred.canEdit && !inTrash && <button type="button" className="cv-btn" style={{ padding: "3px 9px", fontSize: 12 }} onClick={onShare}><Share2 size={13} /> Share</button>}
            </div>
            <div className="cv-person">
              <Who email={cred.owner} name={nameOf(cred.owner)}>Owner</Who>
              <PersonActions email={cred.owner} name={nameOf(cred.owner)} myEmail={myEmail} />
            </div>
            {cred.backupOwner && (
              <div className="cv-person">
                <Who email={cred.backupOwner} name={nameOf(cred.backupOwner)}>Backup Owner</Who>
                <PersonActions email={cred.backupOwner} name={nameOf(cred.backupOwner)} myEmail={myEmail} />
              </div>
            )}
            {access?.heads?.filter((h) => h !== cred.owner && h !== cred.backupOwner).map((h) => (
              <div className="cv-person" key={h}>
                <Who email={h} name={nameOf(h)}>{access?.headRoles?.[h] || "Department Head"}</Who>
                <PersonActions email={h} name={nameOf(h)} myEmail={myEmail} />
              </div>
            ))}
            {/* Who may open it (Oct 29 2026): the audience rows, or the old department rule when there are none. */}
            {(cred.audiences || []).filter((a) => cred.tier !== "Critical" || a.kind === "person").map((a) => (
              <div className="cv-person" key={`${a.kind}:${a.value}`}>
                <Who group={a.kind !== "person"} email={a.kind === "person" ? a.value : ""} name={a.kind === "person" ? nameOf(a.value) : a.label}>
                  {a.level === "view" ? "View Only" : a.kind === "person" ? "Can Open" : a.kind === "only_group" ? "Only its members open it" : "Everyone in it can open"}
                </Who>
                {a.kind === "person" && <PersonActions email={a.value} name={nameOf(a.value)} myEmail={myEmail} />}
              </div>
            ))}
            {!(cred.audiences || []).length && cred.dept && cred.tier !== "Critical" && <div className="cv-person"><Who group name={`Everyone in ${cred.dept}`}>Department</Who></div>}
            {cred.tier === "Critical" && <div className="cv-person"><span className="cv-muted">Critical: only the owners, the department head, admins, the people named here and people given timed access can open this.</span></div>}
            {access?.grants?.map((g) => (
              <div className="cv-person" key={g.id}>
                <Who email={g.email || ""} name={g.name}><Clock size={11} style={{ verticalAlign: -1 }} /> {timeLeft(g.expiresAt - now)} left</Who>
                <HoldButton size="sm" label="End Access" doneLabel="Ended" icon={UserMinus} ariaLabel={`End access for ${g.name}`}
                  fallbackMessage={`End ${g.name}'s access to ${cred.name} now?`} onConfirm={() => revoke(g)} onDone={() => dropGrant(g)} />
              </div>
            ))}
            {access?.externals?.filter((x) => x.state === "active").map((x) => (
              <div className="cv-person" key={x.id} data-external={x.email}>
                <span>{x.email} <span className="cv-muted">· Outside Nexus · <Clock size={11} style={{ verticalAlign: -1 }} /> {timeLeft(x.until - now)} left{x.views ? ` · viewed ${x.views}x` : x.opened ? " · opened" : ""}</span></span>
                <HoldButton size="sm" label="End Access" doneLabel="Ended" icon={UserMinus} ariaLabel={`End access for ${x.email}`}
                  fallbackMessage={`End ${x.email}'s access to ${cred.name} now?`} onConfirm={() => endExternal(x)} />
              </div>
            ))}
            {access?.pending?.map((p) => (
              <div className="cv-person" key={p.id}><span>{p.name} <span className="cv-muted">· asked for {p.duration} · {agoLabel(p.ts)}</span></span><span className="tone-warn">Waiting</span></div>
            ))}
            {cred.access === "shared" && cred.grantUntil && <div className="cv-person"><span>You <span className="cv-muted">· shared access, {timeLeft(cred.grantUntil - now)} left</span></span></div>}
            {!cred.canReveal && !inTrash && (
              <button type="button" className="cv-btn-dark" style={{ marginTop: 10 }} onClick={onRequest}><Send size={14} /> Request Access</button>
            )}
            {cred.canEdit && !inTrash && (
              <div style={{ marginTop: 10 }} data-access-review={cred.accessReviewDue ? "due" : ""}>
                <p className="cv-hint">
                  {cred.accessReviewedAt ? `Access last reviewed ${formatDate(cred.accessReviewedAt)}.` : "Access not reviewed yet."}
                  {cred.accessReviewDue && <span className="tone-warn"> Due for its yearly check - is everyone above still right?</span>}
                  {reviewError && <span className="tone-bad"> {reviewError}</span>}
                </p>
                {cred.accessReviewDue && (
                  <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                    <button type="button" className="cv-btn" disabled={reviewing} onClick={stillRight}><Check size={14} /> {reviewing ? "Saving…" : "Still Right"}</button>
                    <button type="button" className="cv-btn" onClick={onEdit}><Pencil size={14} /> Change</button>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* History */}
          <section className="cv-section">
            <div className="cv-section-title">History</div>
            {allHistory.length === 0 ? <p className="cv-hint">Nothing logged yet.</p> : (
              <div className="cv-history">
                {history.map((e) => (
                  // One entry (12/09/2026): who, with their photo, and what they did as a sentence; when, at the
                  // row's end; what changed, a line each, under it.
                  <div key={e.id} className="cv-hist" data-action={e.action}>
                    <Face email={e.actorEmail || ""} name={e.actor} size={28} />
                    <div className="cv-hist-main">
                      <div className="cv-hist-line">
                        <span className="cv-hist-what"><b>{e.actor}</b> <span style={actionTone(e.action)} title={e.action}>{DID[e.action] || String(e.action || "").toLowerCase()}</span></span>
                        <time title={formatDateTime(e.ts)}>{agoLabel(e.ts)}</time>
                      </div>
                      {Array.isArray(e.detail) && e.detail.map((d, i) => (
                        <div key={i} className="cv-diff">{d.field}: {d.from ? <><s>{d.from}</s> → </> : null}{d.to}</div>
                      ))}
                      {e.ip ? <div className="cv-hist-from" title={e.userAgent || ""}>from {e.ip}</div> : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <Pager page={histPage} pages={histPages} total={allHistory.length} size={10} onPage={setHistPage} compact />
          </section>
          </>)}
        </div>
        {bigOpen && <LargeType text={revealed.secret} name={cred.name} onClose={() => setLarge(false)} />}

        {(cred.canEdit) && (
          <div className="cv-drawer-foot">
            {inTrash ? (<>
              <button type="button" className="cv-btn" onClick={onRestore}><RefreshCw size={14} /> Recover</button>
              <span className="cv-spacer" />
              {waitingOn.length ? (
                <span className="cv-hint" data-purge-waits="">You moved this to the trash, so {waitingOn.map(nameOf).join(" or ")} or an admin confirms the permanent delete.</span>
              ) : (
                <HoldButton size="sm" label="Delete Permanently" doneLabel="Deleted" onConfirm={onPurge}
                  fallbackMessage={`Delete ${cred.name} permanently? This cannot be undone.`} />
              )}
            </>) : (<>
              <button type="button" className="cv-btn" onClick={onEdit}><Pencil size={14} /> Edit</button>
              <span className="cv-spacer" />
              <button type="button" className="cv-btn cv-btn-danger" onClick={onTrash}><Trash2 size={14} /> Move to Trash</button>
            </>)}
          </div>
        )}
    </div>
  );
}

/** The detail as a sheet with its own focus and Escape: from the right on a
 *  computer, full screen on a phone. Escape is left to a popup opened on top
 *  of it (Edit, Share, the code step). */
export default function CredentialSheet(props) {
  const panelRef = useRef(null);
  useDialogFocus(panelRef);
  const { onClose, cred } = props;
  useEscapeLayer(() => onClose());
  usePanelBack(useIsMobile("(max-width: 767px)"), panelRef, onClose);   // full screen there (credvault.css)
  return (
    <>
      <div className="cv-drawer-overlay" onMouseDown={onClose} />
      <aside className="cv-drawer" role="dialog" aria-modal="true" aria-label={cred.name} ref={panelRef} tabIndex={-1} onKeyDown={trapTab}>
        <CredentialDetail {...props} />
      </aside>
    </>
  );
}
