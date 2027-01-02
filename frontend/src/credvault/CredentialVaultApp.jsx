/* Passwords - the screen (Neil, 11/18/2026; plan
   https://claude.ai/artifact/3vdxK7zcuFPeiKkVvKc1xu). The module that was
   Credentials (five tabs of its own in the left menu's Work group) is a
   Dashboard tab beside Notes and Links, and ONE list: a search box, one
   sentence, one row per login (LoginList). What the five tabs held:

     My Logins  - the page itself.
     Personal   - a folded, locked section of the same list (PersonalVault).
     Overview   - its tiles are the sentence above the list and its
                  collections the sentence's phrases; the department table,
                  the bars and Rotates Next are in "..." > Export for an Audit.
     Approvals  - Dashboard > Approvals, where these requests were already
                  listed; Approve asks for the code there (lib/approvalActions).
                  An outside guest has no Dashboard, so `standalone` keeps a
                  Requests sheet for them.
     Activity   - "..." > Activity, a sheet.

   The six filter dropdowns are the search (every word typed is looked for
   across name, username, site, department, location, company, type, tier,
   owner and state); the sorts and Select Several (bulk Move to Trash) are in
   "..."; a login opens as a sheet from the right, never a side pane.

   Nothing about access changed: the API still says per row what the caller
   may do (access / canReveal / canEdit); company secrets arrive only through
   explicit reveal calls behind the SMS / Email code gate (VaultOtpModal), one
   code per window ("Verified until <time>"), and are held in memory for the
   open login only. Deep links arrive as `activeSub` (vaultModel.parseSub)
   from the bell and the header search. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyRound, ShieldCheck, Upload, Trash2, History, Lock, Download, ListChecks, FingerprintPattern } from "lucide-react";
import { api } from "../api";
import { ensureStepUp, isStepUpRequired } from "../stepup/StepUp";
import { dialog } from "../ui/dialog";
import { SkeletonBlocks } from "../components/AsyncState";
import NewButton from "../components/NewButton";
import { useRole } from "../contexts/RoleContext";
import { useNameResolver } from "../lib/useNameResolver";
import { useIsMobile } from "../lib/useIsMobile";
import { copyText } from "../lib/copyText";
import { isTouchScreen } from "../lib/touch";
import { usePeople } from "../tasks/components";
import { VaultOtpModal, DEFAULT_DEPTS } from "./vaultShared";
import {
  parseSub, verifiedLabel, readFavorites, writeFavorites, defaultDept, readDeptPick, writeDeptPick, pickOf, withPick, live, readRecents, noteRecent, secondOwners, companyNamesOf, LIST_VIEWS, SORTS, siteOf,
} from "./vaultModel";
import LoginList from "./LoginList";
import MoreMenu from "./MoreMenu";
import { ActivitySheet, RequestsSheet } from "./VaultSheets";
import { exportAudit } from "./auditExport";
import CredentialSheet from "./CredentialDrawer";
import HeadCodeModal from "./HeadCode";
import { CredentialForm, ImportWizard, ShareModal, RequestModal } from "./CredentialForm";
import PersonalVault from "./PersonalVault";
import BulkEditModal from "./BulkEdit";
import SignInCard from "./SignInCard";
import NextTap from "./NextTap";
import ChangePassword from "./ChangePassword";
import GatePasskeys from "./GatePasskeys";
import { passkeysSupported } from "./gatePasskey";
import "./credvault.css";

const CLIP_SECONDS = 30;       // a copied password is wiped from the clipboard after this

// Chrome refuses a clipboard write from a tab that is not focused - after
// Open the site has the focus when the 30 seconds end - so a refused wipe
// waits for Nexus to come back and tries once more (12/01/2026). An iPhone
// takes it only from a tap, so the next tap in Nexus tries too (01/01/2027).
let stopWipe = null;            // a wipe still waiting: the next copy takes its place
function wipeClipboard() {
  const write = () => navigator.clipboard?.writeText("") ?? Promise.resolve();
  Promise.resolve().then(write).catch(() => {
    const again = () => {
      if (document.visibilityState === "hidden") return;
      let tried; try { tried = write(); } catch (e) { tried = Promise.reject(e); }   // at once: a tap counts only while it is handled
      Promise.resolve(tried).then(stop, () => {});
    };
    const stop = () => { window.removeEventListener("focus", again); document.removeEventListener("visibilitychange", again); document.removeEventListener("click", again, true); };
    window.addEventListener("focus", again); document.addEventListener("visibilitychange", again); document.addEventListener("click", again, true);
    stopWipe = stop;
  });
}

export default function CredentialVaultApp({ activeSub, standalone = false }) {
  const { myEmail, can, canAccessModule } = useRole();
  const isAdmin = can("administrator");
  const canWrite = canAccessModule("credvault", "administrator", "editor");
  const nameOf = useNameResolver();
  const people = usePeople();
  const isMobile = useIsMobile("(max-width: 900px)");

  // ── data ────────────────────────────────────────────────────────────────
  const [rawCreds, setCreds] = useState([]);
  // A login opened from the header search (12/11/2026): it copied the username and opened the site;
  // its sign-in card shows here once the list it is in has arrived.
  const credsRef = useRef(null);
  const pendingSignIn = useRef(null);
  const [signIn, setSignIn] = useState(null);              // the sign-in card: { cred, step: "user" | "pass" | "both" }
  const showSignIn = useCallback((list) => {
    const id = pendingSignIn.current;
    if (!id || !list) return;
    pendingSignIn.current = null;
    const c = list.find((x) => x.id === id && !x.deletedAt && x.canReveal);
    if (c) setSignIn({ cred: c, step: "user" });
  }, []);
  const [requests, setRequests] = useState([]);
  const [logs, setLogs] = useState([]);
  const [otp, setOtp] = useState({ verified: false, until: null });
  const [hrDepts, setHrDepts] = useState([]);
  const [orgOpts, setOrgOpts] = useState({ companies: [], departments: [], sites: [], me: null, ready: false });   // Settings > Companies / Locations, for the form and the search
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [credLogs, setCredLogs] = useState(null);           // the open login's own history (GET /logs?credId)

  const refresh = useCallback(async () => {
    const [c, r, l, o] = await Promise.all([api.cvCredentials(), api.cvRequests(), api.cvLogs(), api.cvOtpStatus().catch(() => ({ verified: false }))]);
    setCreds(c || []); setRequests(r || []); setLogs(l || []); setOtp(o || { verified: false });
    credsRef.current = c || []; showSignIn(credsRef.current);
    setLoadError(false);
  }, [showSignIn]);
  // After an action that went through: a list that fails to come back shows
  // the Retry line, never "Could not save" for a save that worked.
  // A refusal with words of its own (Act As: "not available while acting as
  // someone") is shown as it is; anything else is the plain Retry line.
  const loadFailed = useCallback((e) => setLoadError(e?.status === 403 && typeof e?.message === "string" ? e.message : true), []);
  const reload = useCallback(() => { refresh().catch(loadFailed); }, [refresh, loadFailed]);
  useEffect(() => {
    refresh().catch(loadFailed).finally(() => setLoading(false));
    api.getProjectDepartments().then((rows) => setHrDepts((rows || []).map((d) => d.name).filter(Boolean))).catch(() => {});
    api.cvAudienceOptions().then((o) => setOrgOpts({ companies: o?.companies || [], departments: o?.departments || [], sites: o?.sites || [], me: o?.me || null, ready: true }))
      .catch(() => setOrgOpts((o) => ({ ...o, ready: true })));
  }, [refresh, loadFailed]);

  // ── ui state ────────────────────────────────────────────────────────────
  const [view, setView] = useState("all");                 // the sentence's phrase in force, or "trash"
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("name");
  const [selectedId, setSelectedId] = useState(null);
  const [selecting, setSelecting] = useState(false);       // "..." > Select Several
  const [passkeysOpen, setPasskeysOpen] = useState(false);  // "..." > Your Passkeys (12/11/2026)
  const [checked, setChecked] = useState(() => new Set());
  const [favorites, setFavorites] = useState(readFavorites);
  const [recents, setRecents] = useState(readRecents);
  const [done, setDone] = useState("");                    // "<id>:u" | "<id>:p" | "<id>:t" - the button that just copied
  const [clipLeft, setClipLeft] = useState(0);
  const clipTimer = useRef(null);
  const [revealed, setRevealed] = useState(null);          // { id, secret, previousSecret?, prevRotatedAt? }
  const [form, setForm] = useState(null);                  // { cred | null }
  const [importOpen, setImportOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [requestsOpen, setRequestsOpen] = useState(false);
  const [facet, setFacet] = useState(null);                // what is picked (vaultModel picksOf): a department, a company, a value offered under the search
  const opened = useRef(false);                            // the list's opening department has been decided
  const landed = useRef(false);                            // a link brought the person to a phrase or a login - leave the list whole
  const [bulkOpen, setBulkOpen] = useState(false);         // Edit on the ticked logins
  const [personalAdd, setPersonalAdd] = useState(0);       // bumped by "+ New > Personal Login"
  const [personalOpen, setPersonalOpen] = useState(0);     // bumped by a deep link to Personal
  const [shareFor, setShareFor] = useState(null);
  const [changeFor, setChangeFor] = useState(null);         // Change Password (12/11/2026) on this login
  const [requestFor, setRequestFor] = useState(null);
  const [otpGate, setOtpGate] = useState(null);            // { run }
  const [toast, setToast] = useState(null);

  const [now, setNow] = useState(() => Date.now());
  const toastTimer = useRef(null);

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  useEffect(() => { writeFavorites(favorites); }, [favorites]);
  useEffect(() => { setChecked(new Set()); }, [view, selecting]);

  const flash = useCallback((msg, kind = "ok") => {
    setToast({ msg, kind });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  // Deep links: the bell / header search set `activeSub`; a repeat click on the
  // same destination arrives as a window event while the sub does not change.
  // The old tab addresses still land: a collection is a phrase of the
  // sentence, Activity its sheet, Personal its section. "approvals" is
  // Dashboard > Approvals (App sends it there); a guest gets the Requests sheet.
  const applySub = useCallback((sub) => {
    const { tab: t, credId, collection: col, create, signInId } = parseSub(sub);
    if (!t) return;
    if (signInId) { pendingSignIn.current = signInId; showSignIn(credsRef.current); }
    if (t === "activity") setActivityOpen(true);
    if (t === "personal") { setView("personal"); setPersonalOpen((n) => n + 1); }
    if (t === "approvals" && standalone) setRequestsOpen(true);
    if (col) { setQuery(""); setFacet(null); setView(LIST_VIEWS.includes(col) ? col : "all"); }
    if (credId) setSelectedId(credId);
    if (col || credId) landed.current = true;
    if (create && canWrite) setForm({ cred: null });
  }, [canWrite, standalone, showSignIn]);
  useEffect(() => { applySub(activeSub); }, [activeSub, applySub]);
  useEffect(() => {
    const h = (e) => {
      const d = e.detail || {};
      if (d.view === "credvault") applySub(d.sub);
      else if (d.view === "dashboard" && /^passwords:/.test(d.sub || "")) applySub(d.sub.slice("passwords:".length));
    };
    window.addEventListener("nexus:navigate", h);
    return () => window.removeEventListener("nexus:navigate", h);
  }, [applySub]);

  // ── derived ─────────────────────────────────────────────────────────────
  // Each login carries its location's and company's names, so the search, the row and the sheet can use them.
  const creds = useMemo(() => {
    const sites = Object.fromEntries(orgOpts.sites.map((x) => [x.id, x.name]));
    const cos = Object.fromEntries(orgOpts.companies.map((x) => [x.id, x.name]));
    return rawCreds.map((c) => ({ ...c, siteName: c.siteId ? sites[c.siteId] || "" : "", companyName: c.companyId ? cos[c.companyId] || "" : "", companyNames: companyNamesOf(c, cos) }));
  }, [rawCreds, orgOpts.sites, orgOpts.companies]);
  const depts = useMemo(() => {
    const set = new Set(hrDepts.length ? hrDepts : DEFAULT_DEPTS);
    live(creds).forEach((c) => c.dept && set.add(c.dept));
    return [...set];
  }, [creds, hrDepts]);
  // The list opens on the person's own department, or on the last one they
  // picked in this browser (Neil, 12/18/2026: "Yes to all three") - decided once,
  // when the logins and who they are have both arrived. Administrators and
  // Super Administrators open on All Departments.
  useEffect(() => {
    if (opened.current || loading || !orgOpts.ready) return;
    opened.current = true;
    if (landed.current) return;
    const dept = defaultDept(rawCreds, { stored: readDeptPick(myEmail), mine: orgOpts.me?.dept || "", wide: isAdmin });
    if (dept) setFacet((f) => withPick(f, "dept", { value: dept }));
  }, [loading, orgOpts.ready, orgOpts.me, rawCreds, myEmail, isAdmin]);
  // A department picked by the person (the picker, or one offered under the search) is kept for next time.
  const onFacet = useCallback((next) => {
    const was = pickOf(facet, "dept")?.value || "", now = pickOf(next, "dept")?.value || "";
    if (was !== now) writeDeptPick(myEmail, now);
    setFacet(next);
  }, [facet, myEmail]);
  const deptsInUse = useMemo(() => [...new Set(live(creds).map((c) => c.dept).filter(Boolean))].sort(), [creds]);
  const selected = useMemo(() => creds.find((c) => c.id === selectedId) || null, [creds, selectedId]);
  // The open login's history comes by itself, so it is never cut by the
  // newest-500 of everyone's (12/01/2026); it follows every refresh of `logs`.
  useEffect(() => {
    if (!selectedId) { setCredLogs(null); return undefined; }
    let current = true;
    api.cvLogs(selectedId).then((l) => { if (current) setCredLogs(l || []); }).catch(() => {});
    return () => { current = false; };
  }, [selectedId, logs]);
  const verified = otp.verified && otp.until > now;
  const checkedEditable = creds.filter((c) => checked.has(c.id) && c.canEdit && !c.deletedAt);
  const canManage = isAdmin || creds.some((c) => c.canEdit);
  // The audit file covers what the person manages (Pranshu, Oct 29 2026): a
  // Super Administrator every login; an owner, backup owner or department head
  // the ones they manage plus what is shared with them.
  const auditScope = useMemo(() => live(creds).filter((c) => isAdmin || c.canEdit || c.access === "shared" || c.access === "person"), [creds, isAdmin]);
  // Requests for a login I own. Inside Nexus they are decided in Dashboard >
  // Approvals, which never lists my own ask; the count here matches it.
  const waiting = standalone ? requests.length : requests.filter((r) => (r.requestedByEmail || "").toLowerCase() !== (myEmail || "").toLowerCase()).length;
  useEffect(() => {
    if (!clipLeft) return undefined;
    const t = setTimeout(() => setClipLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [clipLeft]);

  // Closing the detail drops the revealed secret with it.
  function closeDetail() { setSelectedId(null); setRevealed(null); }
  function open(id) { setActivityOpen(false); setSelectedId(id); }
  // The clipboard: write, say so on the row, and wipe it after CLIP_SECONDS
  // so a password does not sit there all afternoon (Bitwarden's default).
  // Every copy of a secret goes through here - the sheet's and Personal's too.
  // `source` is the text, or a function that fetches it - called in the tap, so
  // a phone takes the copy. True only when it IS on the clipboard; refused,
  // `NextTap` holds the step that is left. `then` (the log, the words) runs
  // once the copy is real, now or from that tap.
  const [nextTap, setNextTap] = useState(null);
  async function clip(source, key, then, { what = "This", hold = true } = {}) {
    const given = typeof source === "function" ? source() : source;
    const copied = () => { onClip(key); then?.(); };
    if (await copyText(given)) { setNextTap(null); copied(); return true; }
    const text = await given;
    if (text && hold) setNextTap({ words: `${what} is ready to copy.`, text, onCopied: copied });
    return false;
  }
  function onClip(key) {
    setDone(key); setTimeout(() => setDone((d) => (d === key ? "" : d)), 1600);
    clearTimeout(clipTimer.current);
    stopWipe?.(); stopWipe = null;
    setClipLeft(CLIP_SECONDS);
    clipTimer.current = setTimeout(() => { wipeClipboard(); setClipLeft(0); }, CLIP_SECONDS * 1000);
  }
  function used(id) { setRecents(noteRecent(id)); }

  // ── the code gate ───────────────────────────────────────────────────────
  // One verified code opens a window (Settings > Security); inside it every
  // reveal / share / approve runs straight away. The window is checked at
  // click time, and an action the API still refuses with vault_otp_required
  // re-opens the gate with the same action instead of a toast.
  // `skip`: a login of my own department opens without the code (homeDept,
  // 11/13/2026); if the server still asks, the catch below opens the gate.
  function gated(run, skip = false) {
    const wrapped = () => run().catch(async (e) => {
      if (e?.detail?.code === "vault_otp_required") { setOtp({ verified: false, until: null }); setOtpGate({ run: wrapped }); return; }
      // Critical + Settings > Security step-up (Oct 29 2026): run the Entra
      // challenge, then the same action again.
      if (isStepUpRequired(e)) { const r = await ensureStepUp(); if (r.ok) return wrapped(); if (!r.cancelled) flash("Verification did not complete.", "info"); return; }
      throw e;
    });
    if (skip || (otp.verified && otp.until > Date.now())) return wrapped();
    setOtpGate({ run: wrapped });
    return undefined;
  }
  async function afterOtp() {
    const g = otpGate; setOtpGate(null);
    api.cvOtpStatus().then(setOtp).catch(() => {});
    if (g) await g.run();
  }

  // ── actions ─────────────────────────────────────────────────────────────
  const otpError = (e) => e?.detail?.code === "vault_otp_required" || isStepUpRequired(e);
  async function reveal(c) {
    try {
      const res = await api.cvReveal(c.id);
      setRevealed({ id: c.id, ...res });
      api.cvLogs().then(setLogs).catch(() => {});
    } catch (e) { if (otpError(e)) throw e; flash(e?.message || "Could not reveal.", "info"); }
  }
  function copiedSecret(c) { used(c.id); api.cvCopied(c.id).then(() => api.cvLogs().then(setLogs)).catch(() => {}); flash("Password copied. This was logged."); }
  function copyUser(c) { clip(c.username, `${c.id}:u`, null, { what: "The username" }); used(c.id); }
  // Copy Password from the row: reveal (behind the code gate), copy, log - the
  // password is never shown and never kept.
  function copyPassword(c) {
    gated(async () => {
      try { await clip(() => api.cvReveal(c.id).then((res) => res.secret), `${c.id}:p`, () => copiedSecret(c), { what: `The password for ${c.name}` }); }
      catch (e) { if (otpError(e)) throw e; flash(e?.message || "Could not copy.", "info"); }
    }, c.homeDept);
  }
  // Copy Code from the row: the current authenticator code, behind the same gate.
  function copyCode(c) {
    gated(async () => {
      try {
        let until = 0;
        await clip(() => api.cvTotp(c.id).then((r) => { until = Date.now() + r.left * 1000; return r.code; }), `${c.id}:t`,
          () => { used(c.id); const left = Math.round((until - Date.now()) / 1000); flash(left > 0 ? `Code copied - good for ${left}s.` : "Code copied - it has changed since, copy it again."); }, { what: `The code for ${c.name}` });
      }
      catch (e) { if (otpError(e)) throw e; flash(e?.message || "Could not get the code.", "info"); }
    }, c.homeDept);
  }
  // Open walks you through signing in (Neil, 12/11/2026, SignInCard): the
  // USERNAME is copied first - sites ask for it first and it needs no code -
  // the site opens, and the card stays on this tab with Copy Password (Enter
  // when you come back). A login with no username copies its password at
  // Open behind the code step, as before. (The clipboard cannot be written
  // once the new tab takes focus, so each copy comes before the open.)

  function openSite(c) {
    const hasUser = !!c.username && c.username !== "-";
    if (hasUser) {
      const copied = clip(c.username, `${c.id}:u`, null, { hold: false }); used(c.id);
      window.open(c.url, "_blank", "noopener,noreferrer");
      setSignIn({ cred: c, step: "user" });
      copied.then((ok) => { if (!ok) setSignIn((s) => (s && s.cred.id === c.id ? { ...s, userMissed: true } : s)); });
      return;
    }
    gated(async () => {
      try {
        await clip(() => api.cvReveal(c.id).then((res) => res.secret), `${c.id}:p`, () => {
          used(c.id); api.cvCopied(c.id).then(() => api.cvLogs().then(setLogs)).catch(() => {});
          const card = () => setSignIn({ cred: c, step: "both" });
          // A phone opens no tab once the answer has been waited for: a link of its own does.
          if (isTouchScreen()) { setNextTap({ words: "Password copied. Open the site and paste it.", url: c.url, site: siteOf(c.url), onOpen: card }); return; }
          window.open(c.url, "_blank", "noopener,noreferrer");
          card();
        }, { what: `The password for ${c.name}` });
      } catch (e) { if (otpError(e)) throw e; flash(e?.message || "Could not open.", "info"); }
    }, c.homeDept);
  }
  // The card's Copy Password: the row's own gated, logged copy; the card moves on once it went through.
  function signInPassword() {
    const c = signIn?.cred;
    if (!c) return;
    gated(async () => {
      try {
        await clip(() => api.cvReveal(c.id).then((res) => res.secret), `${c.id}:p`, () => {
          used(c.id); api.cvCopied(c.id).then(() => api.cvLogs().then(setLogs)).catch(() => {});
          setSignIn((s) => (s && s.cred.id === c.id ? { ...s, step: "pass" } : s));
        }, { what: `The password for ${c.name}` });
      } catch (e) { if (otpError(e)) throw e; flash(e?.message || "Could not copy.", "info"); }
    }, c.homeDept);
  }

  // The department head's code (11/13/2026): a change the server answers with
  // head_code_required opens the code card; once it is confirmed the same
  // change runs again. Cancel rejects, so the form / button keeps its state.
  const [headGate, setHeadGate] = useState(null);
  function withHead(run, action) {
    return run().catch((e) => {
      if (e?.detail?.code !== "head_code_required") throw e;
      return new Promise((resolve, reject) => setHeadGate({
        scopes: e.detail.scopes || [], action,
        done: () => { setHeadGate(null); withHead(run, action).then(resolve, reject); },
        cancel: () => { setHeadGate(null); reject(new Error("Not saved - it waits for the department head's code.")); },
      }));
    });
  }
  async function saveCredential(f) {
    if (form?.cred) {
      await withHead(() => api.cvUpdate(form.cred.id, f), `change ${f.name}`);
      if (f.owner && f.owner !== form.cred.owner) await withHead(() => api.cvTransfer(form.cred.id, f.owner), `hand ${f.name} to a new owner`);
      flash(`${f.name} updated.`);
    } else {
      const res = await withHead(() => api.cvCreate(f), `add ${f.name}`);
      if (f.owner && f.owner !== myEmail) await withHead(() => api.cvTransfer(res.id, f.owner), `hand ${f.name} to a new owner`);
      flash(`${f.name} added.`);
      setSelectedId(res.id);
    }
    setForm(null); setRevealed(null);
    reload();
  }
  // The wizard shows the result itself and closes on Done; this only sends
  // the rows and refreshes the list behind it.
  async function importRows(list) {
    const res = await withHead(() => api.cvImport(list), `import ${list.length} login${list.length === 1 ? "" : "s"}`);
    refresh().catch(() => {});
    return res;
  }
  async function trash(c) {
    const second = secondOwners(c, myEmail);
    const ok = await dialog.confirm(`Move ${c.name} to the trash? It can be recovered from there.${second.length ? ` To delete it for good, ${second.map(nameOf).join(" or ")} or an admin confirms - not you.` : ""}`, { title: "Move to Trash", confirmText: "Move to Trash", danger: true });
    if (!ok) return;
    try { await withHead(() => api.cvDelete(c.id), `move ${c.name} to the trash`); closeDetail(); reload(); flash(`${c.name} moved to the trash.`); } catch (e) { flash(e?.message || "Could not remove.", "info"); }
  }
  async function trashChecked() {
    const n = checkedEditable.length;
    if (!n) return;
    const ok = await dialog.confirm(`Move ${n} login${n === 1 ? "" : "s"} to the trash? They can be recovered from there.`, { title: "Move to Trash", confirmText: "Move to Trash", danger: true });
    if (!ok) return;
    try { await withHead(() => api.cvBulkDelete(checkedEditable.map((c) => c.id)), `move ${n} logins to the trash`); setChecked(new Set()); setSelecting(false); reload(); flash(`${n} moved to the trash.`); } catch (e) { flash(e?.message || "Could not remove.", "info"); }
  }
  // Edit on the ticked logins (BulkEdit): a refusal throws, so the sheet stays open and says why.
  async function saveBulk(patch) {
    const n = checkedEditable.length;
    const res = await withHead(() => api.cvBulkUpdate({ ids: checkedEditable.map((c) => c.id), ...patch }), `change ${n} login${n === 1 ? "" : "s"}`);
    setBulkOpen(false); setChecked(new Set()); setSelecting(false); reload();
    flash(res?.updated === n ? `${n} login${n === 1 ? "" : "s"} updated.` : `${res?.updated || 0} of ${n} updated - the rest already matched.`);
  }
  // Change Password (12/11/2026): the new password only, through the head's code like any edit;
  // a refusal throws, so the sheet stays open with the reason and the password it made.
  async function changePassword(c, secret) {
    await withHead(() => api.cvChangePassword(c.id, secret), `change the password for ${c.name}`);
    setRevealed(null);
    flash(`${c.name}: new password saved. The old one is kept as Previous.`);
    reload();
  }
  async function restore(c) {
    try { await withHead(() => api.cvRestore(c.id), `recover ${c.name}`); reload(); flash(`${c.name} recovered.`); } catch (e) { flash(e?.message || "Could not recover.", "info"); }
  }
  // Held on the drawer's Delete Permanently (Neil, Oct 30 2026): no dialog;
  // a refusal throws so the button rewinds with the reason.
  async function purge(c) {
    try { await withHead(() => api.cvPurge(c.id), `delete ${c.name} for good`); } catch (e) { throw new Error(e?.message || "Could not delete.", { cause: e }); }
    closeDetail(); reload(); flash(`${c.name} deleted permanently.`, "info");
  }
  // The Share sheet stays open until the share went through (12/01/2026: a
  // refusal used to lose everything picked).
  async function share(c, body) {
    await gated(async () => {
      try {
        const r = await withHead(() => api.cvShare(c.id, body), `share ${c.name}`);
        setShareFor(null);
        reload();
        const total = (r?.granted || 0) + (r?.external || 0);
        const who = body.recipients.length === 1 && !body.departments.length && !(body.externals || []).length ? nameOf(body.recipients[0]) : `${total} ${total === 1 ? "person" : "people"}`;
        flash(`${c.name} shared with ${who} ${body.durationLabel.startsWith("Until") ? body.durationLabel.toLowerCase() : `for ${body.durationLabel.toLowerCase()}`}.${r?.external ? ` ${r.external} outside Nexus got an email link.` : ""}`);
        if (r?.devLinks?.length) console.info("[credvault] local test links (no email here):", r.devLinks);
      } catch (e) { if (otpError(e)) throw e; flash(e?.message || "Could not share.", "info"); }
    });
  }
  async function request(c, ms, label) {
    setRequestFor(null);
    try {
      const res = await api.cvRequest(c.id, { durationMs: ms, durationLabel: label });
      flash(res.pending ? `Your request for ${c.name} is still waiting on ${nameOf(c.owner)}.` : `Asked ${nameOf(c.owner)} for ${c.name}. You will get a bell when they decide.`);
      api.cvLogs().then(setLogs).catch(() => {});
    } catch (e) { flash(e?.message || "Could not send the request.", "info"); }
  }
  function approve(r) {
    gated(async () => {
      try { await api.cvApproveRequest(r.id); reload(); flash(`Approved. ${r.requestedBy} has ${r.duration.toLowerCase()} of access to ${r.cred}.`); }
      catch (e) { if (otpError(e)) throw e; flash(e?.message || "Could not approve.", "info"); }
    });
  }
  async function deny(r) {
    try { await api.cvDenyRequest(r.id); reload(); flash(`Declined ${r.requestedBy}'s request for ${r.cred}.`, "info"); } catch (e) { flash(e?.message || "Could not decline.", "info"); }
  }
  function toggleFavorite(id) { setFavorites((f) => { const n = new Set(f); if (n.has(id)) n.delete(id); else n.add(id); return n; }); }

  function toggleChecked(id) { setChecked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; }); }
  function checkAll(ids, on) { setChecked((s) => { const n = new Set(s); ids.forEach((id) => (on ? n.add(id) : n.delete(id))); return n; }); }
  function openWaiting() {
    if (standalone) { setRequestsOpen(true); return; }
    window.dispatchEvent(new CustomEvent("nexus:navigate", { detail: { view: "dashboard", sub: "approvals:access" } }));
  }
  function pickNew(key) {
    if (key === "cred") setForm({ cred: null });
    else if (key === "import") setImportOpen(true);
    else if (key === "personal") { setView("personal"); setSelecting(false); setPersonalAdd((n) => n + 1); }
  }
  function pickMore(key) {
    if (key === "activity") setActivityOpen(true);
    else if (key === "passkeys") setPasskeysOpen(true);
    else if (key === "trash") { setSelecting(false); setQuery(""); setFacet(null); setView("trash"); }
    // The file opens with what happened this month and last; a summary that fails to load never holds the file back.
    else if (key === "export") api.cvSummary().catch(() => null).then((s) => exportAudit(auditScope, nameOf, s?.months || []));
    else if (key === "select") { if (view === "trash" || view === "personal") setView("all"); setSelecting(true); }
    else if (key.startsWith("sort:")) setSort(key.slice(5));
  }

  if (loading) return <div style={{ padding: "16px 0" }}><SkeletonBlocks count={6} height={52} /></div>;

  const hasTrash = isAdmin || creds.some((c) => c.canEdit || c.deletedAt);
  const newItems = [
    // Each row says "password" in its line (Ankush, 12/08/2026: a bare "Login" read as signing in, not as adding one).
    ...(canWrite ? [{ key: "cred", label: "Company Login", hint: "Add a password your team shares - a site, key or code", Icon: KeyRound }] : []),
    { key: "personal", label: "Personal Login", hint: "Add a password only you can open", Icon: Lock },
    ...(canWrite ? [{ key: "import", label: "Import From a Spreadsheet...", hint: "Add many passwords at once from Excel or CSV", Icon: Upload }] : []),
  ];
  const moreItems = [
    { key: "activity", label: "Activity", hint: "Who opened, copied, shared or changed what", Icon: History },
    ...(hasTrash ? [{ key: "trash", label: "Trash", hint: "Recover a login, or delete it for good", Icon: Trash2 }] : []),
    ...(canManage ? [{ key: "export", label: "Export for an Audit", hint: "Who can open what, health by department, what rotates next, the month's summary - no passwords", Icon: Download }] : []),
    ...(passkeysSupported() ? [{ key: "passkeys", label: "Your Passkeys", hint: "Confirm it's you with a fingerprint or face instead of a code", Icon: FingerprintPattern }] : []),
    ...(creds.some((c) => c.canEdit && !c.deletedAt) ? [{ key: "select", label: "Select Several", hint: "Edit many at once, or move them to the trash", Icon: ListChecks }] : []),
    ...SORTS.map(([k, label], i) => ({ key: `sort:${k}`, label: `Sort by ${label}`, checked: sort === k, sep: i === 0 })),
  ];
  const detailProps = selected && {
    cred: selected, logs: credLogs || logs, myEmail, nameOf, depts: deptsInUse, siteName: selected.siteName || "", done,
    favorite: favorites.has(selected.id), onToggleFavorite: () => toggleFavorite(selected.id),
    revealed: revealed?.id === selected.id ? revealed : null,
    onReveal: () => gated(() => reveal(selected), selected.homeDept), onHide: () => setRevealed(null), onCopiedSecret: () => copiedSecret(selected), onClip: clip,
    onCopyPassword: () => copyPassword(selected), onCopyCode: () => copyCode(selected), onOpenSite: () => openSite(selected),
    onEdit: () => setForm({ cred: selected }), onTrash: () => trash(selected), onRestore: () => restore(selected), onPurge: () => purge(selected),
    onShare: () => setShareFor(selected), onRequest: () => setRequestFor(selected), onChanged: () => refresh().catch(() => {}),
    onLargeType: () => gated(() => reveal(selected), selected.homeDept), onChangePassword: () => setChangeFor(selected),
    onClose: closeDetail,
  };

  return (
    <div className="cv-root">
      {/* A failed load is the line above, never an empty list (12/01/2026). */}
      {loadError && (
        <p className="cv-load-error" role="alert">{typeof loadError === "string" ? loadError : "Could not load your logins."} <button type="button" className="secondary-btn" onClick={() => refresh().catch(loadFailed)}>Retry</button></p>
      )}

      {!(loadError && !creds.length) && <LoginList rows={creds} depts={deptsInUse} favorites={favorites} recents={recents} query={query} onQuery={setQuery}
        // The Personal Vault phrase opens the vault too: one click to the unlock (a passkey, if set up).
        view={view} onView={(v) => { setView(v); if (v === "personal") setPersonalOpen((n) => n + 1); }} sort={sort} onSort={setSort} selectedId={selectedId} now={now} nameOf={nameOf} myEmail={myEmail} done={done} clipLeft={clipLeft}
        verified={verified ? verifiedLabel(otp.until, now) : ""} everyone={isAdmin} waiting={waiting} onWaiting={openWaiting} autoFocus={!isMobile}
        facet={facet} onFacet={onFacet} onNew={canWrite ? () => setForm({ cred: null }) : null}
        selecting={selecting} checked={checked} onCheck={toggleChecked} onCheckAll={checkAll} onEditChecked={() => setBulkOpen(true)} onTrashChecked={trashChecked}
        onDoneSelecting={() => { setChecked(new Set()); setSelecting(false); }}
        onOpen={open} onCopyUser={copyUser} onCopyPassword={copyPassword} onOpenSite={openSite} onCopyCode={copyCode} onRequest={setRequestFor}
        // No page title (Neil, 11/06/2026): the module bar names the place. "+ New"
        // and "..." close the search row - one first row, nothing floating above it.
        actions={<><NewButton title="Add a login" items={newItems} onPick={pickNew} compact={isMobile} /><MoreMenu items={moreItems} onPick={pickMore} /></>}>
        {/* Always mounted, so its unlock window survives a filter and back (one unlock per window, Neil Oct 14 2026). */}
        <PersonalVault myEmail={myEmail} flash={flash} clip={clip} onOpenNext={(r) => setNextTap(r && { words: "Password copied. Open the site and paste it.", url: r.url, site: siteOf(r.url) })} query={query} addSignal={personalAdd} openSignal={personalOpen} />
      </LoginList>}

      {passkeysOpen && <GatePasskeys gated={gated} flash={flash} onClose={() => setPasskeysOpen(false)} />}
      {activityOpen && <ActivitySheet logs={logs} canOpen={(id) => creds.some((c) => c.id === id)} onOpen={open} onClose={() => setActivityOpen(false)} />}
      {requestsOpen && <RequestsSheet requests={requests} depts={deptsInUse} nameOf={nameOf} onApprove={approve} onDeny={deny} onClose={() => setRequestsOpen(false)} />}
      {selected && <CredentialSheet key={selected.id} {...detailProps} />}
      {form && <CredentialForm cred={form.cred} people={people} myEmail={myEmail} nameOf={nameOf} companies={orgOpts.companies} sites={orgOpts.sites} myCompanyId={orgOpts.companies.length === 1 ? orgOpts.companies[0].id : ""} onClose={() => setForm(null)} onSave={saveCredential} />}
      {bulkOpen && checkedEditable.length > 0 && <BulkEditModal creds={checkedEditable} people={people} sites={orgOpts.sites} onClose={() => setBulkOpen(false)} onSave={saveBulk} />}
      {importOpen && <ImportWizard depts={depts} sites={orgOpts.sites} departments={orgOpts.departments} people={people} myEmail={myEmail} existing={creds} nameOf={nameOf} onClose={() => setImportOpen(false)} onImport={importRows} />}
      {headGate && <HeadCodeModal scopes={headGate.scopes} action={headGate.action} onDone={headGate.done} onCancel={headGate.cancel} />}
      {changeFor && <ChangePassword cred={changeFor} clip={clip} onSave={(secret) => changePassword(changeFor, secret)} onClose={() => setChangeFor(null)} />}
      {shareFor && <ShareModal cred={shareFor} people={people.filter((p) => p.email !== myEmail)} nameOf={nameOf} onClose={() => setShareFor(null)} onSubmit={(body) => share(shareFor, body)} />}
      {requestFor && <RequestModal cred={requestFor} nameOf={nameOf} onClose={() => setRequestFor(null)} onSubmit={(ms, label) => request(requestFor, ms, label)} />}
      {otpGate && <VaultOtpModal onClose={() => setOtpGate(null)} onVerified={afterOtp} />}

      {nextTap && <NextTap next={nextTap} onDone={() => setNextTap(null)} onRefused={() => flash("This browser does not allow copying here.", "info")} />}
      {signIn && !nextTap && <SignInCard key={signIn.cred.id} state={signIn} depts={deptsInUse} clipLeft={clipLeft} onCopyPassword={signInPassword}
        onCopyUser={() => clip(signIn.cred.username, `${signIn.cred.id}:u`, () => setSignIn((s) => (s ? { ...s, userMissed: false } : s)), { what: "The username" })} onClose={() => setSignIn(null)} />}
      {toast && <div className={`cv-toast${toast.kind === "info" ? " cv-toast-info" : ""}`} role="status"><ShieldCheck size={15} /> {toast.msg}</div>}
    </div>
  );
}
