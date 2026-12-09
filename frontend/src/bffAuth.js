// BFF (Backend-For-Frontend) cookie-mode client helpers.
//
// When VITE_BFF_MODE=true the app authenticates with an HttpOnly server-side
// SESSION COOKIE instead of an MSAL Bearer token: api.js calls /api/* same-origin
// (the Cloudflare Pages Function proxies to the backend so the cookie is
// first-party), sends no token, and on 401 sends the browser to /api/auth/login.
//
// Default (flag off) = the existing MSAL/Bearer flow, entirely unchanged.
// See docs/BFF-Migration-Plan.md.
import { msalInstance } from './msalInstance';
import { clearOfflineReadCache } from './lib/offline/read';
import { PREVIEW_HOST, startPreviewSignIn, finishPreviewSignIn } from './lib/previewSignIn';

// Cookie mode is decided at RUNTIME by hostname, not a build-time flag. Prod's
// bundle is built in GitHub Actions, which never receives VITE_BFF_MODE, so a
// build-time flag can't reach prod (setting it in the Cloudflare dashboard does
// nothing - that only feeds git-integrated builds like dev). So: the hosted app
// (dev + prod, both under *.nexus.greensglobal.com) is always cookie-mode;
// localhost and any other host stay on the MSAL/dev flow. An explicit
// VITE_BFF_MODE still overrides either way ('true' to force on, 'false' to force
// off as a rollback lever). See docs/BFF-Migration-Plan.md.
const _bffEnv = import.meta.env.VITE_BFF_MODE;
// A hosted Build Mode preview (<build>.greens-nexus-dev.pages.dev, 11/13/2026)
// is cookie-mode too: its /api proxy reaches the dev backend and it signs in
// through the dev site (lib/previewSignIn.js).
const _bffHosted = typeof location !== 'undefined'
  && (/(^|\.)nexus\.greensglobal\.com$/.test(location.hostname || '') || PREVIEW_HOST);
export const BFF_MODE = _bffEnv === 'false' ? false : (_bffEnv === 'true' || _bffHosted);

// Identity resolved from the session at boot (email/role/level/csrf), or null.
let _me = null;
export function bffMe() { return _me; }

/** The readable (non-HttpOnly) CSRF cookie the login set, to echo on mutations. */
export function csrfToken() {
  const m = (typeof document !== 'undefined' ? document.cookie : '').match(/(?:^|;\s*)nx_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

// Set by bffLogout just before navigating away; read by bffLogin. localStorage
// so it is shared across TABS - the whole point (see bffLogin).
const SIGNED_OUT_KEY = 'nexus:signedout';
// Per-TAB flag (sessionStorage): marks the tab that INITIATED the logout, whose
// navigation to /api/auth/logout must never be hijacked. Other tabs don't have
// it and are safe to send to the sign-in screen.
const LOGOUT_TAB_KEY = 'nexus:loggingout';
const SIGNED_OUT_WINDOW_MS = 60_000;

export function clearSignedOutMarker() {
  try { localStorage.removeItem(SIGNED_OUT_KEY); } catch { /* storage blocked */ }
  try { sessionStorage.removeItem(LOGOUT_TAB_KEY); } catch { /* storage blocked */ }
}

function _justSignedOut() {
  try { return Date.now() - Number(localStorage.getItem(SIGNED_OUT_KEY) || 0) < SIGNED_OUT_WINDOW_MS; }
  catch { return false; }
}

function _isLogoutTab() {
  try { return !!sessionStorage.getItem(LOGOUT_TAB_KEY); } catch { return false; }
}

// The instant someone logs out in ANY tab, every OTHER tab goes straight to the
// sign-in screen instead of sitting on a half-dead dashboard whose requests all
// 401 ("Missing or invalid Authorization header" strandings). The storage event
// only fires in tabs that did NOT write the key, so the logout tab's own
// navigation is never disturbed.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === SIGNED_OUT_KEY && e.newValue && BFF_MODE && !_isLogoutTab()) {
      window.location.href = '/';
    }
  });
}

let _redirecting = false;
/** BFF's replacement for MSAL reauth: go to the server-side login, remembering
 *  where we were so the callback returns the user there.
 *
 *  Right after an EXPLICIT logout this must NOT run: any other open Nexus tab
 *  hits a 401 the moment the session dies, lands here, silently re-auths
 *  against the still-live (or half-dead) Microsoft SSO session, and mints a
 *  fresh cookie - resurrecting the user onto the dashboard they just logged
 *  out of. That race is why logout "worked sometimes": it depended on how many
 *  tabs were open. For a minute after logout, 401s route to the sign-in screen
 *  instead; the screen's own button (LoginPage) is explicit and always works. */
export function bffLogin() {
  if (_redirecting) return;
  if (_justSignedOut()) {
    _redirecting = true;   // swallow the repeat 401s that follow either way
    if (_isLogoutTab()) {
      // THIS tab's logout navigation is in motion - navigating anywhere here
      // hijacks it (the single-tab race: a background poll 401s mid-navigation,
      // auto-login wins, silently re-auths, user is back on the dashboard).
      // Do nothing; the logout completes and lands this tab on the sign-in page.
      return;
    }
    // A DIFFERENT tab logged out. This tab is dead weight - show the sign-in
    // screen instead of a stranded dashboard. (Normally the storage listener
    // already did this; this is the fallback for a 401 that raced it.)
    window.location.href = '/';
    return;
  }
  _redirecting = true;
  if (PREVIEW_HOST) { startPreviewSignIn(); return; }
  const next = encodeURIComponent(location.pathname + location.search);
  window.location.href = `/api/auth/login?next=${next}`;
}

/** Full sign-out: submit a FORM to the server logout, which drops the session,
 *  ends the Entra SSO session, and lands back on the app (re-gated to a fresh
 *  login). A form (not fetch) so the browser follows the redirect chain to
 *  Microsoft - a fetch that only cleared the cookie left the SSO session alive,
 *  so /auth/login silently re-authed and bounced the user right back in. A POST
 *  carrying the CSRF secret (12/09/2026): a GET any site could point a browser
 *  at used to sign the person out. */
export async function bffLogout() {
  // The phone's offline read cache goes first, and is waited for (bounded):
  // the navigation below would otherwise cut it off half done (field offline,
  // 11/03/2026). Unsent changes in the outbox stay - they are the person's.
  const csrf = csrfToken();
  await clearOfflineReadCache();
  // Shared PC: wipe EVERYTHING this user cached in the browser before leaving, so
  // the next person to sign in on this machine can never see any of their data,
  // identity, prefs, or tokens. localStorage/sessionStorage are cleared
  // synchronously (removes MSAL accounts/tokens and every module cache); the
  // IndexedDB store is deleted fire-and-forget. The next login also re-purges on a
  // user change, so a session that ended without this (browser closed / crash) is
  // still covered.
  try { localStorage.clear(); } catch { /* storage blocked */ }
  try { sessionStorage.clear(); } catch { /* storage blocked */ }
  try { indexedDB.deleteDatabase('nexus_store'); } catch { /* ignore */ }
  // Re-set the markers the logout handoff itself needs, AFTER the wipe.
  try { sessionStorage.setItem(LOGOUT_TAB_KEY, '1'); } catch { /* storage blocked */ }
  try { localStorage.setItem(SIGNED_OUT_KEY, String(Date.now())); } catch { /* storage blocked */ }
  _postLogout(csrf);
}

function _postLogout(csrf) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = '/api/auth/logout';
  form.style.display = 'none';
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'csrf';
  input.value = csrf;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

/** Remove every browser-cached artifact of a PREVIOUS user - all localStorage and
 *  sessionStorage (module caches, prefs, MSAL accounts/tokens), the IndexedDB
 *  store, and any Cache Storage entries. Used when a DIFFERENT user signs in on a
 *  shared browser than last time, so nothing of the old user survives. */
async function _purgeClientData() {
  await clearOfflineReadCache();
  try { sessionStorage.clear(); } catch { /* blocked */ }
  try { localStorage.clear(); } catch { /* blocked */ }
  try { indexedDB.deleteDatabase('nexus_store'); } catch { /* ignore */ }
  try {
    if (typeof caches !== 'undefined') {
      const ks = await caches.keys();
      await Promise.all(ks.map((k) => caches.delete(k)));
    }
  } catch { /* ignore */ }
}

/** Make msalInstance report a SYNTHETIC account for the session user, so every
 *  part of the app that reads accounts[0] / getActiveAccount() (RoleContext, the
 *  header, people pickers) keeps working unchanged while auth actually rides the
 *  cookie. Same pattern as the dev-login bypass in msalInstance.js. */
function installSyntheticAccount(me) {
  const acct = {
    homeAccountId: 'bff.' + me.email,
    localAccountId: 'bff',
    environment: 'login.microsoftonline.com',
    tenantId: 'bff',
    username: me.email,
    name: me.name || me.email,
    idTokenClaims: { preferred_username: me.email, name: me.name || me.email },
  };
  // The COOKIE session is the source of truth for identity. Only ever expose an
  // MSAL account that belongs to the cookie user - never a real account left in
  // the cache by a PREVIOUS user on a shared PC. Without this, Aarav signing in
  // on Arnav's browser saw Arnav's name/avatar/greeting (accounts[0] returned
  // the stale real account) while the API correctly saw Aarav: a split-brain
  // identity. Filtering to the cookie email makes the synthetic account win when
  // the only real account is someone else's.
  const mine = (me.email || '').toLowerCase();
  const isMine = (a) => a && (a.username || '').toLowerCase() === mine;
  const realAll = msalInstance.getAllAccounts.bind(msalInstance);
  msalInstance.getAllAccounts = () => { const r = realAll().filter(isMine); return r.length ? r : [acct]; };
  const realActive = msalInstance.getActiveAccount.bind(msalInstance);
  msalInstance.getActiveAccount = () => { const a = realActive(); return isMine(a) ? a : acct; };
}

/** Evict any cached MSAL account that belongs to a DIFFERENT user than the cookie
 *  session (a previous user on this shared browser). Belt-and-suspenders on top of
 *  installSyntheticAccount's filter: it also removes the old user's tokens from
 *  this browser so nothing can silently acquire Graph tokens as them. */
async function _evictForeignAccounts(email) {
  try {
    const { msalReady } = await import('./msalInstance');
    await msalReady;
    const mine = (email || '').toLowerCase();
    const foreign = msalInstance.getAllAccounts().filter(a => (a.username || '').toLowerCase() !== mine);
    if (!foreign.length) return;
    for (const a of foreign) {
      try { await msalInstance.clearCache({ account: a }); } catch (_) { /* try the next */ }
    }
    // A stale msalprime marker for the old user is irrelevant; drop this user's so
    // priming their REAL account can run now instead of waiting out the 24h guard.
    try { localStorage.removeItem('nexus:msalprime:' + email); } catch (_) { /* storage blocked */ }
  } catch (_) { /* best-effort */ }
}

/** Get a REAL MSAL account into the cache for the cookie-session user.
 *  1st try: ssoSilent (hidden iframe, invisible). msal-browser v5's iframe
 *  monitor times out in Chrome here even though Entra answers in <1s
 *  (diagnosed live Aug 5), so it can't be the only path.
 *  Fallback: a ONE-TIME top-level loginRedirect with prompt=none - the same
 *  full-page mechanism the pre-BFF login used, immune to iframe issues. With
 *  a live Entra session it bounces out and back in about a second with no UI;
 *  MsalProvider processes the return and caches the account. Guarded so it
 *  can never loop: at most one attempt per user per browser per day, and only
 *  when no real account exists. */
async function _primeMsalAccount(email) {
  try {
    const { msalReady } = await import('./msalInstance');
    await msalReady;
    const { primeGraphSso } = await import('./teamsGraph');
    // Silent iframe path only. The old fallback did a full-page loginRedirect when
    // the iframe failed - which flashed the whole app as a "reload" on the first
    // open of the day. Not worth it: priming only speeds up secondary Graph
    // features (the Teams BOD/EOD post is delivered SERVER-SIDE now, and people
    // pickers have their own fallback). If the silent path can't prime, those
    // features just resolve on demand later - the app never navigates the page.
    await primeGraphSso(email);
  } catch { /* priming is best-effort - never a full-page redirect */ }
}

/** Resolve identity from the session before the app renders. Returns whether to
 *  render: false only when we're redirecting to login (page is navigating away).
 *  On a transient error we still render - the app's own calls will 401-redirect
 *  if we're genuinely unauthenticated, so a backend blip never white-screens. */
// Oct 28 (Charmi, 10/27 call item 21): the full-page "Reconnecting..." stayed
// up until she pressed refresh. A restart of the live API keeps it away for
// 1.5-2 minutes (every worker runs the startup migrations before it serves),
// but this loop gave up after ~23s and each try had no time limit of its own,
// so one hung connection held the spinner for minutes. Now every try is
// capped, the wait between tries tops out at 10s, and a backend that is down
// or restarting is retried until it answers (sooner when the browser comes
// back online or the tab is shown again) - the page comes back on its own.
// `onWaiting(ms)` lets the Reconnecting screen say how long it has waited.
const BOOT_TRY_MS = 10_000;
const BOOT_DELAYS_MS = [0, 800, 1500, 2500, 4000, 6000, 8000];
function _bootPause(ms) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); window.removeEventListener('online', done); document.removeEventListener('visibilitychange', onShow); resolve(); };
    const onShow = () => { if (document.visibilityState === 'visible') done(); };
    const t = setTimeout(done, ms);
    window.addEventListener('online', done);
    document.addEventListener('visibilitychange', onShow);
  });
}

// Field offline (Neil, 11/03/2026; docs/Offline.md): who was signed in on
// this browser last time - email and name only, nothing that signs anyone in
// - so the app shell can open with NO signal and show what the phone kept
// (lib/offline/store.js keys every saved dataset by this person). Cleared by
// sign-out (bffLogout wipes localStorage) and by a 401 at boot. The session
// cookie stays the only proof of identity: every request still needs it, and
// once there is signal a dead session goes to sign-in as before.
// It carries when the session must have expired (the server's idle days,
// counted from this successful boot - the session's own clock can only be
// later); past that the phone opens on the sign-in screen, not on its copy.
const OFFLINE_ME_KEY = 'nexus:offline-me';
const DAY_MS = 24 * 3600 * 1000;
export function _rememberForOffline(me, now = Date.now()) {
  const days = Number(me.sessionIdleDays) > 0 ? Number(me.sessionIdleDays) : 30;
  try { localStorage.setItem(OFFLINE_ME_KEY, JSON.stringify({ email: me.email, name: me.name || '', expiresAt: now + days * DAY_MS })); } catch { /* storage blocked */ }
}
export function _offlineMe(now = Date.now()) {
  try {
    const me = JSON.parse(localStorage.getItem(OFFLINE_ME_KEY) || 'null');
    if (!me || typeof me.email !== 'string' || !me.email) return null;
    if (!(Number(me.expiresAt) > now)) { localStorage.removeItem(OFFLINE_ME_KEY); return null; }
    return { email: me.email, name: me.name || '', offline: true };
  } catch { return null; }
}
// Is there truly no way to the server? The browser says offline, or a plain
// request to this site (the static build stamp - no API, no session) cannot
// get out either. A failed /api call alone is not enough: that can be the
// API restarting behind a working connection (then: keep "Reconnecting").
export async function _cannotReachSite() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 4000);
  try {
    await fetch('/version.json', { cache: 'no-store', signal: controller.signal });
    return false;                                 // the site answers - only the API does not
  } catch (e) {
    return e?.name !== 'AbortError';               // could not leave the phone at all
  } finally { clearTimeout(tid); }
}
function _bootOffline() {
  const me = _offlineMe();
  if (!me) return false;
  _me = me;
  installSyntheticAccount(me);
  return true;
}

export async function bffBootstrap({ onWaiting } = {}) {
  // Retry across a backend blip (deploy/restart) so a TRANSIENT failure never
  // bounces a logged-in user to the sign-in screen. Only a real 401 (genuinely
  // signed out) returns false immediately; 5xx/network keep retrying.
  // With no signal at all the app opens on what this phone kept (above).
  if (typeof navigator !== 'undefined' && navigator.onLine === false && _bootOffline()) return true;
  // A preview just back from the dev site's sign-in trades its code first.
  if (PREVIEW_HOST) await finishPreviewSignIn();
  const started = Date.now();
  for (let i = 0; ; i++) {
    const wait = i < BOOT_DELAYS_MS.length ? BOOT_DELAYS_MS[i] : 10_000;
    if (wait) { onWaiting?.(Date.now() - started); await _bootPause(wait); }
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), BOOT_TRY_MS);
    try {
      const res = await fetch('/api/auth/me', { credentials: 'include', signal: controller.signal });
      if (res.ok) {
        _me = await res.json();
        if (_me && _me.email) {
          // Shared PC: if a DIFFERENT user is signing in than last time on this
          // browser, purge the previous user's cached data/prefs/tokens BEFORE the
          // app reads any of it. Catches sessions that ended without a clean logout
          // (browser closed, crash). First-ever login (no prior) purges nothing.
          try {
            const prev = (localStorage.getItem('nexus:lastEmail') || '').toLowerCase();
            if (prev && prev !== _me.email.toLowerCase()) await _purgeClientData();
          } catch { /* best-effort */ }
          // Remembered for the NEXT sign-in: passed as login_hint so Entra
          // preselects this account instead of showing the picker.
          try { localStorage.setItem('nexus:lastEmail', _me.email); } catch { /* storage blocked */ }
          _rememberForOffline(_me);
          // Signed in successfully - any leftover logout markers are stale.
          clearSignedOutMarker();
          // Shared PC: drop a previous user's cached MSAL account/tokens BEFORE we
          // expose accounts, so the new user never inherits the old identity.
          await _evictForeignAccounts(_me.email);
          installSyntheticAccount(_me);
          // Background: turn the live Entra SSO session into a REAL cached MSAL
          // account so Graph calls - the Teams BOD/EOD post, chat lists - work
          // silently later. Without this, cookie logins have no MSAL cache
          // entry and every Graph call dead-ends. Fire-and-forget: boot never
          // waits on it (it may navigate the page - see _primeMsalAccount).
          if (!PREVIEW_HOST) _primeMsalAccount(_me.email);   // a preview has no Microsoft sign-in of its own
          return true;
        }
        return false;   // 200 but no identity -> treat as anonymous
      }
      if (res.status === 401) {               // genuinely signed out -> login screen
        try { localStorage.removeItem(OFFLINE_ME_KEY); } catch { /* storage blocked */ }
        return false;
      }
      if (res.status === 403) {
        // Signed in to Microsoft fine, but Nexus refused the ACCOUNT (external
        // allowlist, Aug 17: a tenant guest who isn't enrolled/active). Not a
        // transient error - retrying can never fix it. Land on the sign-in
        // screen with the server's explanation instead of a 23s spinner.
        try {
          const d = await res.json();
          sessionStorage.setItem('nexus:access-denied', d?.detail || 'This account does not have Nexus access.');
        } catch { /* body unreadable - the login screen shows a generic notice */ }
        return false;
      }
      // 5xx / other -> backend still coming up, keep retrying
    } catch (e) {
      // Network error or a try that ran out its time -> backend unreachable,
      // keep retrying. When the phone truly cannot reach the site (offline,
      // or not even the static build stamp answers) the app opens on what
      // this phone kept instead - a TypeError alone is not enough.
      if (e?.name !== 'AbortError' && await _cannotReachSite() && _bootOffline()) return true;
    }
    finally { clearTimeout(tid); }
  }
}
