import { msalInstance, msalReady } from './msalInstance';
import { apiTokenRequest, loginRequest } from './authConfig';
import { BFF_MODE, csrfToken, bffLogin } from './bffAuth';
import { rewriteResponseText, restoreRequestBody, fromViewUrl } from './lib/storageView';
import { sessionDead401 } from './lib/session401';
import { waits, afterOpen, isLockAnswer, lockedByServer } from './lib/lockGate';
import { isDevRefusal, markRefused } from './lib/devSite';
import { isActAsEnded, markActAsEnded } from './lib/actAsEnd';
import { noteWrite } from './lib/dialogEdits';
import { clearLedgerKeep, dropAhead, heard, keptReport, noteRead, readAhead, takeAhead, wantsNewer } from './lib/ledgerKeep';

// Recover a dead session app-wide. When even a FORCE-refreshed token still 401s,
// MSAL's silent hidden-iframe renewal is failing - modern browsers block the
// third-party cookies it needs - so the cached token is dead and can't be renewed
// silently. A top-level interactive login is first-party and isn't subject to that
// block. Centralised here so ANY request's 401 can trigger it, not just the role
// fetch. Guarded HARD so it can never redirect-loop: at most once per 60s, and if
// it recurs 3x in 5 min we STOP and fire `nexus:auth-stuck` for the UI to show a
// manual "sign in again" screen. (Step-up is a 403, so it never lands here.)
let _reauthing = false;
function _maybeReauth() {
  if (_reauthing) return;
  // No signal: a redirect to Microsoft could only fail, and the page would be
  // gone. Field offline (11/03/2026) parks the change and sends it after the
  // next sign-in instead (lib/offline/outbox.js).
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  let acct;
  try { acct = msalInstance.getActiveAccount() || msalInstance.getAllAccounts()[0]; } catch { return; }
  if (!acct) return;   // genuinely signed out - the login gate handles that
  const now = Date.now();
  try {
    if (now - Number(sessionStorage.getItem('nexus:reauth-at') || 0) < 60_000) return;
    const win = JSON.parse(sessionStorage.getItem('nexus:reauth-win') || '[]').filter(t => now - t < 5 * 60_000);
    if (win.length >= 2) { window.dispatchEvent(new CustomEvent('nexus:auth-stuck')); return; }
    win.push(now);
    sessionStorage.setItem('nexus:reauth-win', JSON.stringify(win));
    sessionStorage.setItem('nexus:reauth-at', String(now));
  } catch { /* storage blocked - fall through and try once */ }
  _reauthing = true;
  msalInstance.loginRedirect(loginRequest).catch(() => { _reauthing = false; });
}

// BFF cookie mode: all calls go same-origin to /api (the Cloudflare Pages
// Function proxies to the backend, so the session cookie is first-party).
// Default (flag off): the existing MSAL/Bearer flow against VITE_API_BASE.
const BASE = BFF_MODE ? '/api' : (import.meta.env.VITE_API_BASE ?? "http://localhost:8000");

async function getAuthHeader(forceRefresh = false) {
  // BFF mode: identity rides the HttpOnly session cookie - no Bearer token.
  if (BFF_MODE) return {};
  // Wait for MSAL to finish loading its cache before asking for a token.
  // Without this, acquireTokenSilent fails on first render and the request
  // goes out with no Authorization header, causing a 401.
  await msalReady;
  // Prefer the ACTIVE account, not getAllAccounts()[0]: a user signed into more
  // than one Microsoft account (e.g. work + personal) can have the wrong account
  // at [0], whose token the backend rejects with 401. Pin the active account once
  // so every request uses the same identity.
  let account = msalInstance.getActiveAccount() || msalInstance.getAllAccounts()[0];
  // On a cold load the signed-in account can lag msalReady by a moment -
  // handleRedirectPromise is still resolving when the first providers mount and
  // fetch. Firing in that gap sends NO Authorization header, so the request 401s,
  // the caller retries with the token, and it succeeds - but that first-try 401 is
  // logged to the console and looks alarming. Wait briefly for the account so the
  // very first attempt already carries a token. Bounded (~2s); genuinely signed-out
  // users never reach here because the app gates fetches behind AuthenticatedTemplate.
  for (let i = 0; !account && i < 25; i++) {
    await new Promise(r => setTimeout(r, 80));
    account = msalInstance.getActiveAccount() || msalInstance.getAllAccounts()[0];
  }
  if (!account) return {};
  if (!msalInstance.getActiveAccount()) msalInstance.setActiveAccount(account);
  try {
    let result = await msalInstance.acquireTokenSilent({
      ...apiTokenRequest,
      account,
      forceRefresh,
    });
    // MSAL caches the ID and access tokens with SEPARATE lifetimes and decides
    // whether to refresh based on the ACCESS token - so acquireTokenSilent can
    // hand back an ID token that's already expired while its access token is still
    // valid. The Nexus backend authenticates off the ID token (Bearer idToken), so
    // a stale one 401s; the caller's forceRefresh retry then succeeds (the
    // transient 401s that still showed in the console after the account-wait fix).
    // Pre-empt it: if the ID token is at/near expiry, refresh now so the FIRST
    // request already carries a fresh token.
    const exp = result?.idTokenClaims?.exp;
    if (!forceRefresh && typeof exp === 'number' && exp * 1000 < Date.now() + 60_000) {
      result = await msalInstance.acquireTokenSilent({ ...apiTokenRequest, account, forceRefresh: true });
    }
    return { Authorization: `Bearer ${result.idToken}` };
  } catch {
    return {};
  }
}

// Azure App Service on the free/basic tier can take 5-15 seconds to cold-start.
// Network errors (CORS preflight timeout) get 3 attempts with 800ms/1.6s backoff.
// 5xx errors get 4 attempts with 1s/2s/4s exponential backoff - covers warm-up.
const MAX_NET_ATTEMPTS = 3;
const MAX_5XX_ATTEMPTS = 4;
// Each individual fetch is capped at 18s. Without this, a hung backend means
// the browser never resolves the request and the UI appears frozen indefinitely.
// AI endpoints (Claude formats/generates an SOP or course) routinely run longer
// than 18s - they pass a much higher timeout via options.timeoutMs so they don't
// abort with "signal is aborted without reason".
const FETCH_TIMEOUT_MS = 18_000;
const AI_TIMEOUT_MS = 120_000;

// Global health state - broadcast to the rest of the app when the backend goes
// down or comes back so a single reconnecting banner can appear rather than
// every module showing its own error independently.
let _backendDown = false;
let _downCount   = 0;
let _pendingDown = null;          // grace-period timer before the banner is shown
const _healthListeners = new Set();
const DOWN_GRACE_MS = 3500;       // must stay unreachable this long before we alarm
function _emitHealth(down) {
  _backendDown = down;
  _downCount   = down ? _downCount + 1 : 0;
  _healthListeners.forEach(fn => fn(down));
  if (down) _startHealthProbe();
  else {
    _stopHealthProbe();
    // Reads that failed while it was down are asked again (TanStack screens);
    // App.jsx remounts the views opened during the outage.
    _queryClient?.refetchQueries({ predicate: (q) => q.state.status === 'error' });
  }
}
// Oct 28 (Charmi, 10/27 call item 21): the red bar said "Retrying
// automatically" but cleared only when the screen happened to make another
// request, so an idle page kept it up until someone refreshed. While it is
// up, /health (no sign-in, exempt from the rate limit) is asked every 5s; the
// first answer clears it. Not a keep-warm ping: it runs only while the bar
// is showing, and stops the moment Nexus answers.
const HEALTH_PROBE_MS = 5000;
let _healthProbe = null;
function _startHealthProbe() {
  if (_healthProbe || typeof fetch !== 'function') return;
  _healthProbe = setInterval(async () => {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), HEALTH_PROBE_MS - 500);
    try {
      const res = await fetch(`${BASE}/health`, { signal: controller.signal, cache: 'no-store' });
      if (res.ok) _setBackendDown(false);
    } catch { /* still down - try again on the next tick */ } finally { clearTimeout(tid); }
  }, HEALTH_PROBE_MS);
}
function _stopHealthProbe() {
  if (_healthProbe) { clearInterval(_healthProbe); _healthProbe = null; }
}
function _setBackendDown(down) {
  if (down) {
    // Debounce the DOWN transition. Azure cold-starts (5–15s) make a request fail
    // and then recover seconds later; flashing an alarming red banner for a blip
    // that self-heals is worse than the blip. Only show "reconnecting" if we're
    // STILL failing after a grace period - a success in the meantime cancels it.
    if (_backendDown || _pendingDown) return;
    _pendingDown = setTimeout(() => { _pendingDown = null; _emitHealth(true); }, DOWN_GRACE_MS);
    return;
  }
  // Recovered: cancel any pending alarm and hide the banner immediately.
  if (_pendingDown) { clearTimeout(_pendingDown); _pendingDown = null; }
  if (_backendDown) _emitHealth(false);
}
export function onBackendHealth(fn) {
  _healthListeners.add(fn);
  fn(_backendDown); // fire immediately with current state
  return () => _healthListeners.delete(fn);
}
export function isBackendDown() { return _backendDown; }

// ── Act As (Jul 2026) ──────────────────────────────────────────────────────
// While a session is active, every request (not just Act-As-specific ones)
// carries X-Act-As-Session so the backend's get_current_user overlays the
// impersonated employee's identity - the whole app then just works as that
// employee for free (same role/permissions/data everywhere), no per-view
// changes needed. Persisted in sessionStorage so a page refresh doesn't
// silently drop back to the real account mid-session.
const ACT_AS_KEY = 'nexus:act-as-session';
let _actAsSessionId = sessionStorage.getItem(ACT_AS_KEY) || null;

// TanStack Query cache bridge. api.js stays framework-agnostic - main.jsx hands
// it the queryClient so writes and identity switches can invalidate/clear the
// TanStack cache alongside the legacy _getCache, keeping both coherent while
// screens migrate off cachedGet onto query hooks.
let _queryClient = null;
export function setCacheBridge(client) { _queryClient = client; }

export function getActAsSessionId() { return _actAsSessionId; }
export function setActAsSessionId(id) {
  const changed = (_actAsSessionId || null) !== (id || null);
  _actAsSessionId = id;
  if (id) sessionStorage.setItem(ACT_AS_KEY, id);
  else sessionStorage.removeItem(ACT_AS_KEY);
  // Identity just changed - cached GETs (role, directory, pickers) belong to
  // the PREVIOUS identity and must never leak across an Act As boundary.
  // Only when it changed (12/07/2026): RoleContext calls this with null on
  // every ordinary page load, and emptying the cache then threw away answers
  // that were still this person's - the branding read was sent twice on
  // every load, and the head start on the role (lib/warmStart.js) with it.
  if (changed) {
    _getCache.clear();
    clearLedgerKeep();
    _queryClient?.clear();
  }
  // ...nor what the phone keeps for offline (lib/offline/auth.js clears it).
  if (changed && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('nexus:identity-change'));
}
/** Keep Acting: a new session for the SAME person, so nothing kept in the page is anybody else's and nothing is cleared. */
export function renewActAsSessionId(id) {
  _actAsSessionId = id;
  sessionStorage.setItem(ACT_AS_KEY, id);
}
// The server refused a session that is over. One refused under an older session says nothing about the one open now.
function _noteActAsEnd(status, detail, askedAs) {
  if (askedAs && askedAs === _actAsSessionId && isActAsEnded(status, detail)) markActAsEnded(askedAs);
}
function _actAsHeader() {
  return _actAsSessionId ? { 'X-Act-As-Session': _actAsSessionId } : {};
}
// PFS file lock (Charmi, 10/04): a code opens ONE file for THIS tab only, so
// every /pfs call carries the tab's random session id (routers/pfs_access.py).
function _pfsSessionHeader(path) {
  if (!path.startsWith('/pfs')) return {};
  let id;
  try { id = sessionStorage.getItem('nexus:pfs-session') || ''; if (!id) { id = (crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`); sessionStorage.setItem('nexus:pfs-session', id); } } catch { id = 'no-storage'; }
  return { 'X-Pfs-Session': id };
}

// ── Keep-warm: REMOVED (Aug 1, 2026) ─────────────────────────────────────────
// There used to be a /health ping here (boot + every 4 min per tab) papering
// over Azure App Service cold starts. "Always On" is now enabled on BOTH the
// dev and prod App Services, so the platform keeps the process warm and the
// ping was pure waste. If cold starts ever come back, check Always On in the
// Azure portal first - do not resurrect the ping.

// FastAPI 422 returns `detail` as an array of {loc, msg, type}. Passing that to
// new Error() stringifies to "[object Object]", which then surfaces in toasts.
// Flatten it to a readable "field: message" sentence; pass strings through.
function _detailToMessage(detail, status) {
  if (Array.isArray(detail)) {
    const parts = detail.map(d => {
      if (typeof d === 'string') return d;
      const field = Array.isArray(d?.loc) ? d.loc.filter(x => x !== 'body').join('.') : '';
      const msg = d?.msg || d?.message || '';
      return field ? `${field}: ${msg}` : msg;
    }).filter(Boolean);
    if (parts.length) return parts.join('; ');
  } else if (typeof detail === 'string' && detail) {
    return detail;
  } else if (detail && Array.isArray(detail.problems)) {
    // A workflow definition's problems ({problems: [{path, message}]}, Workflows publish / test / restore)
    const parts = detail.problems.map(p => (typeof p === 'string' ? p : p?.message || '')).filter(Boolean);
    return parts.length ? parts.join('; ') : 'Fix the problems shown before continuing';
  } else if (detail && typeof detail === 'object' && detail.message) {
    // Structured error body ({ code, message, ... }) - e.g. the timecard
    // unresolved-exceptions block. Callers can still read err.detail for the rest.
    return detail.message;
  }
  return `API error ${status}`;
}

// Only idempotent methods (GET/HEAD) are safe to auto-retry on timeout/5xx.
// A POST/PATCH/PUT/DELETE that committed server-side but exceeded the 18s abort
// (Azure cold start) or 5xx'd after committing would otherwise be re-sent -
// duplicate checkouts/assignments/notifications (P1-10). No method = GET.
// `noRetry: true` opts ONE call out (Oct 23, Compensation): a long report the
// server already bounds and explains gets one attempt - retrying a 180s read
// three times only made people wait nine minutes in front of empty rows.
function _isRetryable(options) {
  if (options.noRetry) return false;
  const method = (options.method || 'GET').toUpperCase();
  return method === 'GET' || method === 'HEAD';
}

// Accounting report dimension filters -> query string. `dims` is
// { locations, departments, vendor, customer, employee, project, item }, each an
// array of Intacct codes; an empty or missing key adds nothing.
function dimsQuery(dims) {
  if (!dims) return "";
  // `journals` (Neil, 10/02): journal symbols, passed through on every report read.
  return ["locations", "departments", "vendor", "customer", "employee", "project", "item", "journals"]
    .filter((k) => Array.isArray(dims[k]) && dims[k].length)
    .map((k) => `&${k}=${encodeURIComponent(dims[k].join(","))}`)
    .join("");
}

// fetch() itself failed - no answer from the server at all. The raw error says
// "Failed to fetch" (or "signal is aborted..." for our own timeout), which is
// what hundreds of `toast(e.message)` call sites then showed people. Same
// failure, readable words. What callers rely on is kept: still no `.status`
// (lib/punchQueue and bodQueue read that as "outcome unknown"), the original
// `name` ('TypeError', or 'AbortError' for the timeout), and the raw error as
// `cause` for whoever is debugging.
const UNREACHABLE_MESSAGE = "Can't reach Nexus right now. Check your connection and try again.";
function _networkError(err) {
  const out = new Error(UNREACHABLE_MESSAGE, { cause: err });
  if (err?.name) out.name = err.name;
  out.isNetworkError = true;
  return out;
}

// Oct 24 (Neil, 10/23 meeting chat: "sync should be table level and not just
// overall"): a table's own Sync reads past the server's short accounting cache.
// Every GET started while `withFreshReads(fn)` runs - until the promise fn
// returns settles, so a report read in several steps is fresh throughout -
// carries fresh=1; the backend then asks the accounting app again instead of
// answering from its cache. Only Accounting, Leasing (MRI) and PFS reads are
// marked - the same list as the backend's _FRESH_PREFIXES (review 10/24): a
// read another module starts in that moment (Facility Operations takes fresh
// too) keeps its own caches.
let _freshReads = 0;
const FRESH_PREFIXES = ['/accounting', '/leasing', '/pfs'];
const freshScoped = (path) => FRESH_PREFIXES.some((p) => path.startsWith(p));
const asksFresh = (path) => (_freshReads > 0 && freshScoped(path)) || wantsNewer(path);
export function withFreshReads(fn) {
  _freshReads += 1;
  let out;
  try { out = fn(); } catch (e) { _freshReads -= 1; throw e; }
  if (out && typeof out.then === 'function') {
    return Promise.resolve(out).finally(() => { _freshReads -= 1; });
  }
  _freshReads -= 1;
  return out;
}
const freshPath = (path) => (/[?&]fresh=/.test(path) ? path : `${path}${path.includes('?') ? '&' : '?'}fresh=1`);

// Every write tells the popups what it carried (lib/dialogEdits.js), so what is
// saved is no longer asked about when the popup closes.
async function req(path, options = {}, attempt = 1, tokenRefreshed = false) {
  if (attempt > 1 || tokenRefreshed) return send(path, options, attempt, tokenRefreshed);
  if ((options.method || 'GET').toUpperCase() === 'GET') {
    // Accounting opens at once (lib/ledgerKeep.js); a Refresh asks the server.
    if (options.asSelf || asksFresh(path)) return send(path, options, attempt, tokenRefreshed);
    const kept = keptReport(path);
    if (kept !== undefined) return JSON.parse(kept);      // its own copy: a screen may change what it is given
    noteRead(path);
    const sent = takeAhead(path);
    return sent ? sent.catch(() => send(path, options, attempt, tokenRefreshed)) : send(path, options, attempt, tokenRefreshed);
  }
  const landed = noteWrite(path, options.body);
  try {
    const out = await send(path, options, attempt, tokenRefreshed);
    landed();
    return out;
  } catch (e) { landed.failed(); throw e; }
}

async function send(path, options, attempt, tokenRefreshed) {
  // Locked (lib/lockGate.js): it waits for the PIN instead of failing.
  if (waits(path)) return afterOpen(path, () => send(path, options, attempt, tokenRefreshed), { read: _isGet(options) });
  if (attempt === 1 && !tokenRefreshed && (!options.method || options.method === 'GET') && asksFresh(path)) path = freshPath(path);
  const authHeader = await getAuthHeader(tokenRefreshed);
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const _startedAt = Date.now();   // Build Mode's network buffer (onApiRequest, end of file)
  const _askedAs = _actAsSessionId;
  let res;
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), timeoutMs);
    try {
      res = await fetch(`${BASE}${path}`, {
        ...options,
        // Evidence photos travel as viewer URLs inside the app; the server only
        // accepts the canonical storage URL (see lib/storageView.js).
        ...(typeof options.body === 'string' ? { body: restoreRequestBody(options.body) } : {}),
        signal: controller.signal,
        // BFF mode: send the session cookie; double-submit the CSRF token on writes.
        ...(BFF_MODE ? { credentials: 'include' } : {}),
        headers: {
          // FormData bodies set their own multipart boundary - forcing JSON breaks them
          ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
          ...authHeader,
          // asSelf: the signed-in person's own identity even while acting
          // (Switch Person on the Act As bar - components/ActAsBar.jsx).
          ...(options.asSelf ? {} : _actAsHeader()),
          ..._pfsSessionHeader(path),
          ...(BFF_MODE && (options.method || 'GET').toUpperCase() !== 'GET' ? { 'X-CSRF-Token': csrfToken() } : {}),
          ...(options.headers ?? {}),
        },
      });
    } finally {
      clearTimeout(tid);
    }
  } catch (err) {
    // fetch() itself threw - offline, CORS preflight dropped, cold-start, or timeout.
    // Only retry idempotent requests: a mutation may have committed before the abort.
    if (attempt < MAX_NET_ATTEMPTS && _isRetryable(options)) {
      await new Promise(r => setTimeout(r, 800 * attempt));
      return req(path, options, attempt + 1, tokenRefreshed);
    }
    // A no-retry call that ran out its own long timeout says nothing about
    // whether Nexus is up - no "reconnecting" banner for it.
    if (!(options.noRetry && err?.name === 'AbortError')) _setBackendDown(true);
    _emitApiRequest(path, options, 0, _startedAt);
    throw _networkError(err);
  }
  _emitApiRequest(path, options, res.status, _startedAt, _apiBodyWanted(path, res) ? res.clone() : null);
  if (await isLockAnswer(res, path)) { lockedByServer(); return send(path, options, attempt, tokenRefreshed); }   // refused before it ran: safe to send again

  // Only the sign-in check's own 401 is a dead sign-in (lib/session401.js). A
  // route's 401 - "Insufficient permissions", Egnyte refusing its token - is an
  // ordinary refusal: never sent again, never a trip to sign-in.
  const dead = await sessionDead401(res);
  // BFF mode: a 401 means the session cookie is dead/absent -> server-side login
  // (the replacement for MSAL's token-refresh + interactive reauth).
  if (dead && BFF_MODE) {
    // A 401 is usually TRANSIENT, not a dead session: the server's silent token
    // refresh raced this request, or Microsoft blipped for a moment. Retry once
    // (letting that settle) BEFORE the jarring full-page re-login - so a user
    // coming back from lunch isn't bounced through a whole-page sign-in for a
    // momentary hiccup. Only a genuinely dead session (still 401 on retry) redirects.
    if (!tokenRefreshed) {
      await new Promise(r => setTimeout(r, 700));
      return req(path, options, attempt, true);
    }
    bffLogin();
  } else if (dead && !tokenRefreshed) {
    // On 401 (expired token), force-refresh MSAL token and retry once
    return req(path, options, attempt, true);
  } else if (dead && tokenRefreshed) {
    // Still 401 after a forced refresh: the token is dead and silent renewal can't
    // fix it - recover with a guarded top-level interactive login.
    _maybeReauth();
  }
  // Exponential backoff for 5xx - 1s, 2s, 4s - total ~7s before giving up.
  // Covers typical Azure cold-start without burning too many attempts on real errors.
  // Mutations are never retried - a 5xx can arrive after the write committed.
  if (res.status >= 500 && attempt < MAX_5XX_ATTEMPTS && _isRetryable(options)) {
    await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** (attempt - 1), 4000)));
    return req(path, options, attempt + 1, tokenRefreshed);
  }
  if (!res.ok) {
    let detail, body;
    try { body = await res.json(); detail = body?.detail; } catch { /* not JSON */ }
    const err = new Error(_detailToMessage(detail, res.status));
    err.status = res.status;
    err.detail = detail;
    // The dev site's refusal (Neil, 12/18/2026, lib/devSite.js): the app covers
    // itself with components/DevRefused.jsx.
    if (isDevRefusal(res.status, detail)) markRefused();
    _noteActAsEnd(res.status, detail, _askedAs);
    // err.body: a structured detail as is ({problems} from a workflow publish), else the JSON body ({detail})
    err.body = (detail && typeof detail === 'object' && !Array.isArray(detail)) ? detail : body;
    if (res.status >= 500) _setBackendDown(true);
    throw err;
  }

  // Successful response - backend is up
  _setBackendDown(false);
  // Any successful mutation invalidates the whole GET cache: the next read of
  // anything refetches, so cachedGet can never serve a pre-write value to the
  // user who just wrote (other users' writes are bounded by the TTLs below).
  // Same for the TanStack cache - a broad invalidate keeps migrated query hooks
  // coherent; screens tighten this to specific keys as they convert.
  if ((options.method || 'GET').toUpperCase() !== 'GET') {
    _getCache.clear();
    if (path.startsWith('/accounting/access')) clearLedgerKeep(); else dropAhead();
    _queryClient?.invalidateQueries();
    // The sidebar dots and tab counts refresh after any write (lib/useActionCounts.js).
    window.dispatchEvent(new CustomEvent('nexus:data-written'));
  }
  if (res.status === 204) return null;
  // Parse from text so evidence-photo URLs of the private buckets can be
  // rewritten to the authenticated viewer in one pass (lib/storageView.js).
  const text = await res.text();
  if (!text) return null;
  const answer = rewriteResponseText(text);
  if (_isGet(options) && !options.asSelf && _askedAs === _actAsSessionId) heard(path.replace(/[?&]fresh=1$/, ''), res.headers?.get?.('X-Ledger-Version'), answer);
  return JSON.parse(answer);
}
const _isGet = (options) => (options.method || 'GET').toUpperCase() === 'GET';

// Short-lived GET cache + in-flight dedup for reference data that rarely changes
// (allocators, approvers, people directory). Several tabs/modals each fetch these
// on mount, firing the same request many times - slow and wasteful on throttled
// connections. Sharing one promise for a TTL window collapses them into one call.
const _getCache = new Map(); // path → { ts, promise }
function cachedGet(path, ttlMs = 60_000) {
  const hit = _getCache.get(path);
  if (hit && !(_freshReads && freshScoped(path)) && (Date.now() - hit.ts) < ttlMs) return hit.promise;
  const promise = req(path).catch(err => { _getCache.delete(path); throw err; });
  _getCache.set(path, { ts: Date.now(), promise });
  return promise;
}

// Like req(), but for endpoints that return a file (Excel/PDF export) rather
// than JSON - returns the blob plus the filename the server suggested via
// Content-Disposition, so the caller can trigger a download.
async function reqBlob(path, options = {}, attempt = 1, tokenRefreshed = false) {
  if (waits(path)) return afterOpen(path, () => reqBlob(path, options, attempt, tokenRefreshed), { read: false });
  const authHeader = await getAuthHeader(tokenRefreshed);
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const askedAs = _actAsSessionId;
  let res;
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), timeoutMs);
    try {
      res = await fetch(`${BASE}${path}`, {
        ...options,
        signal: controller.signal,
        ...(BFF_MODE ? { credentials: 'include' } : {}),
        headers: { ...authHeader, ..._actAsHeader(), ...(options.headers ?? {}) },
      });
    } finally {
      clearTimeout(tid);
    }
  } catch (err) {
    // Same idempotency rule as req() - don't re-send a mutation that may have run.
    if (attempt < MAX_NET_ATTEMPTS && _isRetryable(options)) {
      await new Promise(r => setTimeout(r, 800 * attempt));
      return reqBlob(path, options, attempt + 1, tokenRefreshed);
    }
    throw _networkError(err);
  }
  if (await isLockAnswer(res, path)) { lockedByServer(); return reqBlob(path, options, attempt, tokenRefreshed); }
  const dead = await sessionDead401(res);   // as in req(): a route's own 401 is not a dead sign-in
  if (dead && BFF_MODE) {
    // Same as req(): absorb a transient 401 with one retry before a full-page re-login.
    if (!tokenRefreshed) {
      await new Promise(r => setTimeout(r, 700));
      return reqBlob(path, options, attempt, true);
    }
    bffLogin();
  } else if (dead && !tokenRefreshed) {
    return reqBlob(path, options, attempt, true);
  } else if (dead && tokenRefreshed) {
    _maybeReauth();
  }
  if (res.status >= 500 && attempt < MAX_5XX_ATTEMPTS && _isRetryable(options)) {
    await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** (attempt - 1), 4000)));
    return reqBlob(path, options, attempt + 1, tokenRefreshed);
  }
  if (!res.ok) {
    let detail;
    try { detail = (await res.json())?.detail; } catch { /* not JSON */ }
    _noteActAsEnd(res.status, detail, askedAs);
    const err = new Error(_detailToMessage(detail, res.status));
    err.status = res.status;
    err.detail = detail;
    throw err;
  }
  const disposition = res.headers.get('content-disposition') || '';
  // filename* (RFC 5987) wins when present - it is the one that survives
  // non-ASCII names; plain filename= is the ASCII fallback beside it.
  const ext = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename="?([^";]+)"?/);
  let filename = 'download';
  if (ext) { try { filename = decodeURIComponent(ext[1]); } catch { filename = ext[1]; } }
  else if (plain) filename = plain[1];
  return { blob: await res.blob(), filename };
}

// '?year=2027' for the holiday calendar routes that answer one year of it.
const yearQs = (year) => (year ? `?year=${encodeURIComponent(year)}` : '');

export const api = {
  // Somebody points at an Accounting tab: what it read last time is asked for now.
  readTabAhead: (tab) => readAhead(tab, (path) => req(path)),

  // Tasks - core (bodies are snake_case; the TasksContext maps to/from camelCase)
  getTasks: () => req("/tasks"),
  // Incremental fetch - {tasks, deletedIds, serverTime}. `since` blank returns
  // everything (no deletions), so this serves both the mount load and every
  // repeated refresh through one path. See TasksContext's sinceRef.
  // part (11/05/2026): a first load as 'recent' then 'older' (tasks completed over 60 days ago).
  getTasksDelta: (since = '', part = '') => req(`/tasks/delta${since ? `?since=${encodeURIComponent(since)}` : part ? `?part=${part}` : ''}`),
  // Header search: tasks, projects, portfolios, teams and people in one call,
  // already scoped to what the caller may see.
  // 20 is the endpoint's cap. Six looked final when 92 subtasks matched.
  searchTaskModule: (q, limit = 20) => req(`/tasks/search?q=${encodeURIComponent(q)}&limit=${limit}`),
  // A person's page: who they are, the work they hold, their projects and teams.
  getPersonProfile: (email) => req(`/tasks/people/${encodeURIComponent(email)}`),
  createTask: (data) => req("/tasks", { method: "POST", body: JSON.stringify(data) }),
  updateTask: (id, data) => req(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  // Title and done-ness of tasks a record link shows (11/07/2026): { tasks: { id: {...} } }, unseen ones left out.
  taskStates: (ids) => req(`/tasks/states?ids=${encodeURIComponent((ids || []).join(","))}`),
  deleteTask: (id) => req(`/tasks/${id}`, { method: "DELETE" }),
  bulkUpdateTasks: (ids, patch) => req("/tasks/bulk", { method: "POST", body: JSON.stringify({ ids, patch }) }),
  // The batch bar's Dates action (Oct 22 2026): { op: shift|set_due|set_start|clear_due,
  // days, skip_weekends, on } - worked out per task on the server. Answers
  // { tasks, changed, skipped, sentForApproval }.
  bulkTaskDates: (ids, dates) => req("/tasks/bulk", { method: "POST", body: JSON.stringify({ ids, dates }) }),
  // Import from CSV / Excel (Oct 22 2026): dry_run returns the per-row report
  // the wizard previews; otherwise it creates. Up to 2,000 rows in one call.
  orderTasks: (positions) => req("/tasks/order", { method: "PUT", body: JSON.stringify({ positions }) }),
  importTasks: (data) => req("/tasks/import", { method: "POST", body: JSON.stringify(data), timeoutMs: 120000 }),
  // Trash (Aug 27): deleteTask above now moves to Trash - it's restorable for
  // 90 days (see task_trash.py) via these three, Manage > Deleted Tasks only.
  // scope="mine" is the Recycle Bin OUTSIDE Manage - what you deleted plus what
  // you were assigned. Omitted = the Manage view, the whole workspace, which
  // the server refuses to anyone below manager.
  // The Recycle Bin proper - tasks AND the containers (projects, portfolios,
  // teams) in one list. Same two scopes: "mine" outside Manage, unscoped
  // (manager-only, whole workspace) inside it.
  // Personal teams: ask a manager to make one real, and the manager's decision.
  requestTeamApproval: (id) => req(`/task-teams/${id}/request-approval`, { method: "POST" }),
  decideTeamApproval: (id, decision) => req(`/task-teams/${id}/approval`, {
    method: "POST", body: JSON.stringify({ decision }),
  }),
  getRecycleBin: (scope) => req(`/task-recycle${scope ? `?scope=${encodeURIComponent(scope)}` : ""}`),
  restoreRecycleItem: (kind, id) => req(`/task-recycle/${kind}/${id}/restore`, { method: "POST" }),
  purgeRecycleItem: (kind, id) => req(`/task-recycle/${kind}/${id}`, { method: "DELETE" }),
  restoreTask: (id) => req(`/tasks/${id}/restore`, { method: "POST" }),
  // Tasks as .xlsx. reqBlob, not a plain link: the endpoint is bearer-
  // authenticated. Blank filter values are dropped so the server sees "no
  // constraint" rather than an empty-string match.
  exportTasksExcel: (filters = {}) => {
    const qs = new URLSearchParams();
    Object.entries(filters).forEach(([k, v]) => {
      if (v !== '' && v !== null && v !== undefined) qs.set(k, v);
    });
    // The server names the file after the export date and runs UTC, which is
    // already the previous day for an evening export in India - so send the
    // browser's own date rather than letting the file be stamped yesterday.
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    qs.set('today', `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
    return reqBlob(`/tasks/export/excel?${qs}`);
  },
  // Task comments / attachments / activity
  getTaskComments: (id) => req(`/tasks/${id}/comments`),
  addTaskComment: (id, data) => req(`/tasks/${id}/comments`, { method: "POST", body: JSON.stringify(data) }),
  editTaskComment: (cid, data) => req(`/tasks/comments/${cid}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskComment: (cid) => req(`/tasks/comments/${cid}`, { method: "DELETE" }),
  // Toggle one emoji reaction on a comment (Oct 2026). Answers with the comment.
  reactTaskComment: (cid, emoji) => req(`/tasks/comments/${cid}/reactions`, { method: "POST", body: JSON.stringify({ emoji }) }),
  // Move a task's dates and push what waits on it (Timeline drag, Oct 2026).
  // Answers { task, moved: [tasks], skipped: [{id, title}] }.
  rescheduleTask: (id, data) => req(`/tasks/${id}/reschedule`, { method: "POST", body: JSON.stringify(data) }),
  // Time entries (Oct 2026): a timer per person plus typed-in minutes, rolled
  // up into the task's actualHours. Writes answer with { entry, task }.
  getTaskTime: (taskId) => req(`/tasks/${taskId}/time`),
  addTaskTime: (taskId, data) => req(`/tasks/${taskId}/time`, { method: "POST", body: JSON.stringify(data) }),
  startTaskTimer: (taskId) => req(`/tasks/${taskId}/time/start`, { method: "POST", body: "{}" }),
  stopTaskTimer: (data = {}) => req("/tasks/time/stop", { method: "POST", body: JSON.stringify(data) }),
  getRunningTaskTimer: () => req("/tasks/time/running"),
  getMyTaskTime: (from = "", to = "") => req(`/tasks/time/mine?from=${from}&to=${to}`),
  // Time on Tasks (Neil, 12/07/2026): by project, billed-to and person.
  getTimeOnTasks: (start = "", end = "") => req(`/tasks/time/report?start=${start}&end=${end}`),
  updateTaskTime: (entryId, data) => req(`/tasks/time/${entryId}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskTime: (entryId) => req(`/tasks/time/${entryId}`, { method: "DELETE" }),
  // Description editor's AI rephrase - returns a suggestion the user accepts or
  // discards; it never writes to the task.
  taskAiRephrase: (data) => req("/task-ai/rephrase", { method: "POST", body: JSON.stringify(data), timeoutMs: 120000 }),
  taskAiStatus: () => req("/task-ai/status"),
  getTaskAttachments: (id) => req(`/tasks/${id}/attachments`),
  // The files of up to 500 tasks in one read (the Files view).
  getTaskAttachmentsOf: (taskIds) => req("/tasks/attachments/list", { method: "POST", body: JSON.stringify({ taskIds }) }),
  addTaskAttachment: (id, data) => req(`/tasks/${id}/attachments`, { method: "POST", body: JSON.stringify(data) }),
  deleteTaskAttachment: (aid) => req(`/tasks/attachments/${aid}`, { method: "DELETE" }),
  // File versions + Egnyte links (Oct 22 2026) - routers/tasks.py.
  getTaskAttachmentVersions: (aid) => req(`/tasks/attachments/${aid}/versions`),
  addTaskAttachmentVersion: (aid, data) => req(`/tasks/attachments/${aid}/versions`, { method: "POST", body: JSON.stringify(data) }),
  deleteTaskAttachmentVersions: (aid) => req(`/tasks/attachments/${aid}/versions`, { method: "DELETE" }),
  addTaskEgnyteLink: (id, data) => req(`/tasks/${id}/egnyte-links`, { method: "POST", body: JSON.stringify(data) }),
  // Web links (Oct 22 2026): {url, name} - kind "link" rows, never fetched by the server.
  addTaskLink: (id, data) => req(`/tasks/${id}/links`, { method: "POST", body: JSON.stringify(data) }),
  updateTaskLink: (aid, data) => req(`/tasks/attachments/${aid}/link`, { method: "PATCH", body: JSON.stringify(data) }),
  ocrImage: (file) => { const fd = new FormData(); fd.append("image", file); return req("/task-ocr", { method: "POST", body: fd, timeoutMs: 60_000 }); },
  getTaskActivity: (id) => req(`/tasks/${id}/activity`),
  // Field history (Oct 22 2026): {items, more}, newest first. `field` = a core
  // key ("status", "dueOn"...), a custom field id, or several comma-joined.
  getTaskHistory: (id, { field = "", limit = 20, offset = 0 } = {}) =>
    req(`/tasks/${id}/history?field=${encodeURIComponent(field)}&limit=${limit}&offset=${offset}`),
  // Checklist inside a task (Oct 2026). Writes answer with the task's fresh
  // checklistTotal / checklistDone so the caller can hand it to the store.
  getTaskChecklist: (taskId) => req(`/tasks/${taskId}/checklist`),
  addTaskChecklistItems: (taskId, data) => req(`/tasks/${taskId}/checklist`, { method: "POST", body: JSON.stringify(data) }),
  updateTaskChecklistItem: (itemId, data) => req(`/tasks/checklist/${itemId}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskChecklistItem: (itemId) => req(`/tasks/checklist/${itemId}`, { method: "DELETE" }),
  reorderTaskChecklist: (taskId, ids) => req(`/tasks/${taskId}/checklist/order`, { method: "PUT", body: JSON.stringify({ ids }) }),
  // Convert to Subtask (Oct 22 2026): {subtask, task} - the line is gone, the subtask made.
  convertTaskChecklistItem: (itemId) => req(`/tasks/checklist/${itemId}/convert`, { method: "POST" }),
  getGlobalTaskActivity: () => req("/tasks/activity"),
  // Due-date negotiation (Sep 24) - the assignee confirms or proposes, the
  // requester answers. Each returns the updated task.
  confirmTaskDue: (id) => req(`/tasks/${id}/due/confirm`, { method: "POST" }),
  proposeTaskDue: (id, dueOn, note = "") => req(`/tasks/${id}/due/propose`, { method: "POST", body: JSON.stringify({ due_on: dueOn, note }) }),
  respondTaskDue: (id, accept, note = "", counterOn = "") => req(`/tasks/${id}/due/respond`, { method: "POST", body: JSON.stringify({ accept, note, counter_on: counterOn }) }),
  withdrawTaskDue: (id) => req(`/tasks/${id}/due/withdraw`, { method: "POST" }),
  // Undo the caller's own just-made due-date move (Oct 22 2026): `at` names its history entry.
  undoTaskDue: (id, at) => req(`/tasks/${id}/due/undo`, { method: "POST", body: JSON.stringify({ at }) }),
  // My Day (Oct 22 2026, routers/task_my_day.py): the person's own list for
  // `day` (their local date, tasks/lib.js todayISO). Each answers with the
  // whole list and its suggestions.
  getMyDay: (day) => req(`/tasks/my-day?day=${encodeURIComponent(day)}`),
  // pick=false: only un-dismiss (Undo of a due-today task's removal).
  addToMyDay: (day, taskId, pick = true) => req("/tasks/my-day/add", { method: "POST", body: JSON.stringify({ day, task_id: taskId, pick }) }),
  removeFromMyDay: (day, taskId) => req("/tasks/my-day/remove", { method: "POST", body: JSON.stringify({ day, task_id: taskId }) }),
  reorderMyDay: (day, taskIds) => req("/tasks/my-day/order", { method: "PUT", body: JSON.stringify({ day, task_ids: taskIds }) }),
  // Left From Last Time (11/13/2026): answer the offer - bring last time's open picks to today, or not.
  carryMyDay: (day, accept) => req("/tasks/my-day/carry", { method: "POST", body: JSON.stringify({ day, accept: !!accept }) }),
  // Keep Private (Oct 23 2026): a subtask private only because of its main
  // task stays private when that task is shared again. Answers the task.
  keepTaskPrivate: (id) => req(`/tasks/${id}/keep-private`, { method: "POST" }),
  // Sections & custom statuses (board columns)
  getTaskSections: () => req("/tasks/meta/sections"),
  createTaskSection: (data) => req("/tasks/meta/sections", { method: "POST", body: JSON.stringify(data) }),
  updateTaskSection: (id, data) => req(`/tasks/meta/sections/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskSection: (id) => req(`/tasks/meta/sections/${id}`, { method: "DELETE" }),
  getTaskCustomStatuses: () => req("/tasks/meta/custom-statuses"),
  createTaskCustomStatus: (data) => req("/tasks/meta/custom-statuses", { method: "POST", body: JSON.stringify(data) }),
  updateTaskCustomStatus: (id, data) => req(`/tasks/meta/custom-statuses/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskCustomStatus: (id) => req(`/tasks/meta/custom-statuses/${id}`, { method: "DELETE" }),
  // Projects / portfolios / departments / member requests
  getTaskProjects: () => req("/task-projects"),
  // A live task list in a note (11/07/2026): source mine | project:<id>, show open | all.
  taskListEmbed: (source, show = "open") => req(`/tasks/embed?source=${encodeURIComponent(source)}&show=${encodeURIComponent(show)}`),
  createTaskProject: (data) => req("/task-projects", { method: "POST", body: JSON.stringify(data) }),
  updateTaskProject: (id, data) => req(`/task-projects/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  // One shared dashboard chart at a time: upsert / remove by id (Oct 2026).
  putTaskProjectChart: (id, chartId, chart) => req(`/task-projects/${id}/shared-charts/${encodeURIComponent(chartId)}`, { method: "PUT", body: JSON.stringify(chart) }),
  deleteTaskProjectChart: (id, chartId) => req(`/task-projects/${id}/shared-charts/${encodeURIComponent(chartId)}`, { method: "DELETE" }),
  // Conditional row colors (Oct 22 2026): the whole ordered list + the rev it was read at (409 = changed since).
  putTaskProjectColorRules: (id, rules, rev) => req(`/task-projects/${id}/color-rules`, { method: "PUT", body: JSON.stringify({ rules, rev }) }),
  deleteTaskProject: (id) => req(`/task-projects/${id}`, { method: "DELETE" }),
  // Follow a project (Oct 22 2026): yourself, or (owners / editors) someone else.
  // Who is on a project, one person at a time (the Share panel).
  setTaskProjectMember: (id, email, role) => req(`/task-projects/${id}/members/${encodeURIComponent(email)}`, { method: "PUT", body: JSON.stringify({ role }) }),
  removeTaskProjectMember: (id, email) => req(`/task-projects/${id}/members/${encodeURIComponent(email)}`, { method: "DELETE" }),
  followTaskProject: (id) => req(`/task-projects/${id}/follow`, { method: "POST" }),
  unfollowTaskProject: (id) => req(`/task-projects/${id}/follow`, { method: "DELETE" }),
  addTaskProjectFollower: (id, email) => req(`/task-projects/${id}/followers`, { method: "POST", body: JSON.stringify({ email }) }),
  removeTaskProjectFollower: (id, email) => req(`/task-projects/${id}/followers/${encodeURIComponent(email)}`, { method: "DELETE" }),
  // Department names only, readable by anyone in the task module (the People
  // module's own listing needs HR access) - see list_project_departments.
  getProjectDepartments: () => req("/task-projects/meta/departments"),
  // Fills team_id on tasks whose project has exactly one team. Dry run by default.
  backfillTaskTeams: (apply) => req(`/task-projects/backfill-teams?apply=${apply ? 'true' : 'false'}`, { method: 'POST', timeoutMs: 120000 }),
  getTaskPortfolios: () => req("/task-portfolios"),
  createTaskPortfolio: (data) => req("/task-portfolios", { method: "POST", body: JSON.stringify(data) }),
  updateTaskPortfolio: (id, data) => req(`/task-portfolios/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskPortfolio: (id) => req(`/task-portfolios/${id}`, { method: "DELETE" }),
  // Batch move: one transaction on the server, because membership lives on both
  // the project and the portfolio and a half-applied move shows a project in a
  // portfolio it has already left.
  // Takes an already-mapped body (TasksContext's toBody), like every other
  // write here - api.js does not know about camelCase field names.
  moveProjectsToPortfolio: (data) => req("/task-portfolios/move-projects", {
    method: "POST", body: JSON.stringify(data),
  }),
  // Bookmarks - a person's own pinned projects (self-scoped server-side).
  getTaskBookmarks: () => req("/task-bookmarks"),
  addTaskBookmark: (projectId) => req("/task-bookmarks", {
    method: "POST", body: JSON.stringify({ project_id: projectId }),
  }),
  removeTaskBookmark: (projectId) => req(`/task-bookmarks/${projectId}`, { method: "DELETE" }),
  getTaskTeams: () => req("/task-teams"),
  createTaskTeam: (data) => req("/task-teams", { method: "POST", body: JSON.stringify(data) }),
  updateTaskTeam: (id, data) => req(`/task-teams/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskTeam: (id) => req(`/task-teams/${id}`, { method: "DELETE" }),
  getTaskMemberRequests: () => req("/task-member-requests"),
  createTaskMemberRequest: (data) => req("/task-member-requests", { method: "POST", body: JSON.stringify(data) }),
  decideTaskMemberRequest: (id, status) => req(`/task-member-requests/${id}/decide`, { method: "POST", body: JSON.stringify({ status }) }),
  // Saved views / automation rules / templates / intake forms / custom fields
  getTaskSavedViews: () => req("/task-saved-views"),
  createTaskSavedView: (data) => req("/task-saved-views", { method: "POST", body: JSON.stringify(data) }),
  deleteTaskSavedView: (id) => req(`/task-saved-views/${id}`, { method: "DELETE" }),
  getTicketViews: () => req("/task-ticket-views"),
  createTicketView: (data) => req("/task-ticket-views", { method: "POST", body: JSON.stringify(data) }),
  deleteTicketView: (id) => req(`/task-ticket-views/${id}`, { method: "DELETE" }),
  getTicketCompanies: () => req("/ticket-companies"),
  getTicketDepartments: () => req("/ticket-departments"),
  // Ticket Manager -> Routing & Escalation: a company's GLOBAL departments
  // (Settings > Company Settings) with the Tickets module's own settings -
  // on/off for intake, escalation head, order (Oct 1, 2026). Add / rename /
  // delete answer 410 now: the list itself is only edited globally.
  // The whole order at once, as dragged in Settings.
  reorderTicketDepartments: (companyId, ids) => req("/ticket-departments/order", { method: "PUT", body: JSON.stringify({ company_id: companyId, ids }) }),
  // Only the departments of the caller's own company - what ticket intake
  // offers now that company is resolved server-side instead of asked for.
  getMyTicketDepartments: () => req("/ticket-departments?mine=true"),
  // Offer this department on Submit a Ticket, or not (Neil, Oct 1, 2026).
  setTicketDepartmentEnabled: (deptId, enabled) => req(`/ticket-departments/${deptId}`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
  // Work-site names for the intake form's Facility / Site questions. Ticket-
  // scoped on purpose - /hr/work-sites needs an HR grant a requester won't have.
  getTicketSites: () => cachedGet("/ticket-sites", 120_000),
  getTaskAutomationRules: () => req("/task-automation-rules"),
  createTaskAutomationRule: (data) => req("/task-automation-rules", { method: "POST", body: JSON.stringify(data) }),
  updateTaskAutomationRule: (id, data) => req(`/task-automation-rules/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskAutomationRule: (id) => req(`/task-automation-rules/${id}`, { method: "DELETE" }),
  // What the rules actually did (task_automation.py run log), newest first. Manager-only.
  getTaskAutomationRuns: (ruleId = "", limit = 50) => req(`/task-automation-runs?rule_id=${encodeURIComponent(ruleId)}&limit=${limit}`),
  getTaskTemplates: () => req("/task-templates"),
  createTaskTemplate: (data) => req("/task-templates", { method: "POST", body: JSON.stringify(data) }),
  deleteTaskTemplate: (id) => req(`/task-templates/${id}`, { method: "DELETE" }),
  // Save as Template / Use (Oct 14 2026) - the server reads the task and its
  // subtasks itself, and builds them back in one go.
  saveTaskAsTemplate: (taskId, data) => req(`/tasks/${taskId}/as-template`, { method: "POST", body: JSON.stringify(data) }),
  useTaskTemplate: (id, data) => req(`/task-templates/${id}/use`, { method: "POST", body: JSON.stringify(data || {}) }),
  // Project templates - a whole project saved as a reusable blueprint. Distinct
  // from the single-task templates above (see models.TaskProjectTemplate).
  // Building a project can mint a hundred rows, so use/duplicate get a longer
  // timeout than the default.
  getTaskProjectTemplates: () => req("/task-project-templates"),
  createTaskProjectTemplate: (data) => req("/task-project-templates", { method: "POST", body: JSON.stringify(data), timeoutMs: 120000 }),
  updateTaskProjectTemplate: (id, data) => req(`/task-project-templates/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskProjectTemplate: (id) => req(`/task-project-templates/${id}`, { method: "DELETE" }),
  useTaskProjectTemplate: (id, data) => req(`/task-project-templates/${id}/use`, { method: "POST", body: JSON.stringify(data || {}), timeoutMs: 120000 }),
  // Refresh a saved template's payload from its source project, in place -
  // keeps the template's name, category, sharing and use count.
  recaptureTaskProjectTemplate: (id, data) => req(`/task-project-templates/${id}/recapture`, { method: "POST", body: JSON.stringify(data || {}), timeoutMs: 120000 }),
  duplicateTaskProject: (id, data) => req(`/task-projects/${id}/duplicate`, { method: "POST", body: JSON.stringify(data || {}), timeoutMs: 120000 }),
  getTaskProjectTemplatePreview: (id, params = {}) => req(`/task-projects/${id}/template-preview?${new URLSearchParams(params)}`),
  getTaskIntakeForms: () => req("/task-intake-forms"),
  createTaskIntakeForm: (data) => req("/task-intake-forms", { method: "POST", body: JSON.stringify(data) }),
  deleteTaskIntakeForm: (id) => req(`/task-intake-forms/${id}`, { method: "DELETE" }),
  getTaskCustomFields: () => req("/task-custom-fields"),
  createTaskCustomField: (data) => req("/task-custom-fields", { method: "POST", body: JSON.stringify(data) }),
  updateTaskCustomField: (id, data) => req(`/task-custom-fields/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskCustomField: (id) => req(`/task-custom-fields/${id}`, { method: "DELETE" }),
  // Past the 409 that lists the formula columns using it (Oct 22 2026).
  deleteTaskCustomFieldForced: (id) => req(`/task-custom-fields/${id}?force=true`, { method: "DELETE" }),
  // Tickets
  getTaskTickets: () => req("/task-tickets"),
  // The requester's own tickets, scoped server-side - the Support page's list.
  // The unscoped call above is the agent queue and carries every ticket in the
  // company, so filtering in the browser would still ship them all.
  getMyTickets: () => req("/task-tickets?mine=true"),
  // [[ record link picker (11/07/2026): tickets the caller may open, by subject or code.
  searchTickets: (q, limit = 6) => req(`/task-tickets/search?q=${encodeURIComponent(q)}&limit=${limit}`),
  createTaskTicket: (data) => req("/task-tickets", { method: "POST", body: JSON.stringify(data) }),
  // Create Task from Ticket (Oct 14 2026): one call, both sides linked -> { task, ticket }.
  createTaskFromTicket: (id) => req(`/task-tickets/${id}/tasks`, { method: "POST" }),
  getTicketSummary: (id) => req(`/task-tickets/${id}/summary`),
  updateTaskTicket: (id, data) => req(`/task-tickets/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskTicket: (id) => req(`/task-tickets/${id}`, { method: "DELETE" }),
  getTicketComments: (id) => req(`/task-tickets/${id}/comments`),
  // The caller opened the ticket: stamps their own seenAt (every ticket row
  // carries it back) and, for the requester, clears the unread dot on
  // Support. Answers { seenAt, requesterSeenAt }; nothing is kept under Act As.
  markTicketSeen: (id) => req(`/task-tickets/${id}/seen`, { method: "POST" }),
  // Beside the ticket: { otherOpen: [{ id, code, subject, status }], yearCount, solvedBefore }.
  getTicketContext: (id) => req(`/task-tickets/${id}/context`),
  // The assign picker: [{ email, open, yours, offUntil }].
  getTicketAssigneeLoad: () => req("/task-tickets/assignees/load"),
  deleteTicketComment: (cid) => req(`/task-tickets/comments/${cid}`, { method: "DELETE" }),
  getTicketAttachments: (id) => req(`/task-tickets/${id}/attachments`),
  addTicketAttachment: (id, data) => req(`/task-tickets/${id}/attachments`, { method: "POST", body: JSON.stringify(data) }),
  deleteTicketAttachment: (aid) => req(`/task-tickets/attachments/${aid}`, { method: "DELETE" }),
  getTicketActivity: (id) => req(`/task-tickets/${id}/activity`),
  addTicketLink: (id, data) => req(`/task-tickets/${id}/links`, { method: "POST", body: JSON.stringify(data) }),
  removeTicketLink: (id, targetId) => req(`/task-tickets/${id}/links/${targetId}`, { method: "DELETE" }),
  escalateTicket: (id) => req(`/task-tickets/${id}/escalate`, { method: "POST" }),
  undoTicketAssign: (id) => req(`/task-tickets/${id}/undo-assign`, { method: "POST" }),
  decideTicketApproval: (id, decision, note) => req(`/task-tickets/${id}/approval`, { method: "POST", body: JSON.stringify({ decision, note }) }),
  // IT Admin routes a parked request to whoever signs it off (backend refuses anyone else).
  requestTicketApproval: (id, approverEmail, note) => req(`/task-tickets/${id}/request-approval`, { method: "POST", body: JSON.stringify({ approver_email: approverEmail, note }) }),
  // Am I on the service desk? Its own endpoint because the desk roster lives in
  // the notify settings, which are manager+ only - an agent who is not a manager
  // could not read their own membership from there.
  getMyTicketAccess: () => req("/task-tickets/my-access"),
  // Ticket Outlook notification workflow - admin settings + delivery log (manager+)
  getTicketNotifySettings: () => req("/task-tickets/notify/settings"),
  updateTicketNotifySettings: (patch) => req("/task-tickets/notify/settings", { method: "PUT", body: JSON.stringify(patch) }),
  getTicketTaxonomySettings: () => req("/task-tickets/taxonomy/settings"),
  updateTicketTaxonomySettings: (patch) => req("/task-tickets/taxonomy/settings", { method: "PUT", body: JSON.stringify(patch) }),
  getTicketNotifyLog: (params = {}) => req(`/task-tickets/notify/log?${new URLSearchParams(params).toString()}`),
  // Desk Access rule (administrators): legacy / explicit - backend/ticket_roles.py.
  getTicketDeskAccess: () => req("/task-tickets/desk-access"),
  updateTicketDeskAccess: (deskAccess) => req("/task-tickets/desk-access", { method: "PUT", body: JSON.stringify({ deskAccess }) }),
  // Task Outlook notification workflow - admin settings + delivery log (manager+)
  getTaskNotifySettings: () => req("/tasks/notify/settings"),
  updateTaskNotifySettings: (patch) => req("/tasks/notify/settings", { method: "PUT", body: JSON.stringify(patch) }),
  getTaskNotifyLog: (params = {}) => req(`/tasks/notify/log?${new URLSearchParams(params).toString()}`),
  // The signed-in person's OWN task email preferences (MyEmailSettings.jsx).
  getMyTaskNotifyPrefs: () => req("/tasks/notify/me"),
  saveMyTaskNotifyPrefs: (prefs) => req("/tasks/notify/me", { method: "PUT", body: JSON.stringify(prefs) }),
  // Daily Briefing (Sep 2026) - admin settings only, Global-Admin gated on the
  // backend (require_administrator, not the lower manager bar ticket/task
  // notify settings use - this flag controls whether every employee starts
  // receiving a daily email).
  getDailyBriefingConfig: () => req("/daily-briefing/config"),
  updateDailyBriefingConfig: (patch) => req("/daily-briefing/config", { method: "PUT", body: JSON.stringify(patch) }),
  getDailyBriefingLog: (params = {}) => req(`/daily-briefing/log?${new URLSearchParams(params).toString()}`),
  // My Briefing page (views/MyBriefing.jsx) - the signed-in person's own briefing.
  getMyBriefing: () => req("/daily-briefing/me"),
  actOnMyBriefing: (payload) => req("/daily-briefing/me/act", { method: "POST", body: JSON.stringify(payload) }),
  // Clears one dedupe row AND immediately sends that employee's briefing
  // right now, bypassing their shift window - a deliberate admin override,
  // not the automatic per-shift trigger. No effect on any other employee or
  // on the normal 15-minute scan schedule. Returns {sentNow, mode, hadContent}.
  forceResendDailyBriefing: (logId) => req(`/daily-briefing/log/${logId}`, { method: "DELETE" }),
  // Weekly Digest (Sep 28) - backend routers/weekly_digest.py; same Global-Admin
  // bar and log/resend shape as the Daily Briefing's.
  getWeeklyDigestConfig: () => req("/weekly-digest/config"),
  updateWeeklyDigestConfig: (patch) => req("/weekly-digest/config", { method: "PUT", body: JSON.stringify(patch) }),
  getWeeklyDigestLog: (params = {}) => req(`/weekly-digest/log?${new URLSearchParams(params).toString()}`),
  forceResendWeeklyDigest: (logId) => req(`/weekly-digest/log/${logId}`, { method: "DELETE" }),
  // Builds one employee's real digest now and mails it only to the test
  // recipients (else the caller), in any mode. Logs nothing.
  sendTestWeeklyDigest: (employeeEmail) =>
    req("/weekly-digest/test-send", { method: "POST", body: JSON.stringify({ employee_email: employeeEmail }) }),
  // Replies mailed back to a task notification (manager+). The drain normally
  // runs itself every minute on the deployed API; this triggers one pass now.
  getTaskInboundLog: (params = {}) => req(`/tasks/inbound/log?${new URLSearchParams(params).toString()}`),
  drainTaskInbox: () => req("/tasks/inbound/drain", { method: "POST" }),
  // Ticket components / categories
  getTicketComponents: () => req("/task-ticket-components"),
  addTicketComponent: (data) => req("/task-ticket-components", { method: "POST", body: JSON.stringify(data) }),
  deleteTicketComponent: (id) => req(`/task-ticket-components/${id}`, { method: "DELETE" }),
  // Module notification bell
  getTaskNotifications: () => req("/task-notifications"),
  markTaskNotificationRead: (id) => req(`/task-notifications/${id}/read`, { method: "POST" }),
  markAllTaskNotificationsRead: () => req("/task-notifications/read-all", { method: "POST" }),
  // Changelog / What's New
  getTaskChangelog: () => req("/task-changelog"),
  createTaskChangelog: (data) => req("/task-changelog", { method: "POST", body: JSON.stringify(data) }),
  updateTaskChangelog: (id, data) => req(`/task-changelog/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteTaskChangelog: (id) => req(`/task-changelog/${id}`, { method: "DELETE" }),
  getTaskChangelogComments: (id) => req(`/task-changelog/${id}/comments`),
  addTaskChangelogComment: (id, data) => req(`/task-changelog/${id}/comments`, { method: "POST", body: JSON.stringify(data) }),
  // Long-running: pulls commits + calls Claude, so it needs the AI timeout (not the 18s default).
  generateTaskChangelog: () => req("/task-changelog/generate", { method: "POST", timeoutMs: 300_000 }),   // Claude may think for a few minutes
  // Red-dot eye icon next to the profile pill: unseen published update since this user's last visit.
  getTaskChangelogUnseen: () => req("/task-changelog/unseen"),
  markTaskChangelogSeen: () => req("/task-changelog/seen", { method: "POST" }),
  // Publish a draft / re-publish an update, publish the review queue, reactions,
  // views and Manage's analytics (Pranshu, Oct 16 2026).
  publishTaskChangelog: (id) => req(`/task-changelog/${id}/publish`, { method: "POST" }),
  publishPendingTaskChangelog: (ids) => req("/task-changelog/publish-pending", { method: "POST", body: JSON.stringify({ ids: ids || null }) }),
  reactTaskChangelog: (id, reaction) => req(`/task-changelog/${id}/reactions`, { method: "POST", body: JSON.stringify({ reaction }) }),
  recordTaskChangelogViews: (ids) => req("/task-changelog/views", { method: "POST", body: JSON.stringify({ ids }) }),
  getTaskChangelogAnalytics: () => req("/task-changelog/analytics"),
  getTaskChangelogEntryAnalytics: (id) => req(`/task-changelog/${id}/analytics`),
  // Follow / digest / RSS, screen hints, feedback, history, bulk, insights
  // (backend routers/changelog_extras.py, Oct 16 2026).
  getTaskChangelogMe: () => req("/task-changelog/me"),
  saveTaskChangelogSubscription: (data) => req("/task-changelog/subscription", { method: "PUT", body: JSON.stringify(data) }),
  getTaskChangelogFeedLink: () => req("/task-changelog/feed-link"),
  rotateTaskChangelogFeedLink: () => req("/task-changelog/feed-link/rotate", { method: "POST" }),
  getTaskChangelogHints: (view) => req(`/task-changelog/hints?view=${encodeURIComponent(view)}`),
  getTaskChangelogFeedback: (id) => req(`/task-changelog/${id}/feedback`),
  sendTaskChangelogFeedback: (id, data) => req(`/task-changelog/${id}/feedback`, { method: "POST", body: JSON.stringify(data) }),
  getTaskChangelogFeedbackList: () => req("/task-changelog-admin/feedback"),
  getTaskChangelogHistory: (id) => req(`/task-changelog/${id}/history`),
  bulkTaskChangelog: (data) => req("/task-changelog-admin/bulk", { method: "POST", body: JSON.stringify(data) }),
  getTaskChangelogAudienceOptions: () => req("/task-changelog-admin/audience-options"),
  getTaskChangelogInsights: () => req("/task-changelog-admin/insights"),
  // What's New after release (Oct 18 2026, routers/changelog_lifecycle.py):
  // request statuses, known issues / rollbacks, tours, live in production.
  getMyChangelogRequests: () => req("/task-changelog/my-requests"),
  raiseChangelogRequest: (data) => req("/task-changelog/requests", { method: "POST", body: JSON.stringify(data) }),
  setChangelogRequestStatus: (id, data) => req(`/task-changelog-admin/requests/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  // A request is a Feature Request ticket (Oct 23 2026): its thread is the ticket's.
  getChangelogRequestComments: (id) => req(`/task-changelog/requests/${encodeURIComponent(id)}/comments`),
  addChangelogRequestComment: (id, body) => req(`/task-changelog/requests/${encodeURIComponent(id)}/comments`, { method: "POST", body: JSON.stringify({ body }) }),
  raiseChangelogIssue: (id, data) => req(`/task-changelog-admin/${encodeURIComponent(id)}/issue`, { method: "POST", body: JSON.stringify(data) }),
  resolveChangelogIssue: (id, data) => req(`/task-changelog-admin/${encodeURIComponent(id)}/issue/resolve`, { method: "POST", body: JSON.stringify(data) }),
  clearChangelogIssue: (id) => req(`/task-changelog-admin/${encodeURIComponent(id)}/issue`, { method: "DELETE" }),
  getChangelogTour: (id) => req(`/task-changelog/${encodeURIComponent(id)}/tour`),
  // Is this the dev API (lib/devSite.js): {dev, copiedAt}. No sign-in needed.
  getHere: () => req('/version'),
  // Dev Testers and Would Have Sent (dev site only, routers/dev_guard.py).
  getDevGuard: (limit = 20) => req(`/dev-guard?limit=${limit}`),
  setDevTesters: (emails) => req('/dev-guard/testers', { method: 'PUT', body: JSON.stringify({ emails }) }),
  finishChangelogTour: (id) => req(`/task-changelog/${encodeURIComponent(id)}/tour-done`, { method: "POST" }),
  checkChangelogProduction: () => req("/task-changelog-admin/check-production", { method: "POST", timeoutMs: 120_000 }),
  // Workday > Reimbursements (Oct 18 2026): file, approve, receipt, HR pays.
  getReimbursements:       ()          => req('/reimbursements'),
  createReimbursement:     (body)      => req('/reimbursements', { method: 'POST', body: JSON.stringify(body) }),
  uploadReimbursementReceipt: (form)   => req('/reimbursements/receipt', { method: 'POST', body: form }),
  decideReimbursement:     (id, body)  => req(`/reimbursements/${id}/decide`, { method: 'POST', body: JSON.stringify(body) }),
  addReimbursementReceipts: (id, body) => req(`/reimbursements/${id}/receipts`, { method: 'POST', body: JSON.stringify(body) }),
  resubmitReimbursement:   (id, body)  => req(`/reimbursements/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  cancelReimbursement:     (id)        => req(`/reimbursements/${id}/cancel`, { method: 'POST' }),
  payReimbursement:        (id, body)  => req(`/reimbursements/${id}/paid`, { method: 'POST', body: JSON.stringify(body) }),
  reimbursementReceiptUrl: (id, i = 0) => req(`/reimbursements/${id}/receipt-url?i=${i}`),
  personReimbursements:    (email)     => req(`/reimbursements/person/${encodeURIComponent(email)}`),
  // Paid leave balances (Oct 19 2026, routers/leave_balances.py).
  leaveMyBalance:      ()           => req('/leave-balances/me'),
  leavePersonBalance:  (email)      => req(`/leave-balances/person/${encodeURIComponent(email)}`),
  leaveAdmin:          (asOf = '')  => req(`/leave-balances/admin${asOf ? `?as_of=${encodeURIComponent(asOf)}` : ''}`),
  // `company` (Oct 23): that company's own start date; `reset` drops it so it follows the organization's.
  leaveSetCutover:     (date, company = '', reset = false) => req('/leave-balances/cutover', { method: 'PUT', body: JSON.stringify({ date, company, reset }) }),
  leaveSavePolicies:   (policies)   => req('/leave-balances/policies', { method: 'PUT', body: JSON.stringify({ policies }) }),
  leaveImport:         (body)       => req('/leave-balances/import', { method: 'POST', body: JSON.stringify(body) }),
  leaveAdjust:         (body)       => req('/leave-balances/adjust', { method: 'POST', body: JSON.stringify(body) }),
  // California vacation 2027 (backend/ca_vacation.py, ca_vacation_flow.py).
  caVacation:          ()           => req('/leave-balances/ca-vacation'),
  caVacationSave:      (policy)     => req('/leave-balances/ca-vacation', { method: 'PUT', body: JSON.stringify(policy) }),
  caVacationReport:    ()           => req('/leave-balances/ca-vacation/report'),
  caVacationExempt:    (body)       => req('/leave-balances/ca-vacation/exempt', { method: 'PUT', body: JSON.stringify(body) }),
  caVacationSchedule:  (body)       => req('/leave-balances/ca-vacation/schedule', { method: 'PUT', body: JSON.stringify(body) }),
  caVacationHours:     (body)       => req('/leave-balances/ca-vacation/hours', { method: 'POST', body: JSON.stringify(body) }),
  caWaiverStart:       (body)       => req('/leave-balances/ca-vacation/waivers', { method: 'POST', body: JSON.stringify(body) }),
  caWaiverDecide:      (id, body)   => req(`/leave-balances/ca-vacation/waivers/${id}`, { method: 'POST', body: JSON.stringify(body) }),
  caVacationPaid:      (email)      => req(`/leave-balances/ca-vacation/payout/${encodeURIComponent(email)}`, { method: 'POST' }),
  leaveAssign:         (email, policyId) => req('/leave-balances/assign', { method: 'PUT', body: JSON.stringify({ email, policy_id: policyId }) }),
  leaveRecalculate:    ()           => req('/leave-balances/recalculate', { method: 'POST' }),
  leaveCompareQuickbooks: (file, name = '') => req('/leave-balances/compare-quickbooks', { method: 'POST', body: JSON.stringify({ file, name }) }),
  // Leave year end (Oct 27 2026, leave_year_end.py): Use It Or Lose It by
  // default, carry options per company; HR previews before it applies.
  changeOrderLimit:         (company = '') => req(`/construction/change-order-limit${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  changeOrderLimitSave:     (body, company = '') => req(`/construction/change-order-limit${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(body) }),
  leaveYearEndSettings:     (company = '') => req(`/leave-balances/year-end/settings${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  leaveYearEndSettingsSave: (body, company = '') => req(`/leave-balances/year-end/settings${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(body) }),
  leaveYearEndPreview:      (company = '', period = 'next') => req(`/leave-balances/year-end/preview?company=${encodeURIComponent(company)}&period=${period}`),
  leaveYearEndApply:        (company = '') => req('/leave-balances/year-end/apply', { method: 'POST', body: JSON.stringify({ company }) }),
  // The weekly New Feature bar (components/FeatureBanner.jsx) and its dismissal.
  getFeatureBanner: () => req('/task-changelog/feature-banner'),
  dismissFeatureBanner: () => req('/task-changelog/feature-banner/dismiss', { method: 'POST' }),
  // What a waiting version brings, by category - the new-version popup's summary.
  getReleasedSince: (since) => req(`/task-changelog/released-since?since=${encodeURIComponent(since || '')}`),

  // Purchase Requests
  getPurchaseRequests: () => req("/purchase-requests"),

  // SOP

  // Asset Management (property portfolio) - whole-workspace load/save.
  getPropertyWorkspace:  ()   => req("/property-assets/workspace"),
  // Tiny {_ts} freshness marker so the background poll skips the full-blob pull
  // when nothing changed (big egress saver).
  getPropertyWorkspaceTs: ()  => req("/property-assets/workspace/ts"),
  // Row saves (Oct 21 2026): { properties: {upsert, delete}, <collection>: {...}, logs: {append} } -> { _ts, conflicts }.
  saveAssetChanges:      (ops) => req("/property-assets/changes", { method: "POST", body: JSON.stringify(ops), timeoutMs: 60_000 }),
  // Per-asset tile numbers: { id: { occupancy, units, percentComplete } } for the assets the caller may see.
  getAssetMetrics:       ()    => req("/property-assets/metrics"),
  // The Company picker (11/03/2026): { companies: [{ id, name, assignable }], canClear }.
  getAssetCompanies:     ()    => cachedGet("/property-assets/companies", 120_000),
  // Find Folder on an asset's Egnyte Folder (11/03/2026): the folders whose name could be
  // the asset's (or `q`'s) - { configured, site, roots, pinned, pinnedFound, match, why, candidates, message }.
  findAssetEgnyteFolders: (id, q = "") => req(`/property-assets/${encodeURIComponent(id)}/egnyte-folders${q ? `?q=${encodeURIComponent(q)}` : ""}`, { timeoutMs: 45_000 }),
  // Plans & Docs from the asset's connected Egnyte folder (11/05/2026) - read only, viewers
  // included: { connected, configured, folder, mayChange, missing?, error?, path, folders, files, webUrl }.
  assetEgnyteFolder: (id, path = "") => req(`/property-assets/${encodeURIComponent(id)}/egnyte/folder${path ? `?path=${encodeURIComponent(path)}` : ""}`, { timeoutMs: 60_000 }),
  assetEgnyteFile: (id, path, inline = false) => reqBlob(`/property-assets/${encodeURIComponent(id)}/egnyte/file?path=${encodeURIComponent(path)}${inline ? "&inline=true" : ""}`, { timeoutMs: 60_000 }),

  // External Links
  getExternalLinks: () => req("/external-links"),
  getExternalLinksMeta: () => req("/external-links/meta"),
  getExternalLinksTaxonomy: () => req("/external-links/taxonomy"),
  createExternalLinkTaxonomy: (kind, name) => req("/external-links/taxonomy", { method: "POST", body: JSON.stringify({ kind, name }) }),
  renameExternalLinkTaxonomy: (id, name) => req(`/external-links/taxonomy/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deleteExternalLinkTaxonomy: (id) => req(`/external-links/taxonomy/${id}`, { method: "DELETE" }),
  previewExternalLink: (url) => req(`/external-links/preview?${new URLSearchParams({ url })}`),
  createExternalLink: (data) => req("/external-links", { method: "POST", body: JSON.stringify(data) }),
  updateExternalLink: (id, data) => req(`/external-links/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteExternalLink: (id) => req(`/external-links/${id}`, { method: "DELETE" }),
  clickExternalLink: (id) => req(`/external-links/${id}/click`, { method: "PATCH" }),
  reorderExternalLinks: (entries) => req("/external-links/reorder", { method: "PATCH", body: JSON.stringify(entries) }),
  importExternalLinks: (rows) => req("/external-links/import", { method: "POST", body: JSON.stringify({ rows }) }),
  getExternalLinksImportTemplate: () => reqBlob("/external-links/import-template"),
  refreshLinkDescription: (id) => req(`/external-links/${id}/refresh-description`, { method: "POST" }),
  refreshAllLinkDescriptions: () => req("/external-links/refresh-descriptions", { method: "POST" }),

  // Personal Links - private, owner-scoped shortcuts (never shared/admin-visible)
  getPersonalLinks: () => req("/personal-links"),
  createPersonalLink: (data) => req("/personal-links", { method: "POST", body: JSON.stringify(data) }),
  updatePersonalLink: (id, data) => req(`/personal-links/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deletePersonalLink: (id) => req(`/personal-links/${id}`, { method: "DELETE" }),
  clickPersonalLink: (id) => req(`/personal-links/${id}/click`, { method: "PATCH" }),
  // Request a Link + link health (11/08/2026)
  createLinkRequest: (data) => req("/external-links/requests", { method: "POST", body: JSON.stringify(data) }),
  getLinkRequests: () => req("/external-links/requests"),
  declineLinkRequest: (id) => req(`/external-links/requests/${id}/decline`, { method: "POST" }),
  markLinkRequestAdded: (id, linkId) => req(`/external-links/requests/${id}`, { method: "PATCH", body: JSON.stringify({ link_id: linkId }) }),
  checkExternalLink: (id) => req(`/external-links/${id}/check`, { method: "POST" }),

  // Link Layout - per-user Links Module personalization (ordering, folders,
  // favorites), backend-persisted so it follows the account across devices
  // rather than living in localStorage. The bare endpoints below always
  // target "the" default Link View (auto-created on first write); pass a
  // view id to target a specific one instead - useLinkLayout.js's editing
  // flow does this while a named view other than the default is active.
  getLinkLayout: (viewId) => req(`/link-layout${viewId ? `?view=${viewId}` : ''}`),
  saveLinkLayout: (body, viewId) => req(`/link-layout${viewId ? `?view=${viewId}` : ''}`, { method: "PUT", body: JSON.stringify(body) }),

  // Link Views - named, saveable External Links arrangements (Aug 14),
  // mirrors the Dashboard's own view CRUD (dashViews/dashCreateView/etc)
  // one screen over: no target/scope/department, every view is personal.
  listLinkViews:   ()             => req('/link-layout/views'),
  createLinkView:  (body)         => req('/link-layout/views', { method: 'POST', body: JSON.stringify(body) }),
  updateLinkView:  (id, body)     => req(`/link-layout/views/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  setDefaultLinkView: (id)        => req(`/link-layout/views/${id}/default`, { method: 'PUT' }),
  deleteLinkView:  (id)           => req(`/link-layout/views/${id}`, { method: 'DELETE' }),

  // Nexus Roles
  getMyRole:    ()                    => cachedGet('/roles/me'),
  // Profile > Date Format (Oct 20 2026) - one of lib/datetime.js DATE_FORMATS.
  saveMyDateFormat: (dateFormat)      => req('/roles/me/date-format', { method: 'PUT', body: JSON.stringify({ date_format: dateFormat }) }),
  getAllRoles:   ()                   => req('/roles'),
  assignRole:   (email, role, by, displayName) => req(`/roles/${encodeURIComponent(email)}`, { method: 'PUT', body: JSON.stringify({ role, assigned_by: by, display_name: displayName || '' }) }),

  // Access Groups
  getGroups:         ()                  => cachedGet('/groups', 30_000),
  createGroup:       (body)              => req('/groups', { method: 'POST', body: JSON.stringify(body) }),
  updateGroup:       (id, body)          => req(`/groups/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteGroup:       (id)                => req(`/groups/${id}`, { method: 'DELETE' }),
  addGroupMembers:   (id, emails)        => req(`/groups/${id}/members`, { method: 'POST', body: JSON.stringify({ emails }) }),
  removeGroupMember: (id, email)         => req(`/groups/${id}/members/${encodeURIComponent(email)}`, { method: 'DELETE' }),
  assignGroupRole:   (id, role, by)      => req(`/groups/${id}/assign-role`, { method: 'POST', body: JSON.stringify({ role, assigned_by: by }) }),

  // External Users (Entra B2B guest allowlist - Roles & Access People tab, Aug 18)
  getExternalUsers:     ()            => req('/external-users'),
  createExternalUser:   (data)        => req('/external-users', { method: 'POST', body: JSON.stringify(data) }),
  updateExternalUser:   (email, data) => req(`/external-users/${encodeURIComponent(email)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  resendExternalInvite: (email)       => req(`/external-users/${encodeURIComponent(email)}/invite`, { method: 'POST' }),
  removeExternalUser:   (email)       => req(`/external-users/${encodeURIComponent(email)}`, { method: 'DELETE' }),
  // Staged release (Neil, Aug 25): test-first external accounts
  externalTestCode:     (email)       => req(`/external-users/${encodeURIComponent(email)}/test-code`, { method: 'POST' }),
  releaseExternalUser:  (email)       => req(`/external-users/${encodeURIComponent(email)}/release`, { method: 'POST' }),

  // Job Roles (Roles & Access redesign) - a job role is a group template with a tier
  getJobRoles:       ()                  => req('/jobroles'),
  createJobRole:     (body)              => req('/jobroles', { method: 'POST', body: JSON.stringify(body) }),
  updateJobRole:     (id, body)          => req(`/jobroles/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  // A role's job description file - a PDF, or a Word file the server converts (Nov 3 2026).
  uploadRoleJdFile:  (id, file)          => { const fd = new FormData(); fd.append('file', file); return req(`/jobroles/${id}/jd-file`, { method: 'POST', body: fd, timeoutMs: 180_000 }); },
  removeRoleJdFile:  (id)                => req(`/jobroles/${id}/jd-file`, { method: 'DELETE' }),
  roleJdFilePdf:     (id)                => reqBlob(`/jobroles/${id}/jd-file`),
  getJdSources:      ()                  => req('/jobroles/jd-sources'),
  copyRoleJd:        (id, fromId)        => req(`/jobroles/${id}/jd-copy`, { method: 'POST', body: JSON.stringify({ from_role_id: fromId }) }),
  deleteJobRole:     (id)                => req(`/jobroles/${id}`, { method: 'DELETE' }),
  assignJobRole:     (id, email, reason) => req(`/jobroles/${id}/assign`, { method: 'POST', body: JSON.stringify({ email, reason }) }),
  unassignJobRole:   (id, email, reason) => req(`/jobroles/${id}/unassign`, { method: 'POST', body: JSON.stringify({ email, reason }) }),
  getEffectiveAccess: (email)            => req(`/jobroles/effective/${encodeURIComponent(email)}`),
  applyJobRoleManager: (id, manager_email) => req(`/jobroles/${id}/apply-manager`, { method: 'POST', body: JSON.stringify({ manager_email }) }),
  // One company's job roles plus the shared ones (Company Settings > Roles).
  getCompanyJobRoles: (companyId)        => req(`/jobroles?company_id=${encodeURIComponent(companyId)}&include_shared=true`),
  // Row-level access scopes (sandbox external users to specific companies)
  getAccessScopes:   (email)             => req(`/access-scopes/${encodeURIComponent(email)}`),
  // Multi-company walls: the master arm switch (admin only)
  getCompanyWalls:   ()                  => req('/access-scopes/config/walls'),
  setCompanyWalls:   (on)                => req('/access-scopes/config/walls', { method: 'PUT', body: JSON.stringify({ on }) }),
  addAccessScope:    (email, body)       => req(`/access-scopes/${encodeURIComponent(email)}`, { method: 'POST', body: JSON.stringify(body) }),
  deleteAccessScope: (email, scopeId)    => req(`/access-scopes/${encodeURIComponent(email)}/${encodeURIComponent(scopeId)}`, { method: 'DELETE' }),

  // Testing module (QA) - dev-only, endpoints 404 unless NEXUS_QA_MODULE is set
  qaEnabled:        ()            => cachedGet('/qa/enabled', 300_000),
  qaCases:          ()            => req('/qa/cases'),
  qaCreateCase:     (body)        => req('/qa/cases', { method: 'POST', body: JSON.stringify(body) }),
  qaUpdateCase:     (id, body)    => req(`/qa/cases/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  qaRuns:           ()            => req('/qa/runs'),
  qaCreateRun:      (name)        => req('/qa/runs', { method: 'POST', body: JSON.stringify({ name }) }),
  qaDeleteRun:      (runId)       => req(`/qa/runs/${runId}`, { method: 'DELETE' }),
  qaRunResults:     (runId)       => req(`/qa/runs/${runId}/results`),
  qaUpsertResult:   (runId, body) => req(`/qa/runs/${runId}/results`, { method: 'POST', body: JSON.stringify(body) }),
  qaActivity:       ()            => req('/qa/activity'),
  qaBugs:           ()            => req('/qa/bug-reports'),
  qaCreateBug:      (body)        => req('/qa/bug-reports', { method: 'POST', body: JSON.stringify(body) }),
  qaUpdateBug:      (id, body)    => req(`/qa/bug-reports/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  qaConvertBug:     (id)          => req(`/qa/bug-reports/${id}/convert`, { method: 'POST', timeoutMs: 60_000 }),
  qaAssignments:    (runId = '')  => req(`/qa/assignments${runId ? `?run_id=${runId}` : ''}`),
  qaAssign:         (body)        => req('/qa/assignments', { method: 'POST', body: JSON.stringify(body) }),
  qaSaveFlow:       (id, flow)    => req(`/qa/cases/${id}/flow`, { method: 'POST', body: JSON.stringify({ flow }) }),
  qaGenerateE2e:    (id)          => req(`/qa/cases/${id}/generate-e2e`, { method: 'POST', timeoutMs: 90_000 }),
  qaExport:         (runId = '')  => reqBlob(`/qa/export${runId ? `?run_id=${runId}` : ''}`, { timeoutMs: 180_000 }),
  qaImport:         (file, runId = '') => { const fd = new FormData(); fd.append('file', file); return req(`/qa/import${runId ? `?run_id=${runId}` : ''}`, { method: 'POST', body: fd, timeoutMs: 180_000 }); },

  // Notifications (cross-device, stored in Supabase)
  pushNotification: (n)             => req('/notifications', { method: 'POST', body: JSON.stringify(n) }),
  getNotifications: ()               => req('/notifications'),
  // A priority notice for one person (managers and above): the yellow bar across the top of their screen.
  sendPriorityNotice: (body)         => req('/notifications', { method: 'POST', body: JSON.stringify({ id: '', type: 'priority', priority: 1, ...body }) }),
  markNotifRead:    (id)             => req(`/notifications/${id}/read`, { method: 'PATCH' }),
  markNotifActioned:(id)             => req(`/notifications/${id}/action`, { method: 'PATCH' }),
  deleteNotif:      (id)             => req(`/notifications/${id}`, { method: 'DELETE' }),
  // Clearing closes (kept 30 days under the bell's Closed list); this brings one back.
  restoreNotif:     (id)             => req(`/notifications/${id}/restore`, { method: 'PATCH' }),
  sendAlert:        (data)           => req('/notifications/send-alert', { method: 'POST', body: JSON.stringify(data) }),

  // Inventory Requests (legacy stack being retired - P2-1). The item/request CRUD
  // wrappers had no remaining callers and were removed; only the allocators list
  // survives (its backend endpoint is kept and it's still used by NotificationBell
  // + the dashboard panels).
  // Legacy /inventory-requests router was retired - the equivalent Nexus-People
  // allocator list now lives on the items router. Kept the name; repointed the URL.
  // cachedGet (Sep 29): the bell re-requested this on every screen switch (~0.8 s each on dev).
  getInventoryAllocators:  ()          => cachedGet('/items/allocators'),

  // Items - new individual-unit system
  getItems:            (params = {})  => req(`/items?${new URLSearchParams(params)}`),
  // Tiny change-digest {items, checkouts} for the fallback poll - lets it re-pull
  // the full catalog only when something actually changed (huge egress saver).
  getItemsSignature:   ()             => req('/items/signature'),
  createItem:          (data)         => req('/items', { method: 'POST', body: JSON.stringify(data) }),
  importItems:         (items)        => req('/items/import', { method: 'POST', body: JSON.stringify({ items }) }),
  updateItem:          (id, data)     => req(`/items/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteItem:          (id)           => req(`/items/${id}`, { method: 'DELETE' }),
  bulkDeleteItems:     (ids)          => req('/items/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  bulkUpdateItems:     (ids, fields)  => req('/items/bulk-update', { method: 'POST', body: JSON.stringify({ ids, fields }) }),
  // Soft-delete recycle bin (Ankush) - deleted items are restorable
  getDeletedItems:     ()             => req('/items/deleted'),
  restoreItem:         (id)           => req(`/items/${id}/restore`, { method: 'POST', body: JSON.stringify({}) }),
  bulkRestoreItems:    (ids)          => req('/items/bulk-restore', { method: 'POST', body: JSON.stringify({ ids }) }),
  // Admin-defined custom fields surfaced in the item Details panel (Ankush)
  getItemCustomFields: ()             => req('/items/custom-fields'),
  createItemCustomField: (d)          => req('/items/custom-fields', { method: 'POST', body: JSON.stringify(d) }),
  updateItemCustomField: (id, d)      => req(`/items/custom-fields/${id}`, { method: 'PATCH', body: JSON.stringify(d) }),
  deleteItemCustomField: (id)         => req(`/items/custom-fields/${id}`, { method: 'DELETE' }),
  getItemTypes:        ()             => cachedGet('/items/types'),
  addItemType:         (name)         => req('/items/types', { method: 'POST', body: JSON.stringify({ name }) }),
  deleteItemType:      (name)         => req(`/items/types/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  getItemsReport:      (params)       => reqBlob(`/items/report?${new URLSearchParams(params)}`),
  getItemsAuditLog:    (params)       => req(`/items/audit-log?${new URLSearchParams(params)}`),
  undoAuditEntry:      (audit_id, fields) => req('/items/audit-undo', { method: 'POST', body: JSON.stringify({ audit_id, fields }) }),
  getItemAllocators:   ()             => cachedGet('/items/allocators'),
  getItemApprovers:    ()             => cachedGet('/items/approvers'),
  getRolesDirectory:   ()             => cachedGet('/roles/directory'),
  // Act As - start/stop are excluded from cachedGet (they're mutations); the
  // eligible-targets list is fine to cache briefly like other directories.
  getActAsEligibleTargets: ()         => cachedGet('/act-as/eligible-targets', 30_000),
  startActAs:          (target_email) => req('/act-as/start', { method: 'POST', body: JSON.stringify({ target_email }) }),
  stopActAs:           (session_id)   => req('/act-as/stop',  { method: 'POST', body: JSON.stringify({ session_id }) }),
  // Switch Person (Neil, 12/02/2026): asked as the REAL person, not the one
  // being acted as - the server refuses a new session from inside one.
  getActAsEligibleTargetsAsSelf: ()   => req('/act-as/eligible-targets', { asSelf: true }),
  startActAsAsSelf:    (target_email) => req('/act-as/start', { method: 'POST', body: JSON.stringify({ target_email }), asSelf: true }),
  stopActAsAsSelf:     (session_id)   => req('/act-as/stop',  { method: 'POST', body: JSON.stringify({ session_id }), asSelf: true }),
  // Curated Nexus People (nexus_employees), not the ~150-account M365 GAL - for
  // assigning items to real Nexus people. Same {email,name} shape.
  // `includeExternal` adds guest/external identities (flagged `external: true`)
  // - the task Assignee/Collaborators pickers ask for them, nothing else does.
  // Separate path = separate cache entry, so the default list stays clean.
  getPeopleDirectory:  (includeExternal = false) =>
    cachedGet(includeExternal ? '/myhr/directory?include_external=true' : '/myhr/directory'),
  // Contact Directory (Support, Oct 2026): contact fields + today's
  // availability for everyone the caller may see. Not cached here - the
  // roster is cached server-side and availability must stay live.
  getContactDirectory: ()             => req('/directory'),
  // Teams presence dots (docs/Teams-Presence-Setup.md): {enabled, presence:
  // {email: {availability, activity}}}. enabled=false until the Entra app
  // has Presence.Read.All with admin consent - the directory then shows none.
  getTeamsPresence:    ()             => req('/directory/presence'),
  autoFillItemPhotos:  (item_ids, replace = false) => req('/items/auto-photos', { method: 'POST', body: JSON.stringify({ item_ids, replace }) }),
  // Permanent assignments
  getAssignments:         ()           => req('/items/assignments'),
  assignItem:             (itemId, d)  => req(`/items/${itemId}/assign`,   { method: 'POST', body: JSON.stringify(d) }),
  reassignItem:           (itemId, d)  => req(`/items/${itemId}/reassign`, { method: 'POST', body: JSON.stringify(d) }),
  assignItemToLocation:   (itemId, location) => req(`/items/${itemId}/assign-location`, { method: 'POST', body: JSON.stringify({ location }) }),
  bulkAssignLocation:     (ids, location)            => req('/items/bulk-assign-location', { method: 'POST', body: JSON.stringify({ ids, location }) }),
  bulkAssignPerson:       (ids, assignee_email, assignee_name, skip_acceptance = false) => req('/items/bulk-assign', { method: 'POST', body: JSON.stringify({ ids, assignee_email, assignee_name, skip_acceptance }) }),
  acceptAssignment:       (id, d)      => req(`/items/assignments/${id}/accept`,          { method: 'POST', body: JSON.stringify(d) }),
  declineAssignment:      (id, d)      => req(`/items/assignments/${id}/decline`,         { method: 'POST', body: JSON.stringify(d) }),
  initAssignmentReturn:   (id, d)      => req(`/items/assignments/${id}/initiate-return`, { method: 'POST', body: JSON.stringify(d) }),
  acceptAssignmentReturn: (id, d)      => req(`/items/assignments/${id}/accept-return`,   { method: 'POST', body: JSON.stringify(d) }),
  cancelAssignment:       (id)         => req(`/items/assignments/${id}/cancel`,          { method: 'POST', body: JSON.stringify({}) }),
  getItemCheckouts:    ()             => req('/items/checkouts'),
  createItemCheckout:  (data)         => req('/items/checkouts', { method: 'POST', body: JSON.stringify(data) }),
  updateItemCheckout:  (id, data)     => req(`/items/checkouts/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  requestItemExtension: (id, data)    => req(`/items/checkouts/${id}/extension`, { method: 'POST', body: JSON.stringify(data) }),
  resolveItemExtension: (id, data)    => req(`/items/checkouts/${id}/extension/resolve`, { method: 'POST', body: JSON.stringify(data) }),
  getItemCart:         ()             => req('/items/cart'),
  addItemToCart:       (data)         => req('/items/cart', { method: 'POST', body: JSON.stringify(data) }),
  removeItemFromCart:  (itemId)       => req(`/items/cart/${encodeURIComponent(itemId)}`, { method: 'DELETE' }),
  clearItemCart:       ()             => req('/items/cart', { method: 'DELETE' }),
  // Items redesign (Neil, 11/02/2026): each type's Borrowable switch and
  // longest loan; a manager's fix for a stuck checkout; the Recycle Bin's
  // hold-to-confirm purge; an import that may bring back Recycle Bin items.
  getItemTypeSettings: ()             => req('/items/types/settings'),
  updateItemTypeSettings: (name, d)   => req(`/items/types/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify(d) }),
  reconcileItemState:  (itemId, d = {}) => req(`/items/${encodeURIComponent(itemId)}/reconcile-state`, { method: 'POST', body: JSON.stringify(d) }),
  deleteExpiredItems:  ()             => req('/items/recycle-bin/delete-expired', { method: 'POST', body: JSON.stringify({}) }),
  importItemsRestoring: (items)       => req('/items/import', { method: 'POST', body: JSON.stringify({ items, restore_deleted: true }) }),
  // Narrowed to the people who can reach that ITEM's company (Nov 2026).
  getItemApproversFor:  (itemId)      => cachedGet(`/items/approvers?item_id=${encodeURIComponent(itemId)}`),
  getItemAllocatorsFor: (itemId)      => cachedGet(`/items/allocators?item_id=${encodeURIComponent(itemId)}`),
  // The borrower's own calendar (today, first and last return date per item,
  // in the BORROWER's zone) and Pick a New Allocator (review 11/02/2026).
  getBorrowWindow:     (itemIds, forEmail = '') => req(`/items/borrow-window?${new URLSearchParams({ item_ids: itemIds.join(','), for_email: forEmail })}`),
  setCheckoutAllocator: (id, d)       => req(`/items/checkouts/${encodeURIComponent(id)}/allocator`, { method: 'POST', body: JSON.stringify(d) }),

  // Requisitions (persisted in Supabase)
  getRequisitions:           ()              => req('/requisitions'),
  createRequisition:         (data)          => req('/requisitions', { method: 'POST', body: JSON.stringify(data) }),
  approveRequisition:        (id, data)      => req(`/requisitions/${id}/approve`, { method: 'PATCH', body: JSON.stringify(data) }),
  rejectRequisition:         (id, data)      => req(`/requisitions/${id}/reject`, { method: 'PATCH', body: JSON.stringify(data) }),
  allocateRequisitionAsset:  (id, data)      => req(`/requisitions/${id}/allocate`, { method: 'PATCH', body: JSON.stringify(data) }),
  initiateRequisitionReturn: (id, data)      => req(`/requisitions/${id}/initiate-return`, { method: 'PATCH', body: JSON.stringify(data) }),
  confirmRequisitionReturn:  (id, data)      => req(`/requisitions/${id}/confirm-return`, { method: 'PATCH', body: JSON.stringify(data) }),
  markRequisitionLost:       (id, data)      => req(`/requisitions/${id}/mark-lost`, { method: 'PATCH', body: JSON.stringify(data) }),
  markRequisitionOrdered:    (id, data)      => req(`/requisitions/${id}/mark-ordered`, { method: 'PATCH', body: JSON.stringify(data) }),
  fulfillRequisition:        (id, data)      => req(`/requisitions/${id}/fulfill`, { method: 'PATCH', body: JSON.stringify(data) }),

  // Hardware Assets (persisted in Supabase)
  getHardwareAssets:  ()      => req('/hardware-assets'),
  createHardwareAsset:(data)  => req('/hardware-assets', { method: 'POST', body: JSON.stringify(data) }),

  // Audit Logs
  getAuditLogs: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.limit)         qs.set('limit',         params.limit);
    if (params.offset)        qs.set('offset',        params.offset);
    if (params.user_email)    qs.set('user_email',    params.user_email);
    if (params.action)        qs.set('action',        params.action);
    if (params.resource_type) qs.set('resource_type', params.resource_type);
    return req(`/audit-logs?${qs.toString()}`);
  },

  // Accounting
  // Reports served by Greens Accounting (Supabase mirror of the Intacct
  // ledger) through the grant-gated backend proxy. Dates are YYYY-MM-DD.
  // `dims` (optional): { locations, departments, vendor, customer, employee,
  // project, item } - each an array of codes; every Intacct dimension is a
  // report filter (Charmi, Sep 23). Empty arrays are left out. `book`
  // (optional): "accrual" (default) or "cash" (Neil, Sep 25).
  getAccountingPnl: (from, to, location, dims, book) =>
    req(`/accounting/reports/pnl?from=${from}&to=${to}${location ? `&location=${encodeURIComponent(location)}` : ""}${dimsQuery(dims)}${book === "cash" ? "&book=cash" : ""}`),
  // Shared lists (11/11/2026, speed pass): a dozen Accounting screens ask for
  // the same entities, journals and books - one read serves them for a few
  // minutes. Any save, Sync (fresh reads), sign-out or Act As change drops it.
  getAccountingLocations: () => cachedGet("/accounting/reports/locations", 120_000),
  // Values one dimension can be filtered by (vendor, customer, employee, project, item, department).
  getAccountingDimensionValues: (kind) => req(`/accounting/reports/dimensions?kind=${encodeURIComponent(kind)}`),
  getAccountingBalanceSheet: (asof, location, dims, book) =>
    req(`/accounting/reports/balance-sheet?asof=${asof}${location ? `&location=${encodeURIComponent(location)}` : ""}${dimsQuery(dims)}${book === "cash" ? "&book=cash" : ""}`),
  getAccountingTrialBalance: (from, to, location, dims, book) =>
    req(`/accounting/reports/trial-balance?from=${from}&to=${to}${location ? `&location=${encodeURIComponent(location)}` : ""}${dimsQuery(dims)}${book === "cash" ? "&book=cash" : ""}`),
  getAccountingCashPosition: (asof, location, locations) =>
    req(`/accounting/reports/cash-position?asof=${asof}${location ? `&location=${encodeURIComponent(location)}` : ""}${locations?.length ? `&locations=${encodeURIComponent(locations.join(","))}` : ""}`),
  // Sums per account per column (by month, quarter, year, entity, department,
  // vendor ...) for the Columns dropdown on Reports. `from` left out = from
  // the start of the books.
  getAccountingBuckets: ({ from, to, by, book, location, dims } = {}) =>
    req(`/accounting/reports/buckets?to=${to}&by=${encodeURIComponent(by || "total")}${from ? `&from=${from}` : ""}${location ? `&location=${encodeURIComponent(location)}` : ""}${dimsQuery(dims)}${book === "cash" ? "&book=cash" : ""}`),
  // Global search over the posted ledger, and the report drill-down (same call
  // with an `account`). Empty / null params are left out of the query string.
  searchAccountingLedger: (params = {}) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') qs.set(k, v); });
    return req(`/accounting/search?${qs.toString()}`);
  },
  // One journal entry (header, lines, Intacct records) - the entry number on a
  // search result or drill-down opens it.
  getAccountingEntry: (entryId) => req(`/accounting/entry/${encodeURIComponent(entryId)}`),
  // One-time sign-in URL for accounting.greensglobal.com - Nexus is the only
  // way in there (no passwords). Open the returned url immediately.
  launchAccounting: (next) => req(`/accounting/launch${next ? `?next=${encodeURIComponent(next)}` : ""}`, { method: "POST" }),
  // Whether my accounting access is limited to certain entities, and which.
  // Only decides which tabs show; the server checks entity access on every read.
  // A minute, so a limit someone just set reaches the tabs quickly.
  getMyAccountingAccess: () => cachedGet("/accounting/access/me", 60_000),
  // The accounting team and each person's entity limit (Full level on Accounting).
  getAccountingAccess: () => req("/accounting/access"),
  // Entity access as Intacct has it: a preview beside what Nexus has, then apply for the people ticked.
  getAccountingAccessFromIntacct: () => req("/accounting/access/intacct", { timeoutMs: 90_000 }),
  applyAccountingAccessFromIntacct: (emails) => req("/accounting/access/intacct/apply", { method: "POST", body: JSON.stringify({ emails }), timeoutMs: 90_000 }),
  setAccountingAccess: (email, entities) =>
    req(`/accounting/access/${encodeURIComponent(email)}`, { method: "PUT", body: JSON.stringify({ entities }) }),
  // I opened Accounting (the Access tab shows when each person last did).
  markAccountingOpened: () => req("/accounting/opened", { method: "POST" }),
  // My own layout of the accounting screens: columns shown, widths, density.
  getAccountingPrefs: () => req("/accounting/prefs"),
  saveAccountingPrefs: (prefs, opts = {}) => req("/accounting/prefs", { method: "PUT", body: JSON.stringify({ prefs }), ...(opts.keepalive ? { keepalive: true } : {}) }),
  // Memorized reports (a Reports view saved under a name) and reporting
  // packages (an ordered set of them, sent out as one PDF).
  // Send the statement on (Charmi, 09/29): by email from my own mailbox, or shared with a teammate.
  emailAccountingReport: (fields) => { const fd = new FormData(); Object.entries(fields).forEach(([k, v]) => fd.append(k, v)); return req("/accounting/reports/email", { method: "POST", body: fd }); },
  shareAccountingReport: (body) => req("/accounting/reports/share", { method: "POST", body: JSON.stringify(body) }),
  getAccountingSavedReports: () => cachedGet("/accounting/saved-reports", 60_000),
  saveAccountingReport: (body) => req("/accounting/saved-reports", { method: "POST", body: JSON.stringify(body) }),
  updateAccountingSavedReport: (id, body) =>
    req(`/accounting/saved-reports/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteAccountingSavedReport: (id) => req(`/accounting/saved-reports/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getAccountingPackages: () => req("/accounting/packages"),
  createAccountingPackage: (body) => req("/accounting/packages", { method: "POST", body: JSON.stringify(body) }),
  updateAccountingPackage: (id, body) =>
    req(`/accounting/packages/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteAccountingPackage: (id) => req(`/accounting/packages/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // Personal Financial Statements: guarantor profiles, the lines they own and
  // owe (read from the ledger or kept by hand), and the statement for a date.
  // Owners and explicit "pfs" grants only.
  getPfsMeta: () => req("/pfs/meta"),
  getPfsProfiles: () => req("/pfs/profiles"),
  getPfsProfile: (id) => req(`/pfs/profiles/${encodeURIComponent(id)}`),
  createPfsProfile: (body) => req("/pfs/profiles", { method: "POST", body: JSON.stringify(body) }),
  updatePfsProfile: (id, body) => req(`/pfs/profiles/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }),
  addPfsLine: (id, body) => req(`/pfs/profiles/${encodeURIComponent(id)}/lines`, { method: "POST", body: JSON.stringify(body) }),
  updatePfsLine: (id, lineId, body) =>
    req(`/pfs/profiles/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`, { method: "PUT", body: JSON.stringify(body) }),
  addPfsLinesBulk: (id, body) => req(`/pfs/profiles/${encodeURIComponent(id)}/lines/bulk`, { method: "POST", body: JSON.stringify(body) }),
  deletePfsLine: (id, lineId) =>
    req(`/pfs/profiles/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`, { method: "DELETE" }),
  getPfsStatement: (id, asof) => req(`/pfs/profiles/${encodeURIComponent(id)}/statement?asof=${asof}`),
  // delivery (Oct 6): "download" | "email" | "files" - what the audit row says.
  producePfsStatement: (id, asof, format = "pdf", delivery = "download") =>
    req(`/pfs/profiles/${encodeURIComponent(id)}/statements`, { method: "POST", body: JSON.stringify({ asof, format, delivery }) }),
  getPfsStatements: (id) => req(`/pfs/profiles/${encodeURIComponent(id)}/statements`),
  getPfsSavedStatement: (statementId) => req(`/pfs/statements/${encodeURIComponent(statementId)}`),
  getPfsLedgerEntities: (profileId = '') => req(`/pfs/ledger/entities${profileId ? `?profile=${encodeURIComponent(profileId)}` : ''}`),
  getPfsLedgerAccounts: (entity, asof, profileId) => req(`/pfs/ledger/accounts?entity=${encodeURIComponent(entity)}&asof=${asof}&profile=${encodeURIComponent(profileId)}`),
  // "Move to...": a line's section and category, nothing else (Charmi, 10/01).
  movePfsLine: (id, lineId, section, category) =>
    req(`/pfs/profiles/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}/move`, { method: "PATCH", body: JSON.stringify({ section, category }) }),
  // The order of lines within a section, kept per guarantor (Charmi, 10/04).
  reorderPfsLines: (id, ids) => req(`/pfs/profiles/${encodeURIComponent(id)}/line-order`, { method: "PUT", body: JSON.stringify({ ids }) }),
  // The order of the guarantor dropdown (Neil, Oct 14).
  reorderPfsProfiles: (ids) => req("/pfs/profile-order", { method: "PUT", body: JSON.stringify({ ids }) }),
  // Leasing: tenants, the rent as it changes, and each month's expected
  // against what the ledger received.
  getLeasingRentRoll: (year) => req(`/leasing/rent-roll?year=${year}`, { timeoutMs: 120_000 }),
  getLeasingCustomers: () => req("/leasing/customers"),
  createLeasingLease: (body) => req("/leasing/leases", { method: "POST", body: JSON.stringify(body) }),
  updateLeasingLease: (id, body) => req(`/leasing/leases/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }),
  replaceLeasingTenant: (id, body) => req(`/leasing/leases/${encodeURIComponent(id)}/replace`, { method: "POST", body: JSON.stringify(body) }),
  deleteLeasingLease: (id) => req(`/leasing/leases/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setLeasingMonth: (id, month, body) =>
    req(`/leasing/leases/${encodeURIComponent(id)}/months/${month}`, { method: "PUT", body: JSON.stringify(body) }),
  // Finance Dashboard (Overview / Cash / Performance / Close) - the same
  // aggregates and shared tables the accounting app's own dashboard uses,
  // proxied by backend/routers/accounting_dashboard.py.
  getAccountingDashLedger: (scope, from, to, book, fresh) =>
    req(`/accounting/dashboard/ledger?scope=${encodeURIComponent(scope)}&from=${from}&to=${to}&book=${book}${fresh ? "&fresh=1" : ""}`),
  getAccountingDashCashEntities: (scope, asof, book, fresh) =>
    req(`/accounting/dashboard/cash-entities?scope=${encodeURIComponent(scope)}&asof=${asof}&book=${book}${fresh ? "&fresh=1" : ""}`),
  getAccountingDashBudget: (scope, from, to, book, fresh) => req(`/accounting/dashboard/budget?scope=${encodeURIComponent(scope)}&from=${from}&to=${to}&book=${book}${fresh ? "&fresh=1" : ""}`),
  // Bank and card GL accounts per entity with their balance as of a date - the reconciliation list.
  getAccountingDashReconAccounts: (scope, asof, book, fresh) =>
    req(`/accounting/dashboard/recon-accounts?scope=${encodeURIComponent(scope)}&asof=${asof}&book=${book}${fresh ? "&fresh=1" : ""}`),
  getAccountingDashNoi: (from, to, book, fresh) => req(`/accounting/dashboard/noi?from=${from}&to=${to}&book=${book}${fresh ? "&fresh=1" : ""}`),
  getAccountingDashEntities: (fresh) => req(`/accounting/dashboard/entities${fresh ? "?fresh=1" : ""}`),
  getAccountingIntercompany: (asof) => req(`/accounting/dashboard/intercompany?asof=${asof}`),
  getAccountingDashTables: (period, fresh) => req(`/accounting/dashboard/tables?period=${period}${fresh ? "&fresh=1" : ""}`),
  // Read Intacct now, and how it is going (lib/ledgerSync.js).
  startLedgerSync: () => req("/accounting/ledger-sync", { method: "POST" }),
  getLedgerSync: () => req("/accounting/ledger-sync"),
  accountingDashAction: (op, payload = {}) =>
    req("/accounting/dashboard/action", { method: "POST", body: JSON.stringify({ op, payload }) }),
  // Mortgages, loans and credit lines reconciled in Nexus, never sent to
  // Intacct (10/27, item 09; routers/accounting_liability_recon.py). `period`
  // is YYYY-MM; amounts are what is owed.
  getLiabilityRecons: (upto) => req(`/accounting/liability-recons?upto=${encodeURIComponent(upto)}`),
  getLiabilityRecon: (loanId, period, date) =>
    req(`/accounting/liability-recons/${encodeURIComponent(loanId)}/${encodeURIComponent(period)}${date ? `?date=${encodeURIComponent(date)}` : ""}`),
  saveLiabilityRecon: (loanId, period, body) =>
    req(`/accounting/liability-recons/${encodeURIComponent(loanId)}/${encodeURIComponent(period)}`, { method: "PUT", body: JSON.stringify(body) }),
  reopenLiabilityRecon: (loanId, period, reason) =>
    req(`/accounting/liability-recons/${encodeURIComponent(loanId)}/${encodeURIComponent(period)}/reopen`, { method: "POST", body: JSON.stringify({ reason }) }),

  // Ops
  // Operations (storage facilities): every figure on the screen, read from Cubby
  getFacilityOps: (fresh) => req(`/facility-ops/summary${fresh ? "?fresh=1" : ""}`),
  facilityOpsLookup: (q) => req(`/facility-ops/lookup?q=${encodeURIComponent(q)}`),
  // Hours clocked at each store, last complete days (Facility Scorecard, 11/21/2026). Hours and a head count only.
  getOpsStoreHours: (days = 7) => req(`/facility-ops/store-hours?days=${days}`),
  facilityOpsReport: (kind, facilityId) => req(`/facility-ops/report/${kind}${facilityId ? `?facility_id=${encodeURIComponent(facilityId)}` : ""}`),
  // Operations -> Market Rates: competitors and their recorded rates, kept in Nexus
  getOpsMarket: (facilityId) => req(`/facility-ops/market?facility_id=${encodeURIComponent(facilityId)}`),
  addOpsCompetitor: (data) => req("/facility-ops/market/competitors", { method: "POST", body: JSON.stringify(data) }),
  removeOpsCompetitor: (id) => req(`/facility-ops/market/competitors/${id}`, { method: "DELETE" }),
  updateOpsCompetitor: (id, data) => req(`/facility-ops/market/competitors/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  // Reads the competitor's public rates page now (robots check, fetch, one model call), so it can take a while.
  checkOpsCompetitor: (id) => req(`/facility-ops/market/competitors/${id}/check`, { method: "POST", timeoutMs: 180_000 }),
  // Storage facilities around one of ours, from OpenStreetMap.
  getOpsNearby: (facilityId) => req(`/facility-ops/market/nearby?facility_id=${encodeURIComponent(facilityId)}`, { timeoutMs: 45_000 }),
  recordOpsRate: (data) => req("/facility-ops/market/rates", { method: "POST", body: JSON.stringify(data) }),
  opsMarketAnalysis: (facilityId) => req(`/facility-ops/market/analysis?facility_id=${encodeURIComponent(facilityId)}`, { method: "POST" }),
  // StorTrack (Oct 2026): import the newest rates from Cubby's warehouse now (managers and above).
  syncOpsStorTrack: (facilityId) => req(`/facility-ops/market/stortrack/sync?facility_id=${encodeURIComponent(facilityId || "")}`, { method: "POST", timeoutMs: 180_000 }),
  // Rate Management (Oct 20 2026): the CMA table, proposed-rate drafts, Mark Entered in Cubby, rate history. Nexus never writes to Cubby.
  getOpsRates: (facilityId) => req(`/facility-ops/rates?facility_id=${encodeURIComponent(facilityId)}`),
  saveOpsRateDraft: (data) => req("/facility-ops/rates/draft", { method: "PUT", body: JSON.stringify(data) }),
  // Push to Cubby: Managers and above, production only, with Settings > Operations > Push to Cubby on (Super Administrators flip it); the server refuses otherwise.
  // Rate Management as a CMA (Miranda, Oct 21 2026): comp set, surveys, overrides, import, history, review & push.
  getOpsCmaCompset: (facilityId) => req(`/facility-ops/cma/compset?facility_id=${encodeURIComponent(facilityId)}`),
  addOpsCmaCompetitor: (data) => req("/facility-ops/cma/competitors", { method: "POST", body: JSON.stringify(data) }),
  updateOpsCmaCompetitor: (id, data) => req(`/facility-ops/cma/competitors/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  closeOpsCmaCompetitor: (id, closed, note = '') => req(`/facility-ops/cma/competitors/${encodeURIComponent(id)}/close`, { method: "POST", body: JSON.stringify({ closed, note }) }),
  saveOpsCmaSurvey: (data) => req("/facility-ops/cma/surveys", { method: "POST", body: JSON.stringify(data) }),
  saveOpsCmaSpecial: (data) => req("/facility-ops/cma/specials", { method: "POST", body: JSON.stringify(data) }),
  saveOpsCmaOverride: (data) => req("/facility-ops/cma/overrides", { method: "POST", body: JSON.stringify(data) }),
  importOpsCmaRates: (facilityId, rows, commit = false) => req("/facility-ops/cma/import", { method: "POST", body: JSON.stringify({ facility_id: facilityId, rows, commit }), timeoutMs: 60_000 }),
  getOpsCmaHistory: (facilityId, unitType, { start = '', end = '' } = {}) => req(`/facility-ops/cma/history?facility_id=${encodeURIComponent(facilityId)}&unit_type=${encodeURIComponent(unitType)}${start ? `&start=${start}` : ''}${end ? `&end=${end}` : ''}`),
  getOpsCmaReview: (facilityId) => req(`/facility-ops/cma/review?facility_id=${encodeURIComponent(facilityId)}`),
  proposeOpsCmaPromo: (data) => req("/facility-ops/cma/promos", { method: "POST", body: JSON.stringify(data) }),
  withdrawOpsCmaPromo: (id) => req(`/facility-ops/cma/promos/${encodeURIComponent(id)}`, { method: "DELETE" }),
  applyOpsCmaReview: (data) => req("/facility-ops/cma/review/apply", { method: "POST", body: JSON.stringify(data), timeoutMs: 180_000 }),
  rejectOpsCmaReview: (data) => req("/facility-ops/cma/review/reject", { method: "POST", body: JSON.stringify(data) }),
  markOpsCmaEntered: (id) => req(`/facility-ops/cma/changes/${encodeURIComponent(id)}/entered`, { method: "POST" }),
  retryOpsCmaChange: (id) => req(`/facility-ops/cma/changes/${encodeURIComponent(id)}/retry`, { method: "POST", timeoutMs: 120_000 }),
  revertOpsCmaChange: (id) => req(`/facility-ops/cma/changes/${encodeURIComponent(id)}/revert`, { method: "POST", timeoutMs: 120_000 }),
  opsCmaCheck: (id) => req(`/facility-ops/cma/changes/${encodeURIComponent(id)}/check`, { method: "POST", timeoutMs: 120_000 }),
  opsCmaWithdraw: (id) => req(`/facility-ops/cma/changes/${encodeURIComponent(id)}/withdraw`, { method: "POST" }),
  getOpsSettings: () => req("/facility-ops/settings"),
  saveOpsSettings: (data) => req("/facility-ops/settings", { method: "PUT", body: JSON.stringify(data) }),
  // Cubby tasks <-> Nexus Tasks (Neil, Oct 30 2026): Settings > Operations > Cubby Tasks, and the drawer's From Cubby row.
  getCubbyTaskSettings: () => req("/cubby-tasks/settings"),
  saveCubbyTaskSettings: (data) => req("/cubby-tasks/settings", { method: "PUT", body: JSON.stringify(data) }),
  runCubbyTaskSync: () => req("/cubby-tasks/sync-now", { method: "POST" }),
  getCubbyTaskLink: (taskId) => req(`/cubby-tasks/link/${encodeURIComponent(taskId)}`),
  // Operations > Portfolio (Oct 20): the Daily Flash for any set of properties. ids = [] means every connected one.
  getOpsPortfolio: (ids, month) => req(`/facility-ops/portfolio?ids=${encodeURIComponent((ids || []).join(","))}${month ? `&month=${encodeURIComponent(month)}` : ""}`),
  // Operations > Pricing Insights (Oct 20): ranked insights + sections from Cubby's pricing and the market. '' = every facility.
  getOpsInsights: (facilityId) => req(`/facility-ops/insights?facility_id=${encodeURIComponent(facilityId || "")}`),
  // Operations > Pricing Review (Neil, 11/29/2026): read only, and off until its switch is on.
  getOpsPricingReviewStatus: () => req('/facility-ops/pricing-review/status'),
  getOpsPricingReview: (facilityId) => req(`/facility-ops/pricing-review?facility_id=${encodeURIComponent(facilityId)}`),

  // HR - employee master records
  getEmployees:   ()         => req('/hr/employees'),
  createEmployee: (data)     => req('/hr/employees', { method: 'POST', body: JSON.stringify(data) }),
  updateEmployee: (id, data) => req(`/hr/employees/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteEmployee: (id)       => req(`/hr/employees/${id}`, { method: 'DELETE' }),
  // "Remove from Nexus" is reversible: the record is hidden, not destroyed.
  // These two back the Deleted filter in the directory and the Restore action.
  getDeletedEmployees: ()    => req('/hr/employees?deleted=true'),
  restoreEmployee: (id)      => req(`/hr/employees/${id}/restore`, { method: 'POST' }),

  // HR - companies/entities & work sites (Section A foundation)
  getEntities:    ()         => cachedGet('/hr/entities', 120_000),
  createEntity:   (data)     => req('/hr/entities', { method: 'POST', body: JSON.stringify(data) }),
  updateEntity:   (id, data) => req(`/hr/entities/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // MP4 uploads convert to a GIF server-side (up to a 60s hard cap there,
  // see services/logo_video.py) - the default 18s fetch timeout would abort
  // a slow conversion well before the server even times out.
  uploadEntityLogo: (id, form) => req(`/hr/entities/${id}/logo`, { method: 'POST', body: form, timeoutMs: 90_000 }),
  getEntitySignatureTemplates: (id, color) => req(`/hr/entities/${id}/signature-templates${color == null ? '' : `?color=${encodeURIComponent(color)}`}`),
  // Sender template overrides - global, not per-company (Sep 22: an override
  // email can belong to any company or none at all).
  getSignatureSenderOverrides: () => req('/hr/signature-sender-overrides'),
  // Only what changed: { changed: [groups], removed: [ids] } - the rest stays as the server has it.
  patchSignatureSenderOverrides: (body) => req('/hr/signature-sender-overrides', { method: 'PUT', body: JSON.stringify(body) }),
  previewSenderOverride: (data) => req('/hr/signature-sender-overrides/preview', { method: 'POST', body: JSON.stringify(data) }),
  uploadSenderOverrideLogo: (form) => req('/hr/signature-sender-overrides/logo', { method: 'POST', body: form, timeoutMs: 90_000 }),
  getGroupManager: ()        => req('/hr/group-manager'),
  setGroupManager: (email)   => req('/hr/group-manager', { method: 'PUT', body: JSON.stringify({ email }) }),
  deleteEntity:   (id)       => req(`/hr/entities/${id}`, { method: 'DELETE' }),
  // per-company departments (managed list, not free text)
  getCompanyDepartments:    (entityId)       => req(`/hr/entities/${entityId}/departments`),
  getDepartmentTeam:        (entityId, id)   => req(`/hr/entities/${entityId}/departments/${id}/team`),
  addCompanyDepartment:     (entityId, name, leadEmail = '') => req(`/hr/entities/${entityId}/departments`, { method: 'POST', body: JSON.stringify({ name, lead_email: leadEmail }) }),
  deleteCompanyDepartment:  (entityId, deptId) => req(`/hr/entities/${entityId}/departments/${deptId}`, { method: 'DELETE' }),
  updateCompanyDepartment:  (entityId, deptId, data) => req(`/hr/entities/${entityId}/departments/${deptId}`, { method: 'PATCH', body: JSON.stringify(data) }),
  getWorkSites:   ()         => cachedGet('/hr/work-sites', 120_000),
  createWorkSite: (data)     => req('/hr/work-sites', { method: 'POST', body: JSON.stringify(data) }),
  updateWorkSite: (id, data) => req(`/hr/work-sites/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteWorkSite: (id)       => req(`/hr/work-sites/${id}`, { method: 'DELETE' }),
  // a company's picks from the global work-site library (Neil, Sep 25)
  addCompanyWorkSites:   (entityId, siteIds) => req(`/hr/entities/${entityId}/work-sites`, { method: 'POST', body: JSON.stringify({ site_ids: siteIds }) }),
  removeCompanyWorkSite: (entityId, siteId)  => req(`/hr/entities/${entityId}/work-sites/${siteId}`, { method: 'DELETE' }),
  // per-company holiday calendar
  createCompanyHoliday:  (entityId, data)   => req(`/hr/entities/${entityId}/holidays`, { method: 'POST', body: JSON.stringify(data) }),
  // countryCode: drop just that ONE country off a multi-country merged row
  // (e.g. "IN,US" -> "US") instead of deleting the whole date+company entry.
  deleteCompanyHoliday:  (entityId, id, countryCode) => req(`/hr/entities/${entityId}/holidays/${id}${countryCode ? `?country_code=${encodeURIComponent(countryCode)}` : ''}`, { method: 'DELETE' }),
  // { type?, date?, name? } - on a policy holiday this changes it for this company only.
  // Answers the row with `calendar` (the company's calendar for `year`) beside it.
  updateCompanyHoliday:  (entityId, id, data, year) => req(`/hr/entities/${entityId}/holidays/${id}${yearQs(year)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // A policy holiday this company changed, back to the policy's date and type.
  resetCompanyHoliday:   (entityId, id, year) => req(`/hr/entities/${entityId}/holidays/${id}/reset${yearQs(year)}`, { method: 'POST' }),
  // { country, year, source, partial, note, holidays: [{ date (the REAL date), weekday, name, scope,
  // suggestedType, tentative, observed }] } - 404 when there is no list for the country.
  getPublicHolidays:     (country, year)    => req(`/hr/public-holidays?country=${encodeURIComponent(country)}${year ? `&year=${year}` : ''}`),
  // Holiday policies (Oct 29 2026): named holiday sets with a weekend rule,
  // applied live to one or more companies. A save body is
  // { name, description, weekendRule, holidays, companies } and answers { policy, sync }.
  getHolidayPolicies:    ()                 => req('/hr/holiday-policies'),
  createHolidayPolicy:   (data)             => req('/hr/holiday-policies', { method: 'POST', body: JSON.stringify(data) }),
  updateHolidayPolicy:   (id, data)         => req(`/hr/holiday-policies/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteHolidayPolicy:   (id)               => req(`/hr/holiday-policies/${id}`, { method: 'DELETE' }),
  // What a save would add / remove in each assigned company - nothing is saved.
  // No id = a policy not saved yet ('new').
  previewHolidayPolicy:  (id, data)         => req(`/hr/holiday-policies/${id || 'new'}/preview`, { method: 'POST', body: JSON.stringify(data) }),
  // The policy's holidays rebuilt for another year from the sources (not saved):
  // { holidays, unmatched: [names], notObserved: [names] }.
  copyHolidayPolicyYear: (id, fromYear, toYear) => req(`/hr/holiday-policies/${id}/copy-year`, { method: 'POST', body: JSON.stringify({ fromYear, toYear }) }),
  // A company's effective calendar for a year: its policies, their holidays
  // and its own, what it skipped, and the policies it could assign. Assign,
  // unassign and skip answer the calendar for `year`.
  getHolidayCalendar:    (entityId, year)   => req(`/hr/entities/${entityId}/holiday-calendar?year=${encodeURIComponent(year)}`),
  // 409 (err.body = { message, policy, clashes }) when its holidays would land
  // beside ones already there; then { confirm: true } keeps both and
  // { replace: [ids] } removes the company's own rows the admin ticked.
  assignHolidayPolicy:   (entityId, policyId, year, { confirm = false, replace = [] } = {}) => {
    const qs = new URLSearchParams();
    if (year) qs.set('year', year);
    if (confirm) qs.set('confirm', 'true');
    if (replace.length) qs.set('replace', replace.join(','));
    const s = qs.toString();
    return req(`/hr/entities/${entityId}/holiday-policies/${policyId}${s ? `?${s}` : ''}`, { method: 'POST' });
  },
  unassignHolidayPolicy: (entityId, policyId, year) => req(`/hr/entities/${entityId}/holiday-policies/${policyId}${yearQs(year)}`, { method: 'DELETE' }),
  skipPolicyHoliday:     (entityId, policyId, key, skip, year) => req(`/hr/entities/${entityId}/holiday-policies/${policyId}/skip${yearQs(year)}`, { method: 'POST', body: JSON.stringify({ key, skip }) }),

  // HR - compensation + bank (restricted: hr_comp grant / owner)
  getCompensation:  (id)       => req(`/hr/employees/${id}/compensation`),
  saveCompensation: (id, data) => req(`/hr/employees/${id}/compensation`, { method: 'PUT', body: JSON.stringify(data) }),
  // Workers' comp rate per year (Charmi, 10/27 item 14): { rates, history }; adding one keeps the earlier ones.
  getWorkersCompRates: (id)       => req(`/hr/employees/${id}/workers-comp`),
  addWorkersCompRate:  (id, data) => req(`/hr/employees/${id}/workers-comp`, { method: 'POST', body: JSON.stringify(data) }),

  // HR - live assets (permanent assignments + active checkouts from Item Management)
  getEmployeeAssets: (id)      => req(`/hr/employees/${id}/assets`),
  getEmployeeBod:    (id, start, end) => req(`/hr/employees/${id}/bod?start=${start || ''}&end=${end || ''}`),
  getGeofence:       (id)       => req(`/hr/employees/${id}/geofence`),
  // The Access tab, read only, for a manager looking at their team (Oct 6).
  getEmployeeAccessRead: (id)   => req(`/hr/employees/${id}/access`),
  setGeofence:       (id, data) => req(`/hr/employees/${id}/geofence`, { method: 'PUT', body: JSON.stringify(data) }),
  changeEmployeeStatus: (id, data) => req(`/hr/employees/${id}/status`, { method: 'POST', body: JSON.stringify(data) }),

  // HR - mailbox export (zip of .eml via Graph; needs Mail.Read consent)
  startMailboxExport: (id)      => req(`/hr/employees/${id}/mailbox-export`, { method: 'POST' }),
  getMailboxExport:   (id)      => req(`/hr/employees/${id}/mailbox-export`),
  getExportStatus:    (jobId)   => req(`/hr/mailbox-exports/${jobId}`),
  getExportUrl:       (jobId)   => req(`/hr/mailbox-exports/${jobId}/url`),

  // HR - hiring pipeline
  getCandidates:       ()         => req('/hr/candidates'),
  getCandidateHistory: (id)       => req(`/hr/candidates/${id}/history`),
  // One notes timeline (Oct 14): add a note - who and when are recorded.
  addCandidateNote:    (id, note) => req(`/hr/candidates/${id}/notes`, { method: 'POST', body: JSON.stringify({ note }) }),
  createCandidate:     (data)     => req('/hr/candidates', { method: 'POST', body: JSON.stringify(data) }),
  updateCandidate:     (id, data) => req(`/hr/candidates/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // The candidate is already in People: close their card as Hired onto that record.
  candidateHiredAs:    (id, employeeId) => req(`/hr/candidates/${id}/hired-as`, { method: 'POST', body: JSON.stringify({ employee_id: employeeId }) }),
  candidateResumeUpload: (id, form) => req(`/hr/candidates/${id}/resume`, { method: 'POST', body: form }),
  candidateResumeUrl:  (id)       => req(`/hr/candidates/${id}/resume-url`),
  candidateDecision:   (id)       => req(`/hr/candidates/${id}/decision`),   // Decision step votes (Oct 19)
  hiringOptions:       (companyId = '') => req(`/hr/hiring/options?company_id=${encodeURIComponent(companyId || '')}`),
  hiringAllRoles:      ()         => req('/hr/hiring/options?all_roles=true'),
  hiringSetupCheck:    ()         => req('/hr/hiring/setup-check'),   // Settings > Hiring Setup (12/08/2026)

  // HR - life events through Nexus Sign (hiring packet, Oct 2026)
  getPackets:          ()         => req('/hr/packets'),
  getPacketCoverage:   ()         => req('/hr/packets/coverage'),
  setPacketHired:      (entityId, workerType, hired) => req('/hr/packets/coverage/hired', { method: 'PUT', body: JSON.stringify({ entity_id: entityId, worker_type: workerType, hired }) }),
  savePacketWhole:     (data)     => req('/hr/packets/whole', { method: 'PUT', body: JSON.stringify(data) }),
  deletePacket:        (id)       => req(`/hr/packets/${id}`, { method: 'DELETE' }),
  hiringPacketOptions: (cid, params = {}) => req(`/hr/candidates/${cid}/hiring-packet/options?${new URLSearchParams(params)}`),
  previewHiringPacket: (cid, data) => req(`/hr/candidates/${cid}/hiring-packet/preview`, { method: 'POST', body: JSON.stringify(data) }),
  sendHiringPacket:    (cid, data) => req(`/hr/candidates/${cid}/hiring-packet`, { method: 'POST', body: JSON.stringify(data) }),
  packetEmailPreview:  ({ event, entityId = '', templateId = '', note = '', role = 'subject', stage = 'invite' }) =>
    req(`/hr/packets/email-preview?event=${encodeURIComponent(event)}&entity_id=${encodeURIComponent(entityId)}&template_id=${encodeURIComponent(templateId)}&role=${encodeURIComponent(role)}&stage=${encodeURIComponent(stage)}&note=${encodeURIComponent(note)}`),
  getLifeEvents:       ({ candidateId = '', employeeId = '' } = {}) =>
    req(`/hr/life-events?candidate_id=${encodeURIComponent(candidateId)}&employee_id=${encodeURIComponent(employeeId)}`),
  retryLifeEventFiling: (id)      => req(`/hr/life-events/${id}/retry-filing`, { method: 'POST', timeoutMs: 90_000 }),
  retryLifeEventApply: (id)       => req(`/hr/life-events/${id}/retry-apply`, { method: 'POST' }),
  previewPromotion:    (eid, data) => req(`/hr/employees/${eid}/promotion/preview`, { method: 'POST', body: JSON.stringify(data) }),
  sendPromotion:       (eid, data) => req(`/hr/employees/${eid}/promotion`, { method: 'POST', body: JSON.stringify(data) }),
  // Role change without a promotion: asks the manager / HR, who approve (Pranshu, Oct 13).
  getRoleChangeRequests: ({ employeeId = '', email = '' } = {}) =>
    req(`/hr/role-change-requests?employee_id=${encodeURIComponent(employeeId)}&email=${encodeURIComponent(email)}`),
  getRoleChangeRequest: (id)       => req(`/hr/role-change-requests/${id}`),
  approveRoleChange:   (id)        => req(`/hr/role-change-requests/${id}/approve`, { method: 'POST' }),
  declineRoleChange:   (id, note)  => req(`/hr/role-change-requests/${id}/decline`, { method: 'POST', body: JSON.stringify({ note }) }),
  cancelRoleChange:    (id)        => req(`/hr/role-change-requests/${id}/cancel`, { method: 'POST' }),
  // From People, HR changes the role directly - no approval (Pranshu, Oct 14).
  changeRoleNow:       (eid, data) => req(`/hr/employees/${eid}/role`, { method: 'POST', body: JSON.stringify(data) }),
  getRoleHistory:      ({ employeeId = '', email = '' } = {}) =>
    req(`/hr/role-history?employee_id=${encodeURIComponent(employeeId)}&email=${encodeURIComponent(email)}`),
  previewOffboard:     (eid, data) => req(`/hr/employees/${eid}/offboard/preview`, { method: 'POST', body: JSON.stringify(data) }),
  offboard:            (eid, data) => req(`/hr/employees/${eid}/offboard`, { method: 'POST', body: JSON.stringify(data) }),
  cancelOffboarding:   (id)        => req(`/hr/life-events/${id}/cancel-offboarding`, { method: 'POST' }),
  voidLifeEvent:       (id)       => req(`/hr/life-events/${id}/void`, { method: 'POST' }),

  // HR - AI-assisted interviews (Teams invite + questionnaire + scoring)
  ivTemplates:       ()           => req('/hr/interview-templates'),
  ivTemplateCreate:  (data)       => req('/hr/interview-templates', { method: 'POST', body: JSON.stringify(data) }),
  ivTemplateUpdate:  (id, data)   => req(`/hr/interview-templates/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  ivTemplateDelete:  (id)         => req(`/hr/interview-templates/${id}`, { method: 'DELETE' }),
  ivSchedule:        (cid, data)  => req(`/hr/candidates/${cid}/interviews`, { method: 'POST', body: JSON.stringify(data) }),
  ivList:            (cid)        => req(`/hr/candidates/${cid}/interviews`),
  ivPatch:           (iid, data)  => req(`/hr/interviews/${iid}`, { method: 'PATCH', body: JSON.stringify(data) }),
  ivCancel:          (iid)        => req(`/hr/interviews/${iid}/cancel`, { method: 'POST' }),
  ivFinish:          (iid, data)  => req(`/hr/interviews/${iid}/finish`, { method: 'POST', body: JSON.stringify(data || {}) }),
  ivFollowupNow:     (iid)        => req(`/hr/interviews/${iid}/followup`, { method: 'POST' }),
  ivPullTranscript:  (iid)        => req(`/hr/interviews/${iid}/pull-transcript`, { method: 'POST' }),
  ivPullRecording:   (iid)        => req(`/hr/interviews/${iid}/pull-recording`, { method: 'POST' }),
  ivFile:            (iid, kind)  => req(`/hr/interviews/${iid}/file?kind=${encodeURIComponent(kind)}`),
  getEmployeeInterviews: (eid)    => req(`/hr/employees/${eid}/interviews`),
  ivAutofill:        (iid)        => req(`/hr/interviews/${iid}/autofill`, { method: 'POST' }),
  ivCalibrate:       (iid)        => req(`/hr/interviews/${iid}/calibrate`, { method: 'POST' }),
  ivLeaderboard:     (tid)        => req(`/hr/interviews/leaderboard?template_id=${tid || ''}`),
  ivRecommend:       (tid)        => req('/hr/interviews/recommend', { method: 'POST', body: JSON.stringify({ template_id: tid || '' }) }),
  ivFinalRound:      (iid, data)  => req(`/hr/interviews/${iid}/final-round`, { method: 'POST', body: JSON.stringify(data) }),

  // HR - documents (private bucket, signed URLs)
  getEmployeeDocs:   (empId)        => req(`/hr/employees/${empId}/documents`),
  uploadEmployeeDoc: (empId, form)  => req(`/hr/employees/${empId}/documents`, { method: 'POST', body: form }),
  getDocUrl:         (docId)        => req(`/hr/documents/${docId}/url`),
  uploadEmployeePhoto: (empId, form) => req(`/hr/employees/${empId}/photo`, { method: 'POST', body: form }),
  deleteEmployeeDoc: (docId)        => req(`/hr/documents/${docId}`, { method: 'DELETE' }),
  // Name or re-date a certification (12/10/2026, people/Certifications.jsx).
  updateEmployeeDoc: (docId, body)  => req(`/hr/documents/${docId}`, { method: 'PATCH', body: JSON.stringify(body) }),

  // HR - provisioning
  getProvisionSkus:  ()             => req('/hr/provision/skus'),
  // About eight Microsoft calls and two emails in one request: the default 18 s gave up on a run that was still working.
  provisionEmployee: (empId, data)  => req(`/hr/employees/${empId}/provision`, { method: 'POST', body: JSON.stringify(data), timeoutMs: 120000 }),
  // What Microsoft 365 holds for a person, and joining their record to it (Neil, 12/28/2026).
  getM365Account:    (empId, workEmail = '') => req(`/hr/employees/${empId}/m365-account${workEmail ? `?work_email=${encodeURIComponent(workEmail)}` : ''}`, { timeoutMs: 30000 }),
  linkM365:          (empId, data = {}) => req(`/hr/employees/${empId}/link-m365`, { method: 'POST', body: JSON.stringify(data), timeoutMs: 30000 }),
  // The whole National ID or one bank account number, on a press (Neil, 12/29/2026): the
  // server sends only the last four otherwise, and records each time this is asked.
  revealPersonSecret: (empId, data) => req(`/hr/employees/${empId}/reveal`, { method: 'POST', body: JSON.stringify(data) }),
  syncM365Photos:    ()             => req('/hr/employees/sync-photos', { method: 'POST' }),
  syncM365TwoWay:       () => req('/hr/employees/sync-m365-two-way', { method: 'POST' }),
  syncM365TwoWayStatus: () => req('/hr/employees/sync-m365-two-way/status'),
  pushToEntra:       (empId)        => req(`/hr/employees/${empId}/push-to-entra`, { method: 'POST' }),
  resendWelcome:     (empId)        => req(`/hr/employees/${empId}/welcome-email`, { method: 'POST' }),
  // Office & contact both ways with Microsoft 365, for one person, now (Oct 7).
  syncEmployeeM365:  (empId)        => req(`/hr/employees/${empId}/m365-sync`, { method: 'POST', timeoutMs: 30000 }),
  // Support > Implementation Guide: one shared done-list for administrators (Oct 7).
  getImplementationProgress: ()           => req('/implementation/progress'),
  setImplementationCheck:    (id, done)   => req(`/implementation/progress/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ done }) }),

  // HR - leave tracker
  getLeave:         ()          => req('/hr/leave'),
  createLeave:      (data)      => req('/hr/leave', { method: 'POST', body: JSON.stringify(data) }),

  // HR - e-sign (templates, envelopes, my-signatures inbox)
  getSignTemplates:   ()          => req('/esign/templates'),
  createSignTemplate: (data)      => req('/esign/templates', { method: 'POST', body: JSON.stringify(data) }),
  updateSignTemplate: (id, data)  => req(`/esign/templates/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteSignTemplate: (id)        => req(`/esign/templates/${id}`, { method: 'DELETE' }),
  seedSignTemplates:  ()          => req('/esign/templates/starters', { method: 'POST' }),
  uploadSignAttachment: (form)    => req('/esign/templates/attachments', { method: 'POST', body: form }),
  getSignAttachmentUrl: (path)    => req(`/esign/templates/attachment-url?path=${encodeURIComponent(path)}`),
  sendSignRequest:    (data)      => req('/esign/requests', { method: 'POST', body: JSON.stringify(data) }),
  sendSignPdf:        (form)      => req('/esign/requests/pdf', { method: 'POST', body: form }),
  // Word -> PDF on the SERVER, by a real layout engine. Returns a File so the
  // caller can feed it straight into the same path a PDF pick takes. Never
  // re-flows client-side: a signed document must be the document that was sent.
  convertDocxToPdf:   async (fl) => {
    const fd = new FormData();
    fd.append('file', fl);
    const { blob } = await reqBlob('/esign/convert/docx', { method: 'POST', body: fd, timeoutMs: 180_000 });
    return new File([blob], (fl.name || 'document').replace(/\.docx?$/i, '') + '.pdf',
                    { type: 'application/pdf' });
  },
  docxConvertStatus:  ()          => req('/esign/convert/docx/status'),
  getEsignExcludedCategories: ()  => req('/esign/excluded-categories'),
  getEsignDocumentClasses:    ()  => req('/esign/document-classes'),
  getSignRequests:    ()          => req('/esign/requests'),
  getSignRequest:     (id)        => req(`/esign/requests/${id}`),
  remindSign:         (id)        => req(`/esign/requests/${id}/remind`, { method: 'POST' }),
  voidSign:           (id)        => req(`/esign/requests/${id}/void`, { method: 'POST' }),
  fileSignToEgnyte:   (id, folder) => req(`/esign/requests/${id}/file-egnyte`, { method: 'POST', body: JSON.stringify({ folder }) }),
  downloadSign:       (id)        => req(`/esign/requests/${id}/download`),
  verifySign:         (id)        => req(`/esign/requests/${id}/verify`),
  mySignatures:       ()          => req('/esign/mine'),
  mySignRender:       (pid)       => req(`/esign/mine/${pid}`),
  // Consent, then the one-time code - the two gates an internal signer clears
  // before the document is sent to the browser (the external equivalents live
  // on /esign/public/* and are called with plain fetch from PublicSign).
  mySignConsent:      (pid, data) => req(`/esign/mine/${pid}/consent`, { method: 'POST', body: JSON.stringify(data) }),
  mySignOtpRequest:   (pid, data) => req(`/esign/mine/${pid}/otp/request`, { method: 'POST', body: JSON.stringify(data) }),
  mySignOtpVerify:    (pid, data) => req(`/esign/mine/${pid}/otp/verify`, { method: 'POST', body: JSON.stringify(data) }),
  mySignProgress:     (pid, data, opts = {}) => req(`/esign/mine/${pid}/progress`, { method: 'POST', body: JSON.stringify(data), ...opts }),
  mySignSubmit:       (pid, data) => req(`/esign/mine/${pid}/sign`, { method: 'POST', body: JSON.stringify(data) }),
  mySignDecline:      (pid, data) => req(`/esign/mine/${pid}/decline`, { method: 'POST', body: JSON.stringify(data) }),
  // Approvers and certified-delivery recipients do NOT sign - they act.
  mySignAct:          (pid, data) => req(`/esign/mine/${pid}/act`, { method: 'POST', body: JSON.stringify(data) }),
  // The executed copy, for anyone who was on the envelope in any role.
  // reqBlob, not a bare URL: the API is bearer-authenticated, so a plain
  // <a href> would arrive signed out.
  mySignFinal:        (pid)       => reqBlob(`/esign/mine/${pid}/final`),
  // Send for Signature drafts - a send that was started and not finished.
  signDrafts:         ()         => req('/esign/drafts'),
  saveSignDraft:      (form)     => req('/esign/drafts', { method: 'POST', body: form }),
  deleteSignDraft:    (id)       => req(`/esign/drafts/${id}`, { method: 'DELETE' }),
  signDraftFile:      (id)       => reqBlob(`/esign/drafts/${id}/file`),
  // Upload fields. FormData, so no JSON Content-Type - req() leaves the
  // boundary to the browser when the body is a FormData.
  mySignUpload:       (pid, form) => req(`/esign/mine/${pid}/upload`, { method: 'POST', body: form }),
  mySignUploadUrl:    (pid, uid)  => req(`/esign/mine/${pid}/upload/${uid}`),
  mySignHistory:      (pid)       => req(`/esign/mine/${pid}/history`),
  // The SENDER's view of what the signers attached.
  getSignUploads:     (rid)       => req(`/esign/requests/${rid}/uploads`),
  getSignUploadUrl:   (rid, uid)  => req(`/esign/requests/${rid}/uploads/${uid}`),
  correctSignParty:   (rid, pid, data) => req(`/esign/requests/${rid}/parties/${pid}`, { method: 'PATCH', body: JSON.stringify(data) }),
  getSignPartyLink:   (rid, pid)  => req(`/esign/requests/${rid}/parties/${pid}/link`),
  // The envelope panel (12/01/2026): the document with every field marked, a
  // second send of the same document and fields, a new last day.
  getSignRequestDocument: (rid)   => req(`/esign/requests/${rid}/document`),
  getSignAgain:       (rid)       => req(`/esign/requests/${rid}/again`),
  changeSignExpiration: (rid, expiresOn) => req(`/esign/requests/${rid}/expiration`, { method: 'PATCH', body: JSON.stringify({ expires_on: expiresOn || '' }) }),

  // ── Time clock (punch in/out with geofencing) ──────────────────────────────
  timeStatus:        ()          => req(`/timeclock/status?tz_offset_min=${new Date().getTimezoneOffset()}`),
  // keepalive: a punch fired as the tab is closing (the classic lost clock-out)
  // still reaches the server - the browser keeps the request alive past unload.
  // Body is tiny, well under the 64KB keepalive cap.
  timePunch:         (data)      => req('/timeclock/punch', { method: 'POST', body: JSON.stringify(data), keepalive: true }),
  // The red location bar after a clock-in with none: Turn On puts the fix on that punch, Skip tells the manager.
  timePunchLocation:     (pos) => req('/timeclock/punch-location', { method: 'POST', body: JSON.stringify(pos) }),
  timePunchLocationSkip: ()    => req('/timeclock/punch-location/skip', { method: 'POST', body: '{}' }),
  timeExceptions:    (start, end) => req(`/timeclock/exceptions?start=${start || ''}&end=${end || ''}`),
  // Shared-PC: mint a one-time nonce the local agent claims (over localhost) so
  // clock-in can bind this employee to the physical PC. No agent = no nonce used.
  timeAgentPairChallenge: () => req('/timeclock/agent/pair-challenge', { method: 'POST', body: '{}' }),
  timeSelfPunch:     (data)      => req('/timeclock/punch/manual', { method: 'POST', body: JSON.stringify(data) }),
  timeMy:            (start, end) => req(`/timeclock/me?start=${start || ''}&end=${end || ''}`),
  timeTeam:          (start, end) => req(`/timeclock/team?start=${start || ''}&end=${end || ''}`),
  // People who left, with the first / last day they punched (12/02/2026) - Payroll's search finds them.
  timeTeamFormer:    () => req('/timeclock/team/former'),
  // Geofence Punch view (Sep 25): one person's located In/Out punches + fence circles for a period.
  timeGeofencePunches: (email, start, end) => req(`/timeclock/geofence-punches?email=${encodeURIComponent(email || '')}&start=${start || ''}&end=${end || ''}`),
  timeAdjustPunch:   (id, data)  => req(`/timeclock/punches/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  timeHistoryLoad:   (data)      => req('/timeclock/history/load', { method: 'POST', body: JSON.stringify(data) }),
  timeHistoryUndo:   (email)     => req('/timeclock/history/undo', { method: 'POST', body: JSON.stringify({ email }) }),
  timeSplitLeave:    (id, data)  => req(`/timeclock/punches/${id}/split-leave`, { method: 'POST', body: JSON.stringify(data) }),
  timeAddPunch:      (data)      => req('/timeclock/punches', { method: 'POST', body: JSON.stringify(data) }),
  // A shift's breaks, all of them, saved together (Neil, 12/23/2026); and a shift taken off with its breaks.
  timeSetShiftBreaks: (inId, data) => req(`/timeclock/worked-shifts/${inId}/breaks`, { method: 'PUT', body: JSON.stringify(data) }),
  timeAskShiftBreaks: (inId, data) => req(`/timeclock/worked-shifts/${inId}/break-request`, { method: 'POST', body: JSON.stringify(data) }),
  timeDeleteShift:   (inId, outId) => req(`/timeclock/worked-shifts/${inId}/delete`, { method: 'POST', body: JSON.stringify({ out_id: outId || '' }) }),
  // HR / Global Admin: the period's time sheet as a PDF to sign on paper (Neil, Oct 23).
  printTimeSheet:    (email, start) => reqBlob(`/timesheet-review/print?email=${encodeURIComponent(email || '')}&start=${encodeURIComponent(start || '')}`),
  // Time Sheet exports (12/02/2026): who = one | active | all, no dates = all time. Two minutes: all time is a big file.
  timeExport:        (p) => reqBlob(`/timeclock/export-time.csv?${new URLSearchParams(p).toString()}`, { timeoutMs: 180_000 }),
  timeExportCsv:     (start, end, mode) => reqBlob(`/timeclock/export.csv?start=${start || ''}&end=${end || ''}&mode=${mode || 'summary'}`),
  // QuickBooks Desktop time import (IIF TIMEACT rows) - Charmi imports this
  // instead of keying hours per employee by hand (Aug 21).
  timeShotUpload:    (form)      => req('/timeclock/screenshot', { method: 'POST', body: form }),
  timeShots:         (date, email, device) => req(`/timeclock/screenshots?date=${date || ''}&email=${encodeURIComponent(email || '')}${device ? `&device=${encodeURIComponent(device)}` : ''}`),
  // Disclosed monitoring: per-shift consent, admin policy, manager-scoped gallery
  timeMonitoringConsent: () => req('/timeclock/monitoring/consent', { method: 'POST', body: JSON.stringify({ text_version: '', tz_offset_min: new Date().getTimezoneOffset() }) }),
  // Per-company now (Sep 19) - admin views/edits one company's policy from
  // Settings -> Company Setup -> that company's Workforce Analytics Policy tab.
  timeCompanyMonitoringPolicy:    (companyId)       => req(`/timeclock/monitoring/policy/${companyId}`),
  timeSetCompanyMonitoringPolicy: (companyId, data) => req(`/timeclock/monitoring/policy/${companyId}`, { method: 'PUT', body: JSON.stringify(data) }),
  timeBodDay:        (email, date) => req(`/timeclock/bod/day?email=${encodeURIComponent(email || '')}&date=${date || ''}`),
  timeMonitoringAlerts: () => req('/timeclock/monitoring/alerts'),
  // Punch-fix requests: employee asks, approver (HR/manager) approves/rejects
  timePunchRequestCreate: (data) => req('/timeclock/punch-requests', { method: 'POST', body: JSON.stringify(data) }),
  timeMyPunchRequests:    () => req('/timeclock/punch-requests/mine'),
  // Approved and rejected requests in a range - Time Admin's Decided view (Oct 29 2026).
  timeDecidedPunchRequests: (from = '', to = '') => req(`/timeclock/punch-requests?status=decided${from ? `&from=${from}` : ''}${to ? `&to=${to}` : ''}`),
  timePunchRequests:      (status) => req(`/timeclock/punch-requests?status=${status || 'pending'}`),
  // Employee self-edit of a punch time (applies to display now, to pay only on approval)
  timePunchEditCreate:    (data)     => req('/timeclock/punch-edits', { method: 'POST', body: JSON.stringify(data) }),
  timePendingPunchEdits:  () => req('/timeclock/punch-edits'),
  timePunchEditDecide:    (id, data) => req(`/timeclock/punch-edits/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // Timesheet review before signing in Nexus Sign (Sep 2026) - timesheet_review.py.
  timesheetReviewSubmit:   (start, note = '') => req('/timesheet-review/submit', { method: 'POST', body: JSON.stringify({ start: start || '', note }) }),
  timesheetReviewWaiting:  (params)           => req('/timesheet-review/waiting' + (params ? `?${new URLSearchParams(params)}` : '')),   // submitted to me, not decided yet (Sep 29); { only: 'sign' } / { fresh: 1 } (11/04)
  timesheetReviewSendBack: (id, note)         => req(`/timesheet-review/${id}/send-back`, { method: 'POST', body: JSON.stringify({ note }) }),
  timeDecidePunchRequest: (id, data) => req(`/timeclock/punch-requests/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  timeCancelPunchRequest:  (id) => req(`/timeclock/punch-requests/${id}/cancel`, { method: 'POST' }),
  timeDismissPunchRequest: (id) => req(`/timeclock/punch-requests/${id}/dismiss`, { method: 'POST' }),
  timeDismissDecidedPunchRequests: (from, to) => req(`/timeclock/punch-requests/dismiss-decided?from=${from}&to=${to}`, { method: 'POST' }),
  // Employee's own bi-weekly pay-period timecard (payroll rows + composition)
  timeMyPayroll:          (start) => req(`/timeclock/my-payroll?start=${start || ''}`),
  timeOffPayOptions: (params)    => req(`/timeclock/timeoff/pay-options?${new URLSearchParams(params)}`),
  timeOffCreate:     (data)      => req('/timeclock/timeoff', { method: 'POST', body: JSON.stringify(data) }),
  timeOffMine:       ()          => req('/timeclock/timeoff/mine'),
  timeOffList:       (status)    => req(`/timeclock/timeoff?status=${status || ''}`),
  timeOffOnBehalf:   (data)      => req('/timeclock/timeoff/on-behalf', { method: 'POST', body: JSON.stringify(data) }),
  timeOffDecide:     (id, data)  => req(`/timeclock/timeoff/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  timeOffCancel:     (id)        => req(`/timeclock/timeoff/${id}/cancel`, { method: 'POST' }),
  timeOffManagerCancel: (id, reason = '') => req(`/timeclock/timeoff/${id}/manager-cancel`, { method: 'POST', body: JSON.stringify({ reason }) }),
  // Second Approval By HR (Oct 27 2026): HR's queue and decision door.
  timeOffAwaitingHr: ()          => req('/timeclock/timeoff/awaiting-hr'),
  timeOffHrDecide:   (id, data)  => req(`/timeclock/timeoff/${id}/hr-decision`, { method: 'POST', body: JSON.stringify(data) }),
  // Bereavement proof (12/03/2026, bereavement.py): HR asks, then records what it saw - never the file.
  timeOffProofAsk:   (id)        => req(`/timeclock/timeoff/${id}/proof-request`, { method: 'POST' }),
  timeOffProofSeen:  (id, data)  => req(`/timeclock/timeoff/${id}/proof-seen`, { method: 'POST', body: JSON.stringify(data) }),
  timeOffApprovalGet: (company = '') => req(`/timeclock/timeoff/approval-settings${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  timeOffApprovalSet: (body, company = '') => req(`/timeclock/timeoff/approval-settings${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(body) }),
  // Time Off in Outlook (12/05/2026): one switch, layered per company, off by default.
  timeOffOutlookGet: (company = '') => req(`/timeclock/timeoff/outlook-settings${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  timeOffOutlookSet: (body, company = '') => req(`/timeclock/timeoff/outlook-settings${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(body) }),
  // Team Leave Calendar (Oct 27 2026): one month, scoped by the server.
  timeOffCalendar:   (month, company = '') => req(`/timeclock/timeoff/calendar?month=${month}${company ? `&company=${encodeURIComponent(company)}` : ''}`),
  timeBodRecord:     (data)      => req('/timeclock/bod', { method: 'POST', body: JSON.stringify(data) }),
  // Schedule Punch Out (private): cancel the held punch out and its End of Day.
  timeCancelScheduledOut: ()     => req('/timeclock/scheduled-out', { method: 'DELETE' }),
  // BOD/EOD location tag (Remote / site / Off-Site Punch) for a position.
  timeWhere:         (pos, off)  => req(`/timeclock/where?lat=${encodeURIComponent(pos?.lat || '')}&lng=${encodeURIComponent(pos?.lng || '')}&accuracy_m=${pos?.accuracy_m || 0}${off ? '&location_off=true' : ''}`),
  // My Teams chats, listed server-side via the session's Graph token (no MSAL popup).
  timeMyChats:       ()          => req('/timeclock/my-chats', { timeoutMs: 30000 }),
  // Channels of every team the caller is in - binding BOD/EOD to a channel (Oct 6).
  timeMyChannels:    ()          => req('/timeclock/my-channels', { timeoutMs: 45000 }),
  // Sign-in company-policy & monitoring acknowledgment
  policyStatus:      ()          => req('/policy/status'),
  policyAccept:      (version)   => req('/policy/accept', { method: 'POST', body: JSON.stringify({ version }) }),
  // Privacy Policy built from backend/privacy_inventory.py (signed in: + contact, services in use, admin notes)
  privacyNoticeMe:   ()          => req('/policy/privacy-notice/me'),
  // Digest emails: your own switches; the email's Stop These Emails link lands here (email_optout.py)
  getMyEmailOptouts: ()          => req('/roles/me/email-optouts'),
  setMyEmailOptout:  (kind, on)  => req('/roles/me/email-optouts', { method: 'PUT', body: JSON.stringify({ kind, on }) }),
  // Workflow texts: may a workflow's Send A Text Message text you (workflows/packs/core.py "sms")
  getMyTextPrefs:    ()          => req('/roles/me/text-prefs'),
  setMyTextPrefs:    (on)        => req('/roles/me/text-prefs', { method: 'PUT', body: JSON.stringify({ workflowTexts: !!on }) }),
  // Birthday and work anniversary posts about me in Teams (teams_celebrations.py).
  getMyCelebrations: ()          => req('/roles/me/celebrations'),
  setMyCelebrations: (on)        => req('/roles/me/celebrations', { method: 'PUT', body: JSON.stringify({ on: !!on }) }),

  // ── Customizable dashboards (drag-and-drop widget layouts) ──
  dashViews:      (target)     => req(`/dashboards/views?target=${encodeURIComponent(target)}`),
  dashCreateView: (body)       => req('/dashboards/views', { method: 'POST', body: JSON.stringify(body) }),
  dashUpdateView: (id, body)   => req(`/dashboards/views/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  dashSetDefault: (id)         => req(`/dashboards/views/${id}/default`, { method: 'PUT' }),
  dashDeleteView: (id)         => req(`/dashboards/views/${id}`, { method: 'DELETE' }),
  dashKpis:       (scope = 'self') => req(`/dashboards/kpis?scope=${encodeURIComponent(scope)}&tz_offset_min=${new Date().getTimezoneOffset()}`),
  dashInsights:   ()               => req('/dashboards/insights'),
  dashInsightsDrilldown: (module, metric) => req(`/dashboards/insights/drilldown?module=${encodeURIComponent(module)}&metric=${encodeURIComponent(metric)}`),
  // The caller's own Outlook agenda (M365 staff only - {available:false} otherwise)
  dashAgenda:     (start, end, tz) => req(`/dashboards/agenda?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&tz=${encodeURIComponent(tz)}`),
  // Whole-roster birthdays (month/day only, no year) - active Nexus employees.
  dashBirthdays:  ()               => req('/dashboards/birthdays'),
  // The caller's own company's holiday calendar (exact dates, admin-managed).
  dashHolidays:   ()               => req('/dashboards/holidays'),

  // ── My HR (employee self-service - own record only) ──
  myHrProfile:     ()      => req('/myhr/profile'),
  personCard:      (q)     => req(`/myhr/person?q=${encodeURIComponent(q)}`),
  myHrProfileSave: (body)  => req('/myhr/profile', { method: 'PUT', body: JSON.stringify(body) }),
  myHrPhotoUpload: (form)  => req('/myhr/profile/photo', { method: 'POST', body: form }),
  myHrPhotoRemove: ()      => req('/myhr/profile/photo', { method: 'DELETE' }),
  mySignature:     ()      => req('/myhr/signature'),
  mySignatureSave: (body)  => req('/myhr/signature', { method: 'PUT', body: JSON.stringify(body) }),
  mySignatureLogoUpload: (form) => req('/myhr/signature/logo', { method: 'POST', body: form }),
  mySignatureLogoRemove: ()     => req('/myhr/signature/logo', { method: 'DELETE' }),
  mySignaturePreview: (body) => req('/myhr/signature/preview', { method: 'POST', body: JSON.stringify(body) }),
  myHrDocs:        ()      => req('/myhr/documents'),
  myHrDocDownload: (rid)   => req(`/myhr/documents/${rid}/download`),
  myPaystubs:      ()      => req('/myhr/paystubs'),
  myPaystubDownload: (did) => req(`/myhr/paystubs/${did}/download`),
  myAssets:        ()      => req('/myhr/assets'),
  myHrRequests:    ()      => req('/myhr/requests'),
  myHrRequestCreate: (body) => req('/myhr/requests', { method: 'POST', body: JSON.stringify(body) }),
  hrSelfRequests:  (status) => req(`/hr/requests?status=${status || ''}`),
  hrSelfRequestResolve: (rid, body) => req(`/hr/requests/${rid}`, { method: 'PATCH', body: JSON.stringify(body) }),
  hrSelfRequestAttachmentUrl: (rid) => req(`/hr/requests/${rid}/attachment-url`),
  hrSelfRequestAttachToEmployee: (rid, kind) => req(`/hr/requests/${rid}/attach-to-employee`, { method: 'POST', body: JSON.stringify({ kind }) }),
  // Ask HR runs through Tickets (Oct 27 2026, backend/routers/ask_hr.py): the
  // confidential HR desk the caller works as HR, and the old requests.
  askHrDesk:       (openOnly) => req(`/ask-hr/desk${openOnly ? '?open_only=true' : ''}`),
  hrPaystubs:      (eid)   => req(`/hr/employees/${eid}/paystubs`),
  hrPaystubUpload: (eid, form) => req(`/hr/employees/${eid}/paystubs`, { method: 'POST', body: form }),
  // Device enrollment - shared by field-phone tracking (EnrolPhone). Desktop
  // agent retired; capture now runs in the browser (Chrome screen sharing).
  timeAgentEnroll:   (data)      => req('/timeclock/agent/enroll', { method: 'POST', body: JSON.stringify(data) }),
  timeAgentDevices:  ()          => req('/timeclock/agent/devices'),
  timeAgentRevoke:   (id)        => req(`/timeclock/agent/devices/${id}`, { method: 'PATCH' }),
  // The single reusable "install on every company PC" one-liner (admin only).
  timeAgentInstallCommand: ()    => req('/timeclock/agent/install-command'),
  // Link an enrolled PC to a Nexus person (assigned owner); '' unassigns.
  timeAgentAssignDevice: (id, email) => req(`/timeclock/agent/devices/${id}/assign`, { method: 'POST', body: JSON.stringify({ email }) }),
  // Hard-delete an enrolled PC record (cleanup after uninstall/decommission).
  timeAgentDeleteDevice: (id)    => req(`/timeclock/agent/devices/${id}`, { method: 'DELETE' }),
  // Used By: who was on one computer on a day (YYYY-MM-DD), clock-in to clock-out.
  timeAgentDeviceUsage: (id, date) => req(`/timeclock/agent/devices/${id}/usage?date=${encodeURIComponent(date)}`),
  // Live coverage roster: who's clocked in + how they're captured (agent/browser/gap).
  timeMonitoringCoverage: ()     => req('/timeclock/monitoring/coverage'),
  // Live screen view (on-demand WebRTC). request returns a session + TURN creds
  // when the person is clocked in with an online agent; poll for the agent's offer;
  // answer with the browser's SDP; ping keeps it alive; end closes it.
  // purpose 'assist' (ticket-launched Screen Share) is consent-first - no
  // view until the employee accepts a control prompt; '' (default) is
  // ongoing disclosed monitoring, view starts immediately.
  timeLiveRequest:   (email, fps, purpose = '') => req('/timeclock/live/request', { method: 'POST', body: JSON.stringify({ email, fps: fps || 60, purpose }) }),
  timeLivePoll:      (id)        => req(`/timeclock/live/${id}`),
  timeLiveAnswer:    (id, sdp)   => req(`/timeclock/live/${id}/answer`, { method: 'POST', body: JSON.stringify({ sdp }) }),
  timeLiveEnd:       (id)        => req(`/timeclock/live/${id}/end`, { method: 'POST', body: '{}' }),
  // Attended remote control on a live session: request shows the employee an
  // Accept/Decline prompt on their PC; nothing is injected without their accept.
  timeLiveControlRequest: (id) => req(`/timeclock/live/${id}/control/request`, { method: 'POST', body: '{}' }),
  timeLiveControlCancel:  (id) => req(`/timeclock/live/${id}/control/cancel`, { method: 'POST', body: '{}' }),
  timeLiveControlEnd:     (id) => req(`/timeclock/live/${id}/control/end`, { method: 'POST', body: '{}' }),
  // Who is watching / giving remote support on each screen right now (presence badges).
  timeLivePresence:  () => req('/timeclock/live-presence'),
  // Field-worker location tracking (manager/HR views; device pings use X-Agent-Token from the native app, not these)
  timeLocations:     ()            => req('/timeclock/locations'),
  timeShiftCreate:   (data)      => req('/timeclock/shifts', { method: 'POST', body: JSON.stringify(data) }),
  timeShiftUpdate:   (id, data)  => req(`/timeclock/shifts/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  timeShiftDelete:   (id)        => req(`/timeclock/shifts/${id}`, { method: 'DELETE' }),
  timeShiftGroups:   ()          => req('/timeclock/shift-groups'),
  timeShiftGroupCreate: (data)   => req('/timeclock/shift-groups', { method: 'POST', body: JSON.stringify(data) }),
  timeShiftGroupSet: (id, data)  => req(`/timeclock/shift-groups/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  timeShiftGroupDelete: (id)     => req(`/timeclock/shift-groups/${id}`, { method: 'DELETE' }),
  timeShiftAssign:   (data)      => req('/timeclock/shift-assign', { method: 'POST', body: JSON.stringify(data) }),
  timeMyChat:        ()          => req('/timeclock/my-chat'),
  timeSchedule:      (start, end) => req(`/timeclock/schedule?start=${start}&end=${end}`),
  timeMySchedule:    (start, end) => req(`/timeclock/my-schedule?start=${start}&end=${end}`),
  timeMyScheduleLive: () => req('/timeclock/my-schedule/live'),     // who on my group is working / on break right now
  // Shift self-service (Sep 29): open-shift requests, swaps, offers, manager inbox.
  shiftRequestsMine:       (start = '', end = '') => req(`/timeclock/shift-requests/mine?start=${start}&end=${end}`),
  shiftRequestCreate:      (data)      => req('/timeclock/shift-requests', { method: 'POST', body: JSON.stringify(data) }),
  shiftRequestCancel:      (id)        => req(`/timeclock/shift-requests/${id}/cancel`, { method: 'POST' }),
  shiftRequestRespond:     (id, data)  => req(`/timeclock/shift-requests/${id}/respond`, { method: 'POST', body: JSON.stringify(data) }),
  shiftRequestsInbox:      ()          => req('/timeclock/shift-requests'),
  shiftRequestDecide:      (id, data)  => req(`/timeclock/shift-requests/${id}/decide`, { method: 'POST', body: JSON.stringify(data) }),
  timeSchedCreate:   (data)      => req('/timeclock/schedule', { method: 'POST', body: JSON.stringify(data) }),
  timeSchedBulk:     (data)      => req('/timeclock/schedule/bulk', { method: 'POST', body: JSON.stringify(data) }),
  timeSchedAssign:   (id, email) => req(`/timeclock/schedule/${id}/assign`, { method: 'POST', body: JSON.stringify({ employee_email: email }) }),
  timeSchedUpdate:   (id, data)  => req(`/timeclock/schedule/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  timeSchedDelete:   (id)        => req(`/timeclock/schedule/${id}`, { method: 'DELETE' }),
  timeSchedPublish:  (data)      => req('/timeclock/schedule/publish', { method: 'POST', body: JSON.stringify(data) }),
  // Drop a published shift's unshared edit / pending removal (Sep 28).
  timeSchedDiscard:  (id)        => req(`/timeclock/schedule/${id}/discard`, { method: 'POST' }),
  // Warnings a shift WOULD have (overlap / time off / holiday) - never blocks a save.
  timeSchedCheck:    (params)    => req(`/timeclock/schedule/check?${new URLSearchParams(params).toString()}`),
  // Copy a range forward as drafts / clear a range (drafts deleted, published marked for removal).
  timeSchedCopy:     (data)      => req('/timeclock/schedule/copy', { method: 'POST', body: JSON.stringify(data) }),
  timeSchedClear:    (data)      => req('/timeclock/schedule/clear', { method: 'POST', body: JSON.stringify(data) }),
  // Drag and drop (duplicate = Ctrl-drag copy) and team day notes (Sep 29).
  timeSchedMove:     (id, data)  => req(`/timeclock/schedule/${id}/move`, { method: 'POST', body: JSON.stringify(data) }),
  // Undo every unpublished edit/removal on published shifts in a range (Sep 29).
  timeSchedDiscardAll: (data)    => req('/timeclock/schedule/discard-all', { method: 'POST', body: JSON.stringify(data) }),
  // Shifts extras (Sep 29): spreadsheet import, staff availability, custom time-off reasons.
  timeSchedImport:   (data)      => req('/timeclock/schedule/import', { method: 'POST', body: JSON.stringify(data) }),
  availabilityMine:  ()          => req('/timeclock/availability/mine'),
  availabilitySave:  (data)      => req('/timeclock/availability/mine', { method: 'PUT', body: JSON.stringify(data) }),
  timeOffTypes:      (company = '') => req(`/timeclock/timeoff/types${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  timeOffTypesSave:  (data, company = '') => req(`/timeclock/timeoff/types${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(data) }),
  timeSchedDayNote:  (data)      => req('/timeclock/schedule/day-note', { method: 'PUT', body: JSON.stringify(data) }),
  // Teams on the schedule grid (Sep 30): add/remove members, rename/archive, reorder.
  timeShiftGroupMembers: (id, data) => req(`/timeclock/shift-groups/${id}/members`, { method: 'POST', body: JSON.stringify(data) }),
  timeShiftGroupMeta: (id, data)  => req(`/timeclock/shift-groups/${id}/meta`, { method: 'PATCH', body: JSON.stringify(data) }),
  timeShiftGroupReorder: (ids)    => req('/timeclock/shift-groups/reorder', { method: 'POST', body: JSON.stringify({ ids }) }),
  timePayroll:       (email, start, end, custom = false) => req(`/timeclock/payroll?email=${encodeURIComponent(email)}&start=${start}&end=${end}${custom ? '&custom=true' : ''}`),
  timeAutoLunchSet:  (data, company = '') => req(`/timeclock/payroll/autolunch${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(data) }),
  timeRoundingSet:   (data, company = '') => req(`/timeclock/payroll/rounding${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(data) }),
  // Break policy: CA paid rest breaks + long/unended-break flags (Charmi, Aug 21)
  timeBreakPolicySet: (data, company = '') => req(`/timeclock/payroll/breakpolicy${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(data) }),
  timeUnfinalize:    (data)      => req('/timeclock/unfinalize', { method: 'POST', body: JSON.stringify(data) }),
  timeTeamExceptions:(start, end) => req(`/timeclock/team-exceptions?start=${start || ''}&end=${end || ''}`),
  // Insights dashboard (Top Apps / Top Websites / activity), from the desktop agent
  timeInsights:      (email, start, end) => req(`/timeclock/insights?email=${encodeURIComponent(email || '')}&start=${start || ''}&end=${end || ''}&tz=${new Date().getTimezoneOffset()}`),
  timeRatings:       ()          => req('/timeclock/ratings'),
  timeSetRating:     (data)      => req('/timeclock/ratings', { method: 'PUT', body: JSON.stringify(data) }),
  // Agent upgrade (Neil, 12/07/2026): a company's own ratings.
  timeCompanyRatings:     (companyId)      => req(`/timeclock/ratings?company_id=${encodeURIComponent(companyId || '')}`),
  timeClearCompanyRating: (companyId, key) => req(`/timeclock/ratings/company/${encodeURIComponent(companyId)}/${encodeURIComponent(key)}`, { method: 'DELETE' }),

  // ── Credential Vault (secrets only ever come back from the /reveal endpoints) ──
  cvCredentials:    ()           => req('/credvault/credentials'),
  cvCreate:         (body)       => req('/credvault/credentials', { method: 'POST', body: JSON.stringify(body) }),
  cvUpdate:         (id, body)   => req(`/credvault/credentials/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  cvDelete:         (id)         => req(`/credvault/credentials/${id}`, { method: 'DELETE' }),
  cvBulkDelete:     (ids)        => req('/credvault/credentials/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  cvRestore:        (id)         => req(`/credvault/credentials/${id}/restore`, { method: 'POST' }),
  cvPurge:          (id)         => req(`/credvault/credentials/${id}/permanent`, { method: 'DELETE' }),
  cvReveal:         (id)         => req(`/credvault/credentials/${id}/reveal`, { method: 'POST' }),
  cvCopied:         (id)         => req(`/credvault/credentials/${id}/copied`, { method: 'POST' }),
  cvImport:         (rows)       => req('/credvault/import', { method: 'POST', body: JSON.stringify({ rows }) }),
  cvShare:          (id, body)   => req(`/credvault/credentials/${id}/share`, { method: 'POST', body: JSON.stringify(body) }),
  cvRequests:       ()           => req('/credvault/requests'),
  cvApproveRequest: (id)         => req(`/credvault/requests/${id}/approve`, { method: 'POST' }),
  cvDenyRequest:    (id)         => req(`/credvault/requests/${id}/deny`, { method: 'POST' }),
  cvLogs:           (credId)     => req(`/credvault/logs${credId ? `?credId=${encodeURIComponent(credId)}` : ''}`),
  cvPersonal:       ()           => req('/credvault/personal'),
  cvPersonalCreate: (body)       => req('/credvault/personal', { method: 'POST', body: JSON.stringify(body) }),
  cvPersonalDelete: (id)         => req(`/credvault/personal/${id}`, { method: 'DELETE' }),
  cvPersonalReveal: (id)         => req(`/credvault/personal/${id}/reveal`, { method: 'POST' }),
  // SMS/Email OTP (replaces step-up for company vault reveal/share) + Personal Vault password lock
  cvOtpTargets:     ()           => req('/credvault/otp/targets'),
  cvOtpRequest:     (channel)    => req('/credvault/otp/request', { method: 'POST', body: JSON.stringify({ channel }) }),
  cvOtpVerify:      (challengeId, code) => req('/credvault/otp/verify', { method: 'POST', body: JSON.stringify({ challengeId, code }) }),
  cvPersonalLockStatus: ()       => req('/credvault/personal/lock/status'),
  cvPersonalLockSetup:  (vault) => req('/credvault/personal/lock/setup', { method: 'POST', body: JSON.stringify(vault) }),
  cvPersonalLockVerify: (body)  => req('/credvault/personal/lock/verify', { method: 'POST', body: JSON.stringify(body) }),   // { verifier } - or { password } once, for a vault not yet encrypted
  cvPersonalLockForgot: (channel)  => req('/credvault/personal/lock/forgot', { method: 'POST', body: JSON.stringify({ channel }) }),
  cvPersonalLockReset:  (challengeId, code, newPassword, vault) => req('/credvault/personal/lock/reset', { method: 'POST', body: JSON.stringify({ challengeId, code, newPassword, ...vault }) }),
  cvTransfer:       (id, ownerEmail) => req(`/credvault/credentials/${id}/transfer`, { method: 'POST', body: JSON.stringify({ ownerEmail }) }),
  // Oct 14 2026 rebuild: ask for access, who has it, end a grant early,
  // the identity-check window, edit a personal credential.
  cvRequest:        (id, body)   => req(`/credvault/credentials/${id}/request`, { method: 'POST', body: JSON.stringify(body || {}) }),
  cvAccess:         (id)         => req(`/credvault/credentials/${id}/access`),
  cvAudienceOptions: ()          => req('/credvault/audience-options'),
  cvTotp:           (id)         => req(`/credvault/credentials/${id}/totp`),
  cvRevokeGrant:    (grantId)    => req(`/credvault/grants/${grantId}`, { method: 'DELETE' }),
  cvOtpStatus:      ()           => req('/credvault/otp/status'),
  // A passkey in place of the code (12/11/2026, credvault/gatePasskey.js)
  cvPasskeys:            ()                  => req('/credvault/passkey/list'),
  cvPasskeyAddOptions:   (origin)            => req('/credvault/passkey/add/options', { method: 'POST', body: JSON.stringify({ origin }) }),
  cvPasskeyAddVerify:    (challengeId, credential, label) => req('/credvault/passkey/add/verify', { method: 'POST', body: JSON.stringify({ challengeId, credential, label }) }),
  cvPasskeyCheckOptions: (origin)            => req('/credvault/passkey/check/options', { method: 'POST', body: JSON.stringify({ origin }) }),
  cvPasskeyCheckVerify:  (challengeId, credential) => req('/credvault/passkey/check/verify', { method: 'POST', body: JSON.stringify({ challengeId, credential }) }),
  cvPasskeyRemove:       (id)                => req(`/credvault/passkey/${id}`, { method: 'DELETE' }),
  cvPersonalUpdate: (id, body)   => req(`/credvault/personal/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  // The Personal Vault encrypted in the browser (12/01/2026, credvault/personalCrypto.js).
  cvPersonalLockRecover:   (body) => req('/credvault/personal/lock/recover', { method: 'POST', body: JSON.stringify(body) }),
  cvPersonalConvertSource: ()     => req('/credvault/personal/convert'),
  cvPersonalConvert:       (body) => req('/credvault/personal/convert', { method: 'POST', body: JSON.stringify(body) }),
  // Passkey unlock (12/03/2026, personalCrypto.js): { id, verifier } -> the unlock + pkWrapped.
  cvPersonalPasskeyUnlock: (body) => req('/credvault/personal/lock/passkey', { method: 'POST', body: JSON.stringify(body) }),
  cvPersonalPasskeyAdd:    (body) => req('/credvault/personal/lock/passkeys', { method: 'POST', body: JSON.stringify(body) }),
  cvPersonalPasskeyRemove: (id)   => req(`/credvault/personal/lock/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // The department head's code for a change (11/13/2026, vault_head.py) and the import template.
  cvHeadCodeRequest: (body)      => req('/credvault/head-code/request', { method: 'POST', body: JSON.stringify(body) }),
  cvHeadCodeVerify:  (body)      => req('/credvault/head-code/verify', { method: 'POST', body: JSON.stringify(body) }),
  cvImportTemplate:  ()          => reqBlob('/credvault/import-template'),
  cvEndExternal:     (id)        => req(`/credvault/external-shares/${id}/end`, { method: 'POST' }),
  // The yearly "who can open it - still right?" check (12/01/2026, vault_review.py).
  cvAccessReviewed:  (id)        => req(`/credvault/credentials/${id}/access-reviewed`, { method: 'POST' }),
  // Edit several at once, and what happened this month and last (12/08/2026, vault_monthly.py).
  cvBulkUpdate:      (body)      => req('/credvault/credentials/bulk-update', { method: 'POST', body: JSON.stringify(body) }),
  // Change Password (12/11/2026): the new password only - nothing else on the login changes.
  cvChangePassword:  (id, secret) => req(`/credvault/credentials/${id}/password`, { method: 'POST', body: JSON.stringify({ secret }) }),
  cvSummary:         ()          => req('/credvault/summary'),

  // ── Documents (DMS) - Phase 1: folders + drafts/library, next to E-Sign ──
  getDocFolders:      ()             => req('/documents/folders'),
  createDocFolder:    (data)         => req('/documents/folders', { method: 'POST', body: JSON.stringify(data) }),
  getDocuments:       (params = {})  => req(`/documents?${new URLSearchParams(params)}`),
  createDocument:     (data)         => req('/documents', { method: 'POST', body: JSON.stringify(data) }),
  getDocument:        (id)           => req(`/documents/${id}`),
  updateDocument:     (id, data)     => req(`/documents/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // A generated document is final; unlocking is a deliberate, recorded act
  // rather than a status PATCH (see documents.py's unlock_document).
  unlockDocument:     (id)           => req(`/documents/${id}/unlock`, { method: 'POST' }),
  // The variable library (requirement 5.2) - built-ins plus every variable
  // the company's own templates already define, grouped by taxonomy.
  getDocVariables:    ()             => req('/documents/variables'),
  archiveDocument:    (id)           => req(`/documents/${id}/archive`, { method: 'POST' }),
  restoreDocument:    (id)           => req(`/documents/${id}/restore`, { method: 'POST' }),
  duplicateDocument:  (id)           => req(`/documents/${id}/duplicate`, { method: 'POST' }),
  deleteDocument:     (id)           => req(`/documents/${id}`, { method: 'DELETE' }),
  getDocumentVersions:(id)           => req(`/documents/${id}/versions`),

  // ── Documents (DMS) - Phase 3: template library + org letterheads ──
  getDocTemplates:      (params = {}) => req(`/documents/templates?${new URLSearchParams(params)}`),
  getDocTemplate:        (id)         => req(`/documents/templates/${id}`),
  createDocTemplate:     (data)       => req('/documents/templates', { method: 'POST', body: JSON.stringify(data) }),
  updateDocTemplate:     (id, data)   => req(`/documents/templates/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteDocTemplate:     (id)         => req(`/documents/templates/${id}`, { method: 'DELETE' }),
  duplicateDocTemplate:  (id)         => req(`/documents/templates/${id}/duplicate`, { method: 'POST' }),
  seedDocTemplateStarters: ()         => req('/documents/templates/starters', { method: 'POST' }),
  getDocLetterheads:     ()           => req('/documents/letterheads'),
  createDocLetterhead:   (data)       => req('/documents/letterheads', { method: 'POST', body: JSON.stringify(data) }),
  updateDocLetterhead:   (id, data)   => req(`/documents/letterheads/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteDocLetterhead:   (id)         => req(`/documents/letterheads/${id}`, { method: 'DELETE' }),

  // ── Documents (DMS) - Phase 4: PDF/DOCX export with merge resolution ──
  exportDocumentPdf:  (id) => reqBlob(`/documents/${id}/export/pdf`),
  exportDocumentDocx: (id) => reqBlob(`/documents/${id}/export/docx`),
  // A template as Word, its variables as MERGEFIELDs (11/11/2026).
  exportTemplateDocx: (id) => reqBlob(`/documents/templates/${encodeURIComponent(id)}/export/docx`),
  // Open in Word (Nov 2026): a signed path Word on the computer fetches with no sign-in.
  documentWordLink: (id) => req(`/documents/word-link/${encodeURIComponent(id)}`, { method: 'POST' }),

  // ── Documents (DMS) - Phase 6: cross-module search + version content ──
  searchDocuments:    (q)         => req(`/documents/search?q=${encodeURIComponent(q)}`),
  getDocumentVersion: (did, vid)  => req(`/documents/${did}/versions/${vid}`),

  // ── Documents - comments (Review tab, Nov 2026; routers/doc_comments.py) ──
  // `kind` is 'document' or 'template'; the thread words live server-side,
  // the anchor is the editor's own comment mark.
  getDocComments:    (kind, id)            => req(`${kind === 'template' ? `/documents/templates/${id}` : `/documents/${id}`}/comments`),
  addDocComment:     (kind, id, data)      => req(`${kind === 'template' ? `/documents/templates/${id}` : `/documents/${id}`}/comments`, { method: 'POST', body: JSON.stringify(data) }),
  updateDocComment:  (kind, id, cid, data) => req(`${kind === 'template' ? `/documents/templates/${id}` : `/documents/${id}`}/comments/${cid}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteDocComment:  (kind, id, cid)       => req(`${kind === 'template' ? `/documents/templates/${id}` : `/documents/${id}`}/comments/${cid}`, { method: 'DELETE' }),

  // ── Documents (DMS) - Phase 7: template version history ──
  getDocTemplateVersions: (id)        => req(`/documents/templates/${id}/versions`),
  getDocTemplateVersion:  (id, vid)   => req(`/documents/templates/${id}/versions/${vid}`),

  // ── Documents (DMS) - Import from Egnyte ──
  egnyteBrowse:    (path = '') => req(`/documents/egnyte/browse?path=${encodeURIComponent(path)}`),
  egnyteFetchFile: (path)      => reqBlob(`/documents/egnyte/file?path=${encodeURIComponent(path)}`),

  // ── Egnyte module (browse/upload at the right folder level) ──
  // These hit /egnyte/*, the module router. The two above hit /documents/egnyte/*
  // and are the DMS IMPORTER's own view (extension-filtered to what it can
  // convert) - both go through the same backend client, so do not "unify" them
  // by pointing one at the other.
  egnyteStatus:      ()                   => req('/egnyte/status'),
  // The listing takes a long timeout (Nov 3): a Vendors folder with thousands
  // of subfolders (Greens Global, OSM) can take Egnyte longer than the 18s
  // default, which surfaced as "Can't reach Nexus" in the folder picker. The
  // backend pages the listing (count/offset) so this is the backstop, not the
  // wait anyone normally sees.
  egnyteFolder:      (path = '', page)    => req(`/egnyte/folder?path=${encodeURIComponent(path)}${page?.count ? `&count=${page.count}&offset=${page.offset || 0}` : ''}`, { timeoutMs: 60_000 }),
  egnyteFile:        (path, opts)         => reqBlob(`/egnyte/file?path=${encodeURIComponent(path)}`, opts),
  // Same bytes, but asking to VIEW rather than download, so the response carries
  // the file's real content type and the blob can be rendered. The server grants
  // that only for its own allowlist (PDF/image/text) - see routers/egnyte.py.
  egnyteFilePreview: (path)               => reqBlob(`/egnyte/file?path=${encodeURIComponent(path)}&inline=true`),
  egnyteSearch:      (q, folder = '')     => req(`/egnyte/search?q=${encodeURIComponent(q)}&folder=${encodeURIComponent(folder)}`),
  egnyteCreateFolder:(path)               => req('/egnyte/folder', { method: 'POST', body: JSON.stringify({ path }) }),
  egnyteFolderByLink:(link)               => req(`/egnyte/folder-by-link?link=${encodeURIComponent(link)}`, { timeoutMs: 30_000 }),
  egnyteMove:        (path, destination)  => req('/egnyte/fs/move', { method: 'POST', body: JSON.stringify({ path, destination }) }),
  egnyteCopy:        (path, destination)  => req('/egnyte/fs/copy', { method: 'POST', body: JSON.stringify({ path, destination }) }),
  egnyteDelete:      (path)               => req('/egnyte/fs/delete', { method: 'POST', body: JSON.stringify({ path }) }),
  egnyteDescribe:    (path, description)  => req('/egnyte/fs/describe', { method: 'POST', body: JSON.stringify({ path, description }) }),
  // multipart: let the browser set the boundary, never set Content-Type by hand
  egnyteUpload:      (folder, file, opts = {}) => {
    const fd = new FormData();
    fd.append('folder', folder);
    fd.append('file', file);
    return req('/egnyte/upload', { method: 'POST', body: fd, ...opts });
  },
  // ── Egnyte wiring registry (manager+ edits surface->folder mappings in UI) ──
  egnyteWiring:      ()                       => req('/egnyte/wiring'),
  egnyteWiringSet:   (slot, path, scopeId='') => req(`/egnyte/wiring/${encodeURIComponent(slot)}`, { method: 'PUT', body: JSON.stringify({ path, scope_id: scopeId }) }),
  egnyteWiringReset: (slot, scopeId='')       => req(`/egnyte/wiring/${encodeURIComponent(slot)}?scope_id=${encodeURIComponent(scopeId)}`, { method: 'DELETE' }),
  // The signed-in person's OWN work folder - no HR grant, the session
  // decides whose folder it is. Answers {folder: null} when unwired.
  getMyEgnyteFolder: ()                       => req('/egnyte/my-folder'),
  egnytePersonDocs:  (email)                  => req(`/egnyte/person/${encodeURIComponent(email)}`),
  egnytePersonPoint: (email, path)            => req(`/egnyte/person/${encodeURIComponent(email)}/folder`, { method: 'PUT', body: JSON.stringify({ path }) }),
  egnyteFolderGroups:      ()       => req('/egnyte/folder-groups'),
  egnyteFolderGroupOptions:()       => req('/egnyte/folder-groups/options'),
  egnyteFolderGroupPreview:(rule)   => req('/egnyte/folder-groups/preview', { method: 'POST', body: JSON.stringify({ rule }) }),
  egnyteFolderGroupDraft:  (prompt) => req('/egnyte/folder-groups/draft', { method: 'POST', body: JSON.stringify({ prompt }), timeoutMs: 90000 }),
  egnyteFolderGroupCreate: (body)   => req('/egnyte/folder-groups', { method: 'POST', body: JSON.stringify(body) }),
  egnyteFolderGroupDelete: (id)     => req(`/egnyte/folder-groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  egnyteFolderGroupSync:   (id)     => req(`/egnyte/folder-groups/${encodeURIComponent(id)}/sync`, { method: 'POST', timeoutMs: 120000 }),
  // Per-user Egnyte connection - browse with YOUR OWN Egnyte permissions.
  egnyteOauthStart:      () => req('/egnyte-oauth/start', { method: 'POST' }),
  egnyteOauthDisconnect: () => req('/egnyte-oauth/me', { method: 'DELETE' }),
  egnytePersonProvision: (email)              => req(`/egnyte/person/${encodeURIComponent(email)}/provision`, { method: 'POST' }),
  myhrEgnyteDocs:    ()                       => req('/myhr/egnyte-documents'),
  myhrEgnyteFile:    (path)                   => reqBlob(`/myhr/egnyte-documents/file?path=${encodeURIComponent(path)}`),
  myhrEgnyteFilePreview: (path)               => reqBlob(`/myhr/egnyte-documents/file?path=${encodeURIComponent(path)}&inline=true`),
  // ── Step-up MFA (fresh verification before sensitive data) ──
  stepupConfig:  ()      => req('/stepup/config'),
  stepupStatus:  ()      => req('/stepup/status'),
  stepupVerify:  (token) => req('/stepup/verify', { method: 'POST', body: JSON.stringify({ token: token || '' }) }),

  // ── Branding (login-screen accent color, Global Admin-configurable) ──
  // GET is unauthenticated on the backend (the login screen itself needs it
  // pre-login) - req() still works fine here since it just sends no auth
  // header when there's no signed-in account yet.
  getBrandingConfig:    ()        => cachedGet('/branding/config', 300_000),

  // Diagnostics
  reportClientError:    (body)    => req('/client-errors', { method: 'POST', body: JSON.stringify(body) }),
  updateBrandingConfig: (cfg)     => req('/branding/config', { method: 'PUT', body: JSON.stringify(typeof cfg === 'string' ? { accent: cfg } : cfg) }),

  // ── Investor Relations (GP capital management: funds, LPs, calls, distributions) ──
  // List endpoints drop empty/undefined params so filters never send "undefined".
  getIrDashboard:  ()          => req("/investor-relations/dashboard"),
  getIrFunds:      ()          => req("/investor-relations/funds"),
  createIrFund:    (data)      => req("/investor-relations/funds", { method: "POST", body: JSON.stringify(data) }),
  updateIrFund:    (id, data)  => req(`/investor-relations/funds/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteIrFund:    (id)        => req(`/investor-relations/funds/${id}`, { method: "DELETE" }),
  getIrInvestors:      ()          => req("/investor-relations/investors"),
  createIrInvestor:    (data)      => req("/investor-relations/investors", { method: "POST", body: JSON.stringify(data) }),
  updateIrInvestor:    (id, data)  => req(`/investor-relations/investors/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteIrInvestor:    (id)        => req(`/investor-relations/investors/${id}`, { method: "DELETE" }),
  getIrCommitments:    (params = {}) => req(`/investor-relations/commitments?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")))}`),
  createIrCommitment:  (data)      => req("/investor-relations/commitments", { method: "POST", body: JSON.stringify(data) }),
  updateIrCommitment:  (id, data)  => req(`/investor-relations/commitments/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteIrCommitment:  (id)        => req(`/investor-relations/commitments/${id}`, { method: "DELETE" }),
  getIrCapitalCalls:       (params = {}) => req(`/investor-relations/capital-calls?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")))}`),
  createIrCapitalCall:     (data)      => req("/investor-relations/capital-calls", { method: "POST", body: JSON.stringify(data) }),
  updateIrCapitalCall:     (id, data)  => req(`/investor-relations/capital-calls/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  getIrCapitalCallAllocations:    (callId)     => req(`/investor-relations/capital-calls/${callId}/allocations`),
  updateIrCapitalCallAllocation:  (id, data)   => req(`/investor-relations/capital-call-allocations/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  getIrDistributions:      (params = {}) => req(`/investor-relations/distributions?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")))}`),
  createIrDistribution:    (data)      => req("/investor-relations/distributions", { method: "POST", body: JSON.stringify(data) }),
  updateIrDistribution:    (id, data)  => req(`/investor-relations/distributions/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  getIrDistributionAllocations:   (distId)     => req(`/investor-relations/distributions/${distId}/allocations`),
  updateIrDistributionAllocation: (id, data)   => req(`/investor-relations/distribution-allocations/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  getIrCapitalAccounts:       (params = {}) => req(`/investor-relations/capital-accounts?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")))}`),
  getIrCapitalAccountDetail:  (investorId, fundId) => req(`/investor-relations/capital-accounts/${investorId}/${fundId}`),
  getIrDocuments:    (params = {}) => req(`/investor-relations/documents?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")))}`),
  createIrDocument:  (data)      => req("/investor-relations/documents", { method: "POST", body: JSON.stringify(data) }),
  deleteIrDocument:  (id)        => req(`/investor-relations/documents/${id}`, { method: "DELETE" }),
  getIrUpdates:    (params = {}) => req(`/investor-relations/updates?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")))}`),
  createIrUpdate:  (data)      => req("/investor-relations/updates", { method: "POST", body: JSON.stringify(data) }),
  updateIrUpdate:  (id, data)  => req(`/investor-relations/updates/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteIrUpdate:  (id)        => req(`/investor-relations/updates/${id}`, { method: "DELETE" }),
  seedIrDemoData:  ()          => req("/investor-relations/seed-demo-data", { method: "POST" }),
  // Investor portal - GP-side grant/revoke of deal-scoped access, plus the
  // read-only endpoints a granted external investor calls (scoped server-side).
  grantIrPortalAccess:  (investorId, fundId) => req("/investor-relations/portal-access/grant", { method: "POST", body: JSON.stringify({ investorId, fundId }) }),
  revokeIrPortalAccess: (investorId, fundId) => req(`/investor-relations/portal-access/${investorId}/${fundId}`, { method: "DELETE" }),
  getIrPortalMyDeals:   ()       => req("/investor-relations/portal/my-deals"),
  getIrPortalDeal:      (fundId) => req(`/investor-relations/portal/deals/${fundId}`),
  // Live from Intacct (Neil, 11/11/2026): deal = entity, investor = partner equity accounts.
  getIrBookEntities:    ()       => req("/investor-relations/books/entities"),
  getIrBookPartners:    ()       => req("/investor-relations/books/partners"),
  linkIrFundBooks:      (fundId, entity) => req(`/investor-relations/funds/${fundId}/books`, { method: "PUT", body: JSON.stringify({ entity }) }),
  linkIrInvestorBooks:  (investorId, accounts) => req(`/investor-relations/investors/${investorId}/books`, { method: "PUT", body: JSON.stringify({ accounts }) }),
  getIrFundBooks:       (fundId) => req(`/investor-relations/funds/${fundId}/books`),
  setIrMembership:      (fundId, investorId, pct) => req(`/investor-relations/funds/${fundId}/members/${investorId}/membership`, { method: "PUT", body: JSON.stringify({ pct }) }),
  getIrPortalBooks:     ()       => req("/investor-relations/portal/books"),
  removeIrSampleData:   ()       => req("/investor-relations/sample-data/remove", { method: "POST" }),
  getIrFundsBooks:      ()       => req("/investor-relations/funds-books"),
  getIrInvestorBooks:   (investorId) => req(`/investor-relations/investors/${investorId}/books`),
  importIrFromBooks:    (entity) => req("/investor-relations/books/import", { method: "POST", body: JSON.stringify({ entity }) }),

  // ── Construction module ────────────────────────────────────────────────────
  // Media bytes are NOT in this list on purpose: the browser uploads straight to
  // Supabase and only the resulting path is registered through
  // createConstructionMedia. Routing a 100 MB clip through the API would hold it
  // in a gunicorn worker's memory for the length of a jobsite LTE upload.
  // One-time repair, not a sync step. Asana's "Task Progress" is usually a
  // PER-PROJECT field, so each project's "Waiting" arrived with its own option
  // gid and minted its own row. Idempotent - a no-op once merged.
  dedupeTaskCustomStatuses: () => req("/tasks/meta/custom-statuses/dedupe", { method: "POST" }),

  getConstructionOverview: () => req("/construction/overview"),
  getConstructionProjects: () => req("/construction/projects"),
  createConstructionProject: (data) => req("/construction/projects", { method: "POST", body: JSON.stringify(data) }),
  // Project-based weather (Neil, 10/30/2026): every active jobsite's sky, see construction_weather.py
  getConstructionWeather: (units = "imperial") => req(`/construction/weather?units=${units}`),
  getConstructionReviewQueue: () => req("/construction/review-queue"),
  getConstructionReports: (projectId) => req(`/construction/projects/${projectId}/reports`),
  generateConstructionReport: (projectId, data) => req(`/construction/projects/${projectId}/reports/generate`, { method: "POST", body: JSON.stringify(data) }),
  updateConstructionReport: (reportId, data) => req(`/construction/reports/${reportId}`, { method: "PATCH", body: JSON.stringify(data) }),
  publishConstructionReport: (reportId) => req(`/construction/reports/${reportId}/publish`, { method: "POST" }),
  // reqBlob, not a plain link: the endpoint is bearer-authenticated, and an
  // <a href> carries no Authorization header - it would just 401.
  exportConstructionReportPdf: (reportId) => reqBlob(`/construction/reports/${reportId}/pdf`),
  getConstructionLogs:  (projectId) => req(`/construction/projects/${projectId}/logs`),
  // `opts.headers` (field offline, 11/03/2026): the outbox's Idempotency-Key
  // rides here, so a resend of a write that landed is answered, not repeated
  // (backend/idempotency.py, docs/Offline.md).
  startConstructionLog: (projectId, data, opts = {}) => req(`/construction/projects/${projectId}/logs`, { method: "POST", body: JSON.stringify(data), headers: opts.headers }),
  updateConstructionLog: (logId, data, opts = {}) => req(`/construction/logs/${logId}`, { method: "PATCH", body: JSON.stringify(data), headers: opts.headers }),
  submitConstructionLog: (logId) => req(`/construction/logs/${logId}/submit`, { method: "POST" }),
  reviewConstructionLog: (logId, data) => req(`/construction/logs/${logId}/review`, { method: "POST", body: JSON.stringify(data) }),
  getConstructionMedia: (logId) => req(`/construction/logs/${logId}/media`),
  createConstructionMedia: (logId, data, opts = {}) => req(`/construction/logs/${logId}/media`, { method: "POST", body: JSON.stringify(data), headers: opts.headers }),
  deleteConstructionMedia: (mediaId) => req(`/construction/media/${mediaId}`, { method: "DELETE" }),
  // Milestones, RFIs and submittals share one set of endpoints - `kind` is one
  // of 'milestones' | 'rfis' | 'submittals'. Namespaced under /register/ so the
  // wildcard segment cannot shadow /projects/{id}/reports or /reports/{id};
  // route matching is registration-ordered and that would break silently.
  getConstructionRegister: (projectId, kind) => req(`/construction/projects/${projectId}/register/${kind}`),
  createConstructionRegisterItem: (projectId, kind, data) => req(`/construction/projects/${projectId}/register/${kind}`, { method: "POST", body: JSON.stringify(data) }),
  updateConstructionRegisterItem: (kind, id, data) => req(`/construction/register/${kind}/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteConstructionRegisterItem: (kind, id) => req(`/construction/register/${kind}/${id}`, { method: "DELETE" }),

  // IT / UniFi network dashboard. These previously lived in IT.jsx as direct
  // fetches to VITE_API_BASE with a self-acquired MSAL Bearer token, which broke
  // in cookie mode (no Bearer exists -> 401 "Missing or invalid Authorization
  // header"). Routed through req() they ride whichever auth mode is active.
  unifiOverview:  ()       => req("/unifi/overview", { timeoutMs: 20_000 }),
  unifiStats:     (siteId) => req(`/unifi/stats?siteId=${encodeURIComponent(siteId)}`, { timeoutMs: 20_000 }),
  unifiExportCsv: (siteId) => reqBlob(`/unifi/export/csv?siteId=${encodeURIComponent(siteId)}`),

  // Task module: how THIS user has arranged the columns of each list view
  // (order + widths). Personal, and never a reason to block a screen - the
  // caller falls back to the default columns when these fail.
  getTaskTablePrefs:   ()             => req("/task-prefs"),
  saveTaskTablePrefs:  (table, data)  => req(`/task-prefs/${encodeURIComponent(table)}`, { method: "PUT", body: JSON.stringify(data) }),
  resetTaskTablePrefs: (table)        => req(`/task-prefs/${encodeURIComponent(table)}`, { method: "DELETE" }),
  resetTaskTableColumns: ()           => req("/task-prefs/reset-columns", { method: "POST" }),

  // Guided-tour "seen" state - server-side so it follows the PERSON, not the
  // browser (a localStorage flag re-triggered the auto-tour on every new
  // browser/machine for the same user).
  getToursSeen:  ()      => req("/tours"),
  markTourSeen:  (tour)  => req(`/tours/${encodeURIComponent(tour)}/seen`, { method: "POST" }),

  // Nexus Assistant (Phase 0) - see backend/ai_assistant.py
  askAssistant:            (data) => req("/assistant/ask", { method: "POST", body: JSON.stringify(data), timeoutMs: AI_TIMEOUT_MS }),

  // HR & Compliance Reminders timing - see backend/hr_reminder_config.py
  getHrReminderSettings:    ()     => req("/hr-reminder-settings"),
  updateHrReminderSettings: (data) => req("/hr-reminder-settings", { method: "PUT", body: JSON.stringify(data) }),
  // Equipment Reminders timing - see backend/equipment_reminder_config.py
  getEquipmentReminderSettings:    ()     => req("/equipment-reminder-settings"),
  updateEquipmentReminderSettings: (data) => req("/equipment-reminder-settings", { method: "PUT", body: JSON.stringify(data) }),
  // Settings > Global > Security (backend/security_config.py). GET is
  // administrator+, PUT is Global Admin only; a null value resets to default.
  getSecuritySettings:    ()                        => req('/security-settings'),
  updateSecuritySettings: (values, confirmWeaken)   => req('/security-settings', { method: 'PUT', body: JSON.stringify({ values, confirmWeaken: !!confirmWeaken }) }),
  // Settings > Branding & Policies (Sep 26) - email theme + editable sign-in policy
  getEmailTheme:      ()     => req('/branding/email-theme'),
  updateEmailTheme:   (data) => req('/branding/email-theme', { method: 'PUT', body: JSON.stringify(data) }),
  previewEmailTheme:  (data) => req('/branding/email-theme/preview', { method: 'POST', body: JSON.stringify(data) }),
  policyConfig:       ()     => req('/policy/config'),
  policySaveDraft:    (data) => req('/policy/draft', { method: 'PUT', body: JSON.stringify(data) }),
  policyDiscardDraft: ()     => req('/policy/draft', { method: 'DELETE' }),
  policyPublish:      (data) => req('/policy/publish', { method: 'POST', body: JSON.stringify(data) }),
  policyReport:       ()     => req('/policy/report'),
  policyReportCsv:    (status = 'not_accepted') => reqBlob(`/policy/report.csv?status=${status}`),
  // Workforce Analytics saved team views (routers/workforce_views.py).
  workforceViews:        ()               => req('/timeclock/workforce-views'),
  workforceViewOptions:  ()               => req('/timeclock/workforce-views/options'),
  workforceViewPreview:  (criteria)       => req('/timeclock/workforce-views/preview', { method: 'POST', body: JSON.stringify({ criteria }) }),
  workforceViewCreate:   (data)           => req('/timeclock/workforce-views', { method: 'POST', body: JSON.stringify(data) }),
  workforceViewUpdate:   (id, data)       => req(`/timeclock/workforce-views/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  workforceViewDelete:   (id)             => req(`/timeclock/workforce-views/${id}`, { method: 'DELETE' }),

  // ── Weather widget (Sep 29) - Open-Meteo through the API, see routers/weather.py ──
  weather:          (lat, lon, units = 'imperial') => req(`/weather?lat=${lat}&lon=${lon}&units=${units}`),
  weatherHere:      ({ lat, lon, zone = '' } = {}) => req(`/weather/here?zone=${encodeURIComponent(zone)}${lat == null ? '' : `&lat=${lat}&lon=${lon}`}`),
  weatherPlaces:    (q)         => req(`/weather/places?q=${encodeURIComponent(q)}`),
  // Markets & Rates (12/21/2026) - backend/routers/markets.py
  markets:          ()          => req('/markets'),
  saveRefiSpread:   (pct)       => req('/markets/refi-spread', { method: 'PUT', body: JSON.stringify({ pct }) }),
  weatherPlaceName: (lat, lon)  => req(`/weather/place-name?lat=${lat}&lon=${lon}`),

  // ── Timecard Notes column (Charmi, Sep 29) - manager/HR note per day; read
  //    back as `notes` on timePayroll ──
  timeSetTimecardNote: (email, date, note) => req('/timeclock/timecard-notes', { method: 'PUT', body: JSON.stringify({ email, date, note }) }),
  // The employee's own note on a day of their timecard (Neil, Oct 12) - read
  // back as `notes[date].employeeNote` on timeMyPayroll and timePayroll.
  timeSetMyTimecardNote: (date, note) => req('/timeclock/my-timecard-notes', { method: 'PUT', body: JSON.stringify({ date, note }) }),

  // ── Work site from a Google Maps link (Sep 30) - the point in a pasted link
  //    or coordinates (short links opened server-side), and a check of recent
  //    punches against a proposed fence before it is saved ──
  resolveWorkSiteLink: (link) => req('/hr/work-sites/resolve-link', { method: 'POST', body: JSON.stringify({ link }) }),
  workSiteFenceCheck:  ({ lat, lng, radiusM, siteId = '' }) => req(`/hr/work-sites/fence-check?lat=${lat}&lng=${lng}&radius_m=${Math.round(radiusM || 150)}&site_id=${encodeURIComponent(siteId)}`),

  // ── Time Clock company settings (Charmi, Sep 30) - read by Settings > Global
  //    Settings > Time Clock; the matching *Set calls are above ──
  // Pay rules per company (Oct 23): `company` reads or saves that company's own; '' the default for every company.
  timeRoundingGet:     (company = '') => req(`/timeclock/payroll/rounding${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  timeAutoLunchGet:    (company = '') => req(`/timeclock/payroll/autolunch${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  timeBreakPolicyGet:  (company = '') => req(`/timeclock/payroll/breakpolicy${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  // Payroll Export Codes (Oct 17): one company's pay item names for the
  // QuickBooks IIF and Intacct memo; codes {} is Reset to Default.
  timeExportCodesGet:  (company) => req(`/timeclock/payroll/export-codes?company=${encodeURIComponent(company || '')}`),
  // quickbooksCompanyName (Oct 19): the IIF header's company; undefined leaves it, '' clears it.
  // quickbooksCreateTime (Charmi, 11/03/2026): the TIMERHDR's COMPANYCREATETIME, same semantics.
  timeExportCodesSet:  (company, codes, quickbooksCompanyName, quickbooksCreateTime, quickbooksBlankJob, quickbooksTimerHeader) => req('/timeclock/payroll/export-codes', { method: 'PUT', body: JSON.stringify({ company, codes, quickbooksCompanyName, quickbooksCreateTime, quickbooksBlankJob, quickbooksTimerHeader }) }),
  // Shift differentials + call-back pay (Oct 17): one company's rule, off by default.
  timePremiumsGet:     (company) => req(`/timeclock/payroll/premiums?company=${encodeURIComponent(company || '')}`),
  timePremiumsSet:     (company, cfg) => req('/timeclock/payroll/premiums', { method: 'PUT', body: JSON.stringify({ ...cfg, company }) }),
  // ── Shifts rebuild (Oct 2026, CONTRACT.md): the unshared-change count across
  //    the whole schedule, the saved group order, the request settings on
  //    their own, and the manager's time-off list over a date range ──
  timeSchedUnshared:   (start = '', end = '', groupId = '') => req(`/timeclock/schedule/unshared?start=${start}&end=${end}${groupId ? `&group_id=${encodeURIComponent(groupId)}` : ''}`),
  timeShiftGroupOrder: (ids)       => req('/timeclock/shift-groups/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  // ── Accounting > Reports, batch of 10/02 (Charmi, Neil): the journal list
  //    for the Journals filter ({available, journals}; available false = the
  //    accounting app has no list yet), and the Flux Analysis explanation
  //    notes kept per entity set, account and period ──
  getAccountingJournals:   ()               => cachedGet('/accounting/journals', 300_000),
  // Oct 23 (CR-12): Records > General Ledger Accounts - the chart ({source, accounts}).
  getAccountingAccounts:   ()               => req('/accounting/accounts'),
  // Oct 23 (CR-10): Audit & Insights > Manual Journal Entries - who keyed each entry, read from Intacct.
  getManualJournalEntries: ({ from, to, locations = [], journals = [], user = '', edited = true }) =>
    req(`/accounting/manual-entries?from=${from}&to=${to}${locations.length ? `&locations=${encodeURIComponent(locations.join(','))}` : ''}${journals.length ? `&journals=${encodeURIComponent(journals.join(','))}` : ''}${user ? `&user=${encodeURIComponent(user)}` : ''}${edited ? '' : '&edited=false'}`, { timeoutMs: 120_000 }),
  getAccountingFluxNotes:  (entity, period) => req(`/accounting/flux-notes?entity=${encodeURIComponent(entity || 'all')}&period=${encodeURIComponent(period)}`),
  saveAccountingFluxNote:  (body)           => req('/accounting/flux-notes', { method: 'PUT', body: JSON.stringify(body) }),
  // Accounting > Tax Returns (Neil, 12/22/2026): what each company files, the CPA's numbers, notes and estimates, and a person's own line for an account.
  getAccountingTaxReturns: (year)           => req(`/accounting/tax-returns?year=${year}`),
  saveAccountingTaxProfile: (code, body)    => req(`/accounting/tax-returns/profiles/${encodeURIComponent(code)}`, { method: 'PUT', body: JSON.stringify(body) }),
  saveAccountingTaxReturn: (code, year, body) => req(`/accounting/tax-returns/${encodeURIComponent(code)}/${year}`, { method: 'PUT', body: JSON.stringify(body) }),
  saveAccountingTaxLines:  (body)           => req('/accounting/tax-lines', { method: 'PUT', body: JSON.stringify(body) }),

  // ── Accounting, Oct 2 (Charmi and Neil, 10/01 call) ──
  // Budget per entity and year (contract B1/B2 through the backend proxy).
  // A 501 means the accounting app has not shipped the route yet.
  getAccountingBudget:  (location, year, source = '') => req(`/accounting/budgets?location=${encodeURIComponent(location)}&year=${year}${source ? `&source=${source}` : ''}`),
  saveAccountingBudget: (body) => req('/accounting/budgets', { method: 'PUT', body: JSON.stringify(body) }),
  // Vendors and customers as Intacct has them (contract V1), and the change
  // requests Nexus keeps for them.
  getAccountingPartners:        (kind, q = '') => req(`/accounting/partners?kind=${encodeURIComponent(kind)}${q ? `&q=${encodeURIComponent(q)}` : ''}`),
  getAccountingPartnerChanges:  (status = '', kind = '') => req(`/accounting/partners/changes?status=${encodeURIComponent(status)}&kind=${encodeURIComponent(kind)}`),
  createAccountingPartnerChange: (body) => req('/accounting/partners/changes', { method: 'POST', body: JSON.stringify(body) }),
  decideAccountingPartnerChange: (id, decision, note = '') => req(`/accounting/partners/changes/${encodeURIComponent(id)}/${decision}`, { method: 'POST', body: JSON.stringify({ note }) }),
  // Many at once, Clean Up, and Check In Intacct (Neil, 12/29/2026).
  createAccountingPartnerChanges: (body) => req('/accounting/partners/changes/bulk', { method: 'POST', body: JSON.stringify(body) }),
  decideAccountingPartnerChanges: (ids, decision, note = '') => req('/accounting/partners/changes/decide', { method: 'POST', body: JSON.stringify({ ids, decision, note }) }),
  checkAccountingPartnerChange: (id) => req(`/accounting/partners/changes/${encodeURIComponent(id)}/check`, { method: 'POST' }),
  getAccountingPartnerCleanup:  (kind, check = '') => req(`/accounting/partners/cleanup?kind=${encodeURIComponent(kind)}${check ? `&check=${encodeURIComponent(check)}` : ''}`),
  // format 'intacct' (approved vendors): Intacct's vendor import file (item 15, 10/27).
  exportAccountingPartnerChanges: (status = 'approved', kind = '', format = '') => reqBlob(`/accounting/partners/changes/export.csv?status=${status}${kind ? `&kind=${kind}` : ''}${format ? `&format=${format}` : ''}`),
  // One vendor or customer drilled into (Charmi, 10/16): the record, its
  // change requests and its ledger activity.
  getAccountingPartnerRecord:   (kind, id) => req(`/accounting/partners/record/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`),
  // The monthly payroll allocation entry: the mapping, a preview for a month,
  // the runs kept, and a run as an Intacct GL import CSV or a workbook.
  getAllocationsMap:    () => req('/accounting/allocations/map'),
  saveAllocationsMap:   (map) => req('/accounting/allocations/map', { method: 'PUT', body: JSON.stringify(map) }),
  previewAllocations:   (month) => req(`/accounting/allocations/preview?month=${month}`, { timeoutMs: 120_000 }),
  getAllocationRuns:    () => req('/accounting/allocations/runs'),
  saveAllocationRun:    (body) => req('/accounting/allocations/runs', { method: 'POST', body: JSON.stringify(body) }),
  deleteAllocationRun:  (id) => req(`/accounting/allocations/runs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  allocationRunCsv:     (id) => reqBlob(`/accounting/allocations/runs/${encodeURIComponent(id)}/export.csv`),
  allocationRunExcel:   (id) => reqBlob(`/accounting/allocations/runs/${encodeURIComponent(id)}/export.xlsx`),
  // Payroll for the period as an Intacct GL import (same layout), next to the
  // QuickBooks IIF on the team timecard.
  timeExportIntacct:    (start, end, { journal = 'PYRJ', expense = '', clearing = '', location = '' } = {}) =>
    reqBlob(`/timeclock/export-intacct.csv?start=${start || ''}&end=${end || ''}&journal=${encodeURIComponent(journal)}&expense=${encodeURIComponent(expense)}&clearing=${encodeURIComponent(clearing)}&location=${encodeURIComponent(location)}`),
  // Accounting > Import Hub, Payroll Hours card (Neil, 10/15): the period's
  // hours by pay class (no pay) for one company, optionally approved time
  // sheets only, and the QuickBooks IIF with the same filters. The IIF is
  // finalized time sheets only unless finalizedOnly is false (a -DRAFT file, Oct 19).
  timeExportHours:      (start, end, { company = '', approvedOnly = false, finalizedOnly = false } = {}) =>
    req(`/timeclock/export-hours?start=${start || ''}&end=${end || ''}&company=${encodeURIComponent(company)}&approved_only=${approvedOnly ? 'true' : 'false'}&finalized_only=${finalizedOnly ? 'true' : 'false'}`, { timeoutMs: 120_000 }),
  // createTime (10/27 call item 02): the COMPANYCREATETIME from her QuickBooks Timer Lists export; '' keeps 0.
  timeExportIifFor:     (start, end, { company = '', approvedOnly = false, finalizedOnly = true, createTime = '' } = {}) =>
    reqBlob(`/timeclock/export.iif?start=${start || ''}&end=${end || ''}&company=${encodeURIComponent(company)}&approved_only=${approvedOnly ? 'true' : 'false'}&finalized_only=${finalizedOnly ? 'true' : 'false'}${createTime ? `&create_time=${encodeURIComponent(createTime)}` : ''}`, { timeoutMs: 120_000 }),
  // Import Hub > Bank Statement to Intacct (Charmi, 10/27 call item 01): the
  // team's statement rules - matched in the browser, kept here.
  getStatementRules:    () => req('/accounting/import-hub/rules'),
  createStatementRule:  (body) => req('/accounting/import-hub/rules', { method: 'POST', body: JSON.stringify(body) }),
  updateStatementRule:  (id, body) => req(`/accounting/import-hub/rules/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteStatementRule:  (id) => req(`/accounting/import-hub/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Accounting > Loans & Financing (Oct 2): loans proposed from the ledger's
  // liability accounts, the ledger-driven review (balances, principal and
  // interest paid, NOI, DSCR) for a month, and the typed fields (rate,
  // maturity, covenant) saved to the same fin_loans row Data > Loans edits.
  createLoansFromLedger: (body) => req('/accounting/loans/create', { method: 'POST', body: JSON.stringify(body) }),
  updateLoan:            (id, month, body) => req(`/accounting/loans/${encodeURIComponent(id)}?month=${encodeURIComponent(month)}`, { method: 'PUT', body: JSON.stringify(body) }),
  // Oct 6 (Charmi and Neil, 10/03-10/04): the review for a window (from / to,
  // as of today by default) and the entities picked; the scan of the active
  // entities as of a date; a manual loan; the accounts a loan can be wired
  // to; and the ledger lines behind a loan (drill-down and payment history).
  getLoansReview:        ({ from = '', to = '', entities = [] } = {}) => req(`/accounting/loans/review?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}), ...(entities.length ? { entities: entities.join(',') } : {}) })}`),
  getLoanProposalsAsOf:  ({ asof = '', entities = [], historical = false } = {}) => req(`/accounting/loans/proposals?${new URLSearchParams({ ...(asof ? { asof } : {}), ...(entities.length ? { entities: entities.join(',') } : {}), ...(historical ? { historical: 'true' } : {}) })}`),
  createManualLoan:      (body) => req('/accounting/loans/manual', { method: 'POST', body: JSON.stringify(body) }),
  getLoanAccounts:       (entity, to = '') => req(`/accounting/loans/accounts?entity=${encodeURIComponent(entity)}${to ? `&to=${encodeURIComponent(to)}` : ''}`),
  getLoanHistory:        (id, { from = '', to = '', interest = '' } = {}) => req(`/accounting/loans/${encodeURIComponent(id)}/history?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}), ...(interest ? { interest } : {}) })}`),
  // MRI > Leasing > Set Up From the Ledger: one lease per (entity, customer)
  // with rent postings in the last twelve months, created through the same
  // path as New Lease.
  createLeasesFromLedger: (body) => req('/accounting/leasing/from-ledger/create', { method: 'POST', body: JSON.stringify(body) }),
  // People > onboarding / offboarding / leave checklists (hr_checklists.py).
  // The owner of a step (manager, IT, the new hire) ticks it from My HR via
  // getMyChecklistSteps + updateChecklistItem without an hr grant.
  getChecklistMeta:       ({ entityId = '', roleId = '' } = {}) => req(`/hr/checklists/meta?entity_id=${encodeURIComponent(entityId)}&role_id=${encodeURIComponent(roleId)}`),
  saveChecklistStepDepartments: (entityId, departmentIds) => req(`/hr/checklists/step-departments?entity_id=${encodeURIComponent(entityId || '')}`, { method: 'PUT', body: JSON.stringify({ department_ids: departmentIds }) }),
  getEmployeeChecklists:  (empId)     => req(`/hr/checklists/employee/${empId}`),
  startChecklist:         (empId, d)  => req(`/hr/checklists/employee/${empId}`, { method: 'POST', body: JSON.stringify(d) }),
  // everything: the finished steps' tasks go too (a test, a duplicate, a mistake).
  cancelChecklist:        (id, everything = false) => req(`/hr/checklists/${id}/cancel`, { method: 'POST', body: JSON.stringify({ everything }) }),
  reopenChecklist:        (id)        => req(`/hr/checklists/${id}/reopen`, { method: 'POST' }),
  updateChecklistItem:    (id, d)     => req(`/hr/checklists/items/${id}`, { method: 'PATCH', body: JSON.stringify(d) }),
  addChecklistComment:    (id, body)  => req(`/hr/checklists/items/${id}/comments`, { method: 'POST', body: JSON.stringify({ body }) }),
  getMyChecklistSteps:    ()          => req('/hr/checklists/mine'),
  getChecklistProgress:   ()          => req('/hr/checklists/progress'),
  getChecklistBoard:      ()          => req('/hr/checklists/board'),
  getChecklistTemplates:  (entityId = '') => req(`/hr/checklists/templates?entity_id=${encodeURIComponent(entityId)}`),
  saveChecklistTemplate:  (kind, entityId, d) => req(`/hr/checklists/templates/${kind}?entity_id=${encodeURIComponent(entityId || '')}`, { method: 'PUT', body: JSON.stringify(d) }),
  resetChecklistTemplate: (kind, entityId) => req(`/hr/checklists/templates/${kind}?entity_id=${encodeURIComponent(entityId || '')}`, { method: 'DELETE' }),
  getChecklistOwners:     (entityId = '') => req(`/hr/checklists/owners?entity_id=${encodeURIComponent(entityId)}`),
  // Copy steps between companies, and a job role's own steps (Neil, Oct 19).
  copyChecklistTemplates: (d)         => req('/hr/checklists/templates/copy', { method: 'POST', body: JSON.stringify(d) }),
  getRoleChecklistRoles:  ()          => req('/hr/checklists/role-templates'),
  getRoleChecklist:       (roleId)    => req(`/hr/checklists/role-templates/${roleId}`),
  saveRoleChecklist:      (roleId, kind, items) => req(`/hr/checklists/role-templates/${roleId}/${kind}`, { method: 'PUT', body: JSON.stringify({ items }) }),
  // Copy another role's steps into this one (Neil, Oct 22): { from_role_id, kinds, mode: append | replace }.
  copyRoleChecklist:      (roleId, d) => req(`/hr/checklists/role-templates/${roleId}/copy`, { method: 'POST', body: JSON.stringify(d) }),
  // Where a company's checklist tasks go (Neil, Oct 22): { place: { default | kind: { projectId, sectionId } }, move }.
  getChecklistTaskPlace:  (entityId) => req(`/hr/checklists/task-place?entity_id=${encodeURIComponent(entityId || '')}`),
  saveChecklistTaskPlace: (entityId, d) => req(`/hr/checklists/task-place?entity_id=${encodeURIComponent(entityId || '')}`, { method: 'PUT', body: JSON.stringify(d) }),
  // Onboarding Audit of people already here (Neil, Oct 22): who has no record, start (at most 50 per call), the CSV record.
  getChecklistAuditCandidates: (entityId) => req(`/hr/checklists/audit/candidates?entity_id=${encodeURIComponent(entityId || '')}`),
  startOnboardingAudits:  (employeeIds) => req('/hr/checklists/audit', { method: 'POST', body: JSON.stringify({ employee_ids: employeeIds }) }),
  downloadChecklistRecord: (id)      => reqBlob(`/hr/checklists/${id}/record.csv`),
  // Accounting > Loans (Charmi and Neil, Oct 6): an amortization schedule per
  // loan (built or the bank's file) and saved rate stress scenarios
  // (routers/accounting_loan_plans.py).
  getLoanSchedule:         (loanId)       => req(`/accounting/loan-plans/${encodeURIComponent(loanId)}/schedule`),
  saveLoanSchedule:        (loanId, body) => req(`/accounting/loan-plans/${encodeURIComponent(loanId)}/schedule`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteLoanSchedule:      (loanId, which = 'build') => req(`/accounting/loan-plans/${encodeURIComponent(loanId)}/schedule?which=${which}`, { method: 'DELETE' }),
  getLoanStressScenarios:  (loanId)       => req(`/accounting/loan-plans/${encodeURIComponent(loanId)}/scenarios`),
  saveLoanStressScenario:  (loanId, body) => req(`/accounting/loan-plans/${encodeURIComponent(loanId)}/scenarios`, { method: 'POST', body: JSON.stringify(body) }),
  deleteLoanStressScenario: (loanId, id)  => req(`/accounting/loan-plans/${encodeURIComponent(loanId)}/scenarios/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Accounting > Reporting > MRE, monthly recurring expenses (Oct 6,
  // routers/accounting_mre.py): the grid of expected against paid (paid read
  // from the ledger), the lines, and From the Ledger (a background scan
  // polled like the leases one: 202 with the progress until the result).
  getMreGrid:          (year, entities = []) => req(`/accounting/mre/grid?year=${year}${entities.length ? `&entities=${encodeURIComponent(entities.join(','))}` : ''}`),
  createMreLine:       (body)     => req('/accounting/mre/lines', { method: 'POST', body: JSON.stringify(body) }),
  updateMreLine:       (id, body) => req(`/accounting/mre/lines/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  setMreNotes:         (id, notes) => req(`/accounting/mre/lines/${encodeURIComponent(id)}/notes`, { method: 'PUT', body: JSON.stringify({ notes }) }),
  endMreLine:          (id, endDate) => req(`/accounting/mre/lines/${encodeURIComponent(id)}/end`, { method: 'POST', body: JSON.stringify({ endDate }) }),
  deleteMreLine:       (id)       => req(`/accounting/mre/lines/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getMreVendor:        (vendorId) => req(`/accounting/mre/vendors/${encodeURIComponent(vendorId)}`),
  getMreProposals:     (min = 3, entities = []) => req(`/accounting/mre/from-ledger/proposals?min=${min}${entities.length ? `&entities=${encodeURIComponent(entities.join(','))}` : ''}`),
  createMreFromLedger: (body)     => req('/accounting/mre/from-ledger/create', { method: 'POST', body: JSON.stringify(body) }),
  // Oct 22: one line's row (the in-place refresh after a save), the shared
  // MRI / MRE settings, the Possibly Ended check, and a vendor's Egnyte folder.
  getMreGridRows:      (year, ids = []) => req(`/accounting/mre/grid?year=${year}&ids=${encodeURIComponent(ids.join(','))}`),
  getRecurringSettings:  () => req('/accounting/mre/settings'),
  saveRecurringSettings: (body) => req('/accounting/mre/settings', { method: 'PUT', body: JSON.stringify(body) }),
  runRecurringStaleCheck: () => req('/accounting/mre/stale-check', { method: 'POST' }),
  // 10/27: whether that check (or the one a new months setting started) has finished.
  getRecurringStaleCheck: () => req('/accounting/mre/stale-check'),
  suggestMreEgnyteFolder: (vendor, entity = '') => req(`/accounting/mre/egnyte-suggest?vendor=${encodeURIComponent(vendor)}${entity ? `&entity=${encodeURIComponent(entity)}` : ''}`, { timeoutMs: 60_000 }),

  // PFS file lock + Affiliated Entities + an executive profile per borrower
  // (Charmi, 10/04). routers/pfs_access.py, routers/pfs_affiliates.py.
  getPfsAccessStatus:    ()          => req('/pfs-access/status'),
  requestPfsCode:        (id)        => req(`/pfs-access/files/${encodeURIComponent(id)}/code`, { method: 'POST' }),
  verifyPfsCode:         (id, code)  => req(`/pfs-access/files/${encodeURIComponent(id)}/verify`, { method: 'POST', body: JSON.stringify({ code }) }),
  lockPfsFile:           (id)        => req(`/pfs-access/files/${encodeURIComponent(id)}/lock`, { method: 'POST' }),
  getPfsAccessLog:       (id = '')   => req(`/pfs-access/log${id ? `?profile_id=${encodeURIComponent(id)}` : ''}`),
  getPfsAffiliatesMeta:  ()          => req('/pfs/affiliates/meta'),
  getPfsAffiliates:      (id)        => req(`/pfs/profiles/${encodeURIComponent(id)}/affiliates`),
  addPfsAffiliate:       (id, body)  => req(`/pfs/profiles/${encodeURIComponent(id)}/affiliates`, { method: 'POST', body: JSON.stringify(body) }),
  updatePfsAffiliate:    (id, aid, body) => req(`/pfs/profiles/${encodeURIComponent(id)}/affiliates/${encodeURIComponent(aid)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deletePfsAffiliate:    (id, aid)   => req(`/pfs/profiles/${encodeURIComponent(id)}/affiliates/${encodeURIComponent(aid)}`, { method: 'DELETE' }),
  reorderPfsAffiliates:  (id, ids)   => req(`/pfs/profiles/${encodeURIComponent(id)}/affiliates-order`, { method: 'PUT', body: JSON.stringify({ ids }) }),
  getPfsExecutiveProfiles: (id)      => req(`/pfs/profiles/${encodeURIComponent(id)}/executive-profiles`),
  savePfsExecutiveProfile: (id, key, text) => req(`/pfs/profiles/${encodeURIComponent(id)}/executive-profiles`, { method: 'PUT', body: JSON.stringify({ key, text }) }),
  // MRI > Leasing (Charmi, Oct 6): the rent roll narrowed to entities /
  // customers, a tenant's customer record (the popover), the team's note per
  // lease, and the ledger sync (link leases to customers, add new tenants).
  getLeasingRentRollFor:  (year, { entities = [], customers = [] } = {}) => req(`/leasing/rent-roll?year=${year}${entities.length ? `&entities=${encodeURIComponent(entities.join(','))}` : ''}${customers.length ? `&customers=${encodeURIComponent(customers.join(','))}` : ''}`, { timeoutMs: 120_000 }),   // ~110 ledger reads on a cold cache (11/25)
  getLeasingCustomer:     (code) => req(`/leasing/customers/${encodeURIComponent(code)}`),
  setLeasingNote:         (id, note) => req(`/leasing/leases/${encodeURIComponent(id)}/note`, { method: 'PUT', body: JSON.stringify({ note }) }),
  syncLeasingFromLedger:  () => req('/accounting/leasing/sync', { method: 'POST' }),
  // Marketing > Google Business Profile (backend/routers/marketing_gbp.py).
  // A location is addressed by its Google number (the 123 of locations/123).
  getReviewBonus: (month) => req(`/marketing/review-bonus?month=${month}`),
  getReviewBonusLocations: () => req('/marketing/review-bonus/locations'),
  decideReviewBonus: (d) => req('/marketing/review-bonus/decisions', { method: 'POST', body: JSON.stringify(d) }),
  addReviewBonusYelp: (d) => req('/marketing/review-bonus/yelp', { method: 'POST', body: JSON.stringify(d) }),
  deleteReviewBonusYelp: (id) => req(`/marketing/review-bonus/yelp/${id}`, { method: 'DELETE' }),
  getReviewBonusSettings: () => req('/marketing/review-bonus/settings'),
  saveReviewBonusSettings: (d) => req('/marketing/review-bonus/settings', { method: 'PUT', body: JSON.stringify(d) }),
  exportReviewBonus: (month) => reqBlob(`/marketing/review-bonus/export?month=${month}`),
  closeReviewBonus: (month) => req('/marketing/review-bonus/close', { method: 'POST', body: JSON.stringify({ month }), timeoutMs: 120_000 }),
  sendReviewBonus: (month) => req('/marketing/review-bonus/send', { method: 'POST', body: JSON.stringify({ month }), timeoutMs: 120_000 }),
  sendMeReviewBonus: (month) => req('/marketing/review-bonus/send-me', { method: 'POST', body: JSON.stringify({ month }) }),
  getGbpStatus: () => req('/marketing/gbp/status'),
  startGbpConnect: () => req('/marketing/gbp/oauth/start', { method: 'POST' }),
  disconnectGbp: () => req('/marketing/gbp/connection', { method: 'DELETE' }),
  syncGbp: () => req('/marketing/gbp/sync', { method: 'POST', timeoutMs: 180_000 }),   // may wait on a running sync, then pull performance
  getGbpLocations: () => req('/marketing/gbp/locations'),
  mapGbpLocation: (key, facility) => req(`/marketing/gbp/locations/${key}/facility`, { method: 'PATCH', body: JSON.stringify({ facility }) }),
  setGbpLocationExcluded: (key, excluded) => req(`/marketing/gbp/locations/${key}/excluded`, { method: 'PATCH', body: JSON.stringify({ excluded }) }),
  updateGbpListing: (key, changes) => req(`/marketing/gbp/locations/${key}/listing`, { method: 'PATCH', body: JSON.stringify(changes) }),
  getGbpReviews: ({ replied = '', location = '', q = '', limit = 200, offset = 0, group = '', facility = '', sort = 'newest', rating = '' } = {}) =>
    req(`/marketing/gbp/reviews?${new URLSearchParams({ replied, location, q, limit: String(limit), offset: String(offset), group, facility, sort, rating: String(rating || 0) })}`),
  getGbpReviewFeed: (group = '') => req(`/marketing/gbp/reviews/feed?${new URLSearchParams({ group })}`),
  replyGbpReview: (id, text) => req(`/marketing/gbp/reviews/${id}/reply`, { method: 'PUT', body: JSON.stringify({ text }) }),
  deleteGbpReply: (id) => req(`/marketing/gbp/reviews/${id}/reply`, { method: 'DELETE' }),
  getGbpListingHistory: (key) => req(`/marketing/gbp/locations/${key}/history`),
  getGbpReviewHistory: (id) => req(`/marketing/gbp/reviews/${id}/history`),
  getGbpSummary: () => req('/marketing/gbp/summary'),
  getGbpPerformance: ({ start, end, location = '', group = '', facility = '' }) => req(`/marketing/gbp/performance?${new URLSearchParams({ start, end, location, group, facility })}`),
  getGbpPosts: (key) => req(`/marketing/gbp/locations/${key}/posts`),
  createGbpPost: (key, d) => req(`/marketing/gbp/locations/${key}/posts`, { method: 'POST', body: JSON.stringify(d) }),
  updateGbpPost: (key, id, d) => req(`/marketing/gbp/locations/${key}/posts/${id}`, { method: 'PATCH', body: JSON.stringify(d) }),
  deleteGbpPost: (key, id) => req(`/marketing/gbp/locations/${key}/posts/${id}`, { method: 'DELETE' }),
  getGbpPhotos: (key) => req(`/marketing/gbp/locations/${key}/photos`),
  addGbpPhoto: (key, file, category) => { const fd = new FormData(); fd.append('file', file); fd.append('category', category); return req(`/marketing/gbp/locations/${key}/photos`, { method: 'POST', body: fd, timeoutMs: 120_000 }); },
  deleteGbpPhoto: (key, id) => req(`/marketing/gbp/locations/${key}/photos/${id}`, { method: 'DELETE' }),
  // Property Tickets (Neil, 10/05) - routers/property_tickets.py: the property
  // picker for ticket forms (names only, open to anyone who can raise one).
  getTicketProperties:    () => cachedGet('/ticket-properties', 120_000),
  // Property Walkthrough (routers/ticket_walkthroughs.py). Never retried here
  // (mutations aren't); the form's batch_id makes a manual retry safe instead.
  createTicketWalkthrough: (body) => req('/ticket-walkthroughs', { method: 'POST', body: JSON.stringify(body) }),
  // A property's tickets for Asset Management > Maintenance, and Follow.
  getPropertyTickets:     (id) => req(`/property-assets/${encodeURIComponent(id)}/tickets`),

  // Site Models (Neil, Oct 11 2026): to-scale 3D models of a property. The
  // public customer page uses getPublicSiteModel (no login); owners get the
  // full model plus markup pins through the property-asset grant.
  getSiteModels:          () => req('/site-models'),
  getSiteModel:           (id) => req(`/site-models/${encodeURIComponent(id)}`),
  getSiteModelMarkups:    (id) => req(`/site-models/${encodeURIComponent(id)}/markups`),
  addSiteModelMarkup:     (id, body) => req(`/site-models/${encodeURIComponent(id)}/markups`, { method: 'POST', body: JSON.stringify(body) }),
  updateSiteModelMarkup:  (id, mid, body) => req(`/site-models/${encodeURIComponent(id)}/markups/${encodeURIComponent(mid)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteSiteModelMarkup:  (id, mid) => req(`/site-models/${encodeURIComponent(id)}/markups/${encodeURIComponent(mid)}`, { method: 'DELETE' }),
  // Mark an Issue on the Map (Oct 20 2026): open tickets marked on a site map (staff), one ticket's spot.
  getTicketMapSpots:      (modelId) => req(`/ticket-map-spots?model_id=${encodeURIComponent(modelId)}`),
  getTicketMapSpot:       (ticketId) => req(`/ticket-map-spots/ticket/${encodeURIComponent(ticketId)}`),
  followPropertyTicket:   (id, ticketId) => req(`/property-assets/${encodeURIComponent(id)}/tickets/${encodeURIComponent(ticketId)}/follow`, { method: 'POST' }),
  // Maintenance record + recurring services (Pranshu, 10/06).
  addMaintenanceRecord:   (id, ticketId, body) => req(`/property-assets/${encodeURIComponent(id)}/tickets/${encodeURIComponent(ticketId)}/maintenance-record`, { method: 'POST', body: JSON.stringify(body) }),
  updateMaintenanceService: (id, serviceId, body) => req(`/property-assets/${encodeURIComponent(id)}/services/${encodeURIComponent(serviceId)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  openMaintenanceServiceNow: (id, serviceId) => req(`/property-assets/${encodeURIComponent(id)}/services/${encodeURIComponent(serviceId)}/open-now`, { method: 'POST' }),
  // Preventive maintenance (Construction plan phase 5, 11/03/2026): schedules
  // on the property, and the field side (backend/routers/maintenance.py).
  createPmSchedule:       (id, body) => req(`/property-assets/${encodeURIComponent(id)}/schedules`, { method: 'POST', body: JSON.stringify(body) }),
  getPmScheduleOptions:   (id) => req(`/property-assets/${encodeURIComponent(id)}/schedule-options`),
  getMaintenanceRollup:   () => req('/maintenance/rollup'),
  getMaintenancePlace:    (propertyId, assetId = '') => req(`/maintenance/place/${encodeURIComponent(propertyId)}${assetId ? `?asset=${encodeURIComponent(assetId)}` : ''}`),
  reportPlaceProblem:     (propertyId, body) => req(`/maintenance/place/${encodeURIComponent(propertyId)}/report`, { method: 'POST', body: JSON.stringify(body) }),
  getMyMaintenanceWork:   () => req('/maintenance/my-work'),
  startMaintenanceWork:   (ticketId) => req(`/maintenance/tickets/${encodeURIComponent(ticketId)}/start`, { method: 'POST' }),
  finishMaintenanceWork:  (ticketId, body) => req(`/maintenance/tickets/${encodeURIComponent(ticketId)}/done`, { method: 'POST', body: JSON.stringify(body) }),
  getPlaceTags:           (propertyId) => req('/maintenance/tags', { method: 'POST', body: JSON.stringify({ property_id: propertyId }) }),
  // Marketing > Google Ads, read-only (backend/routers/marketing_ads.py).
  getAdsStatus: () => req('/marketing/ads/status'),
  startAdsConnect: () => req('/marketing/ads/oauth/start', { method: 'POST' }),
  disconnectAds: () => req('/marketing/ads/connection', { method: 'DELETE' }),
  syncAds: () => req('/marketing/ads/sync', { method: 'POST', timeoutMs: 240_000 }),   // a new account backfills ~14 months
  checkAds: (start, end) => req(`/marketing/ads/check?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, { timeoutMs: 120_000 }),   // live reads from Google, nothing stored
  getAdsSummary: () => req('/marketing/ads/summary'),
  getAdsReport: ({ start, end, facility = '', group = '' }) => req(`/marketing/ads/report?${new URLSearchParams({ start, end, facility, group })}`),
  getAdsCampaigns: () => req('/marketing/ads/campaigns'),
  mapAdsCampaigns: (changes) => req('/marketing/ads/campaigns/facilities', { method: 'PUT', body: JSON.stringify({ changes }) }),
  getMarketingProperties: () => req('/marketing/ads/properties'),
  getMarketingInsights: (start, end, facility = '', group = '') => req(`/marketing/insights?${new URLSearchParams({ start, end, facility, group })}`),
  getMarketingLeadSummary: () => req('/marketing/insights/summary'),
  getMarketingLeads: (view = 'open', facility = '', group = '', source = '', came = '') => req(`/marketing/leads?${new URLSearchParams({ view, facility, group, source, came })}`),
  // Calls, review-request texts and Google-ad rentals from Cubby's warehouse (12/10/2026).
  getMarketingCubbyFacts: (start, end, facility = '', group = '') => req(`/marketing/leads/cubby-facts?${new URLSearchParams({ start, end, facility, group })}`),
  getAdBudgets: () => req('/marketing/ads/budgets'),
  setAdBudgets: (budgets) => req('/marketing/ads/budgets', { method: 'PUT', body: JSON.stringify({ budgets }) }),
  // Changing Google Ads from Nexus (Neil, 12/10/2026; Manager and above,
  // backend/google_ads_edit.py). Every change answers the campaign as Google now has it.
  getAdsCampaign: (customer, campaign) => req(`/marketing/ads/manage/${customer}/${campaign}`),
  changeAdsCampaign: (customer, campaign, body) => req(`/marketing/ads/manage/${customer}/${campaign}`, { method: 'PATCH', body: JSON.stringify(body) }),
  removeAdsCampaign: (customer, campaign) => req(`/marketing/ads/manage/${customer}/${campaign}`, { method: 'DELETE' }),
  addAdsAdGroup: (customer, campaign, body) => req(`/marketing/ads/manage/${customer}/${campaign}/ad-groups`, { method: 'POST', body: JSON.stringify(body) }),
  changeAdsAdGroup: (customer, campaign, adGroup, body) => req(`/marketing/ads/manage/${customer}/${campaign}/ad-groups/${adGroup}`, { method: 'PATCH', body: JSON.stringify(body) }),
  addAdsKeywords: (customer, campaign, body) => req(`/marketing/ads/manage/${customer}/${campaign}/keywords`, { method: 'POST', body: JSON.stringify(body) }),
  changeAdsKeyword: (customer, campaign, adGroup, id, body) => req(`/marketing/ads/manage/${customer}/${campaign}/keywords/${adGroup}/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  removeAdsKeyword: (customer, campaign, adGroup, id, text = '') => req(`/marketing/ads/manage/${customer}/${campaign}/keywords/${adGroup}/${id}?text=${encodeURIComponent(text)}`, { method: 'DELETE' }),
  addAdsNegatives: (customer, campaign, body) => req(`/marketing/ads/manage/${customer}/${campaign}/negatives`, { method: 'POST', body: JSON.stringify(body) }),
  removeAdsNegative: (customer, campaign, id, text = '') => req(`/marketing/ads/manage/${customer}/${campaign}/negatives/${id}?text=${encodeURIComponent(text)}`, { method: 'DELETE' }),
  addAdsAd: (customer, campaign, body) => req(`/marketing/ads/manage/${customer}/${campaign}/ads`, { method: 'POST', body: JSON.stringify(body) }),
  changeAdsAd: (customer, campaign, adGroup, id, body) => req(`/marketing/ads/manage/${customer}/${campaign}/ads/${adGroup}/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  removeAdsAd: (customer, campaign, adGroup, id) => req(`/marketing/ads/manage/${customer}/${campaign}/ads/${adGroup}/${id}`, { method: 'DELETE' }),
  getAdsNewCampaignChoices: () => req('/marketing/ads/manage/new-campaign'),
  createAdsCampaign: (body) => req('/marketing/ads/manage/campaigns', { method: 'POST', body: JSON.stringify(body), timeoutMs: 90_000 }),
  // Marketing location groups (Neil, 12/04/2026): which places each department sees.
  getMyMarketingGroups: () => req('/marketing/groups/mine'),
  getMarketingGroups: () => req('/marketing/groups'),
  // What's New automatic drafting: last run, last error, next run (changelog_auto.py).
  getTaskChangelogAutoStatus: () => req('/task-changelog/auto-status'),
  // Accounting > Loans & Financing (Charmi, Oct 7): remove a loan (a ledger
  // loan is remembered as removed), the open loans of one entity for Asset
  // Management, NOI per entity for a window (Stress Test, Annualized YTD),
  // and the Stress Test's kept inputs - per entity NOI basis / addback, loans
  // left out of the run. The ledger reads behind these take longer than the
  // 18s default, which also used to flag the API as down (see LoansTab).
  deleteLoan:            (id)              => req(`/accounting/loans/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 60_000 }),
  getLoanCollateralChoices: ()             => req('/accounting/loans/collateral-choices'),
  getLoansByEntity:      (code, to = '')   => req(`/accounting/loans/by-entity/${encodeURIComponent(code)}${to ? `?to=${encodeURIComponent(to)}` : ''}`, { timeoutMs: 120_000 }),
  // Rate and maturity typed on a property, offered for the loans that lack them (11/19/2026).
  getLoanTermSuggestions: (month = '')     => req(`/accounting/loans/term-suggestions${month ? `?month=${encodeURIComponent(month)}` : ''}`, { timeoutMs: 60_000 }),
  getLoanEntityNoi:      ({ entities = [], from = '', to = '' } = {}) => req(`/accounting/loans/noi?${new URLSearchParams({ entities: entities.join(','), ...(from ? { from } : {}), ...(to ? { to } : {}) })}`, { timeoutMs: 120_000 }),
  getLoansReviewSlow:    ({ from = '', to = '', entities = [] } = {}) => req(`/accounting/loans/review?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}), ...(entities.length ? { entities: entities.join(',') } : {}) })}`, { timeoutMs: 150_000 }),
  getLoanAccountsSlow:   (entity, to = '') => req(`/accounting/loans/accounts?entity=${encodeURIComponent(entity)}${to ? `&to=${encodeURIComponent(to)}` : ''}`, { timeoutMs: 120_000 }),
  getLoanStressSettings: ()                => req('/accounting/loan-plans/stress-settings'),
  saveLoanStressEntity:  (entity, body)    => req(`/accounting/loan-plans/stress-settings/${encodeURIComponent(entity)}`, { method: 'PUT', body: JSON.stringify(body) }),
  setLoanStressExcluded: (loanId, excluded) => req(`/accounting/loan-plans/${encodeURIComponent(loanId)}/stress-excluded`, { method: 'PUT', body: JSON.stringify({ excluded }) }),
  // MRI > Set Up From the Ledger (Charmi, Oct 7): `entities` reads only those
  // again (Retry of the ones the last scan could not read); `accounts` names
  // the rent income accounts instead of the title rule.
  getLeaseProposalsFor: ({ entities = [], accounts = [] } = {}) => req(`/accounting/leasing/from-ledger/proposals${(() => { const q = new URLSearchParams(); if (entities.length) q.set('entities', entities.join(',')); if (accounts.length) q.set('accounts', accounts.join(',')); const s = q.toString(); return s ? `?${s}` : ''; })()}`),
  getLeaseIncomeAccounts: () => req('/accounting/leasing/from-ledger/income-accounts'),
  // MRI: the interest and loan income accounts by month, for the entities picked.
  getAccountingBucketsFor: ({ from, to, by = 'month', locations = [] }) => req(`/accounting/reports/buckets?to=${to}&by=${encodeURIComponent(by)}${from ? `&from=${from}` : ''}${locations.length === 1 ? `&location=${encodeURIComponent(locations[0])}` : locations.length ? `&locations=${encodeURIComponent(locations.join(','))}` : ''}`),
  // PFS, Neil's Oct 7 list (routers/pfs.py, routers/pfs_access.py): the share
  // of an entity read from Affiliated Entities, lines whose % differs, the
  // password-protected PDF (the password is never kept), and PFS access set
  // from Accounting > Access (owners only).
  getPfsAffiliatedShares: (id, entities = []) => req(`/pfs/profiles/${encodeURIComponent(id)}/affiliated-shares?entities=${encodeURIComponent(entities.join(','))}`),
  getPfsShareMismatches:  (id) => req(`/pfs/profiles/${encodeURIComponent(id)}/share-mismatches`),
  resolvePfsShareMismatches: (id, ids, action) => req(`/pfs/profiles/${encodeURIComponent(id)}/share-mismatches`, { method: 'POST', body: JSON.stringify({ ids, action }) }),
  encryptPfsPdf:          (id, body) => req(`/pfs/profiles/${encodeURIComponent(id)}/pdf/encrypt`, { method: 'POST', body: JSON.stringify(body) }),
  getPfsAccessPeople:     () => req('/pfs-access/people'),
  // Net worth across the statement files (Neil, 11/28/2026; routers/pfs_net_worth.py): kept statements
  // only, and a figure only for a file open in this browser session.
  getPfsNetWorth:         () => req('/pfs/net-worth'),
  setPfsFamilyTotal:      (ids) => req('/pfs/net-worth/family', { method: 'PUT', body: JSON.stringify({ ids }) }),
  setPfsAccessLevel:      (email, level, files) => req(`/pfs-access/people/${encodeURIComponent(email)}`, { method: 'PUT', body: JSON.stringify(files ? { level, files } : { level }) }),
  // ── Accounting > Reports, Oct 7 (Charmi, item 35): the books a report can
  //    read ({available, books: [{key, label, kind, journals}]}; available
  //    false = the accounting app lists none yet), and one report read with
  //    any params - a user-defined book (fmv, kje ...) travels as `book`.
  //    kind: pnl | balance-sheet | trial-balance | buckets. Array params go
  //    as comma-separated codes; empty ones are left out. ──
  getAccountingBooks: () => cachedGet('/accounting/books', 300_000),
  // The Intacct budget by account and month for a period ({available, budget_id,
  // budgets, rows: [{account_no, title, section, month, amount}]}), for Actual vs
  // Budget on the Income Statement (item 43).
  getAccountingReportBudget: ({ from, to, location, locations, budgetId } = {}) => {
    const qs = new URLSearchParams({ from, to });
    if (location) qs.set('location', location);
    if (locations?.length) qs.set('locations', locations.join(','));
    if (budgetId) qs.set('budget_id', budgetId);
    return req(`/accounting/reports/budget?${qs.toString()}`);
  },
  readAccountingReport: (kind, params = {}) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      const val = Array.isArray(v) ? v.join(',') : v;
      if (val !== undefined && val !== null && val !== '') qs.set(k, val);
    });
    return req(`/accounting/reports/${encodeURIComponent(kind)}?${qs.toString()}`);
  },
  // Accounting > Reporting > AMA, Asset Management Agreements (Oct 7,
  // routers/accounting_ama.py): Billed YTD read from the ledger.
  // Oct 23 (CR-03): `period` = ytd | q1-q4 | m01-m12; getAmaAccounts lists the GL accounts for the Fee GL Account picker.
  getAmaSummary:       (year, period = '') => req(`/accounting/ama/summary?${new URLSearchParams({ ...(year ? { year } : {}), ...(period ? { period } : {}) })}`),
  createAmaAgreement:  (body)     => req('/accounting/ama/agreements', { method: 'POST', body: JSON.stringify(body) }),
  updateAmaAgreement:  (id, body) => req(`/accounting/ama/agreements/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteAmaAgreement:  (id)       => req(`/accounting/ama/agreements/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getAmaAccounts:      ()         => req('/accounting/ama/accounts'),
  // The agreement form's check (12/16/2026): what the managed entity's books hold on the fee account this year.
  getAmaFeeAccount:    (entity, account, year) => req(`/accounting/ama/fee-account?${new URLSearchParams({ entity, account, ...(year ? { year } : {}) })}`),
  // Accounting > Reporting > AMA, Ask My Accountant (Neil, 10/15,
  // routers/accounting_ask.py): questions on ledger lines + the lines on the
  // Ask My Accountant (suspense) accounts. The agreements above are now
  // "Management Fees" on screen; their API did not move.
  getAskItems:         ({ entity, from, to } = {}) => {
    const qs = new URLSearchParams();
    if (entity) qs.set('entity', entity);
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    const s = qs.toString();
    return req(`/accounting/ask/items${s ? `?${s}` : ''}`);
  },
  getAskThread:        (id)       => req(`/accounting/ask/threads/${encodeURIComponent(id)}`),
  askAccountant:       (body)     => req('/accounting/ask/threads', { method: 'POST', body: JSON.stringify(body) }),
  replyAskThread:      (id, text) => req(`/accounting/ask/threads/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify({ body: text }) }),
  resolveAskThread:    (id, body = {}) => req(`/accounting/ask/threads/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify(body) }),
  reopenAskThread:     (id)       => req(`/accounting/ask/threads/${encodeURIComponent(id)}/reopen`, { method: 'POST', body: '{}' }),
  // Chat triage 10/27, item 06: move a question on a batch summary line to its card charge.
  relinkAskThread:     (id, charge) => req(`/accounting/ask/threads/${encodeURIComponent(id)}/relink`, { method: 'POST', body: JSON.stringify(charge) }),
  getAskSettings:      ()         => req('/accounting/ask/settings'),
  saveAskSettings:     (body)     => req('/accounting/ask/settings', { method: 'PUT', body: JSON.stringify(body) }),
  getAskChart:         ()         => req('/accounting/ask/chart'),
  // AMA, CR-13 (Charmi, 10/22; routers/accounting_ask_review.py): the other
  // side of each entry on screen, Notes per line, and the GL reclass a
  // bookkeeper approves and pushes.
  getAskOffsets:       (entryIds) => req(`/accounting/ask/offsets?entries=${encodeURIComponent(entryIds.join(','))}`, { timeoutMs: 120_000 }),
  getAskGlAccounts:    ()         => req('/accounting/ask/gl-accounts'),
  saveAskNote:         (body)     => req('/accounting/ask/lines/note', { method: 'PUT', body: JSON.stringify(body) }),
  // Who Should Answer a line (Neil, 12/21/2026): Nexus only, never sent to Intacct.
  saveAskAnswerBy:     (body)     => req('/accounting/ask/lines/answer-by', { method: 'PUT', body: JSON.stringify(body) }),
  proposeAskReclass:   (body)     => req('/accounting/ask/lines/reclass', { method: 'POST', body: JSON.stringify(body) }),
  sendBackAskReclass:  (id, note = '') => req(`/accounting/ask/reviews/${encodeURIComponent(id)}/send-back`, { method: 'POST', body: JSON.stringify({ note }) }),
  pushAskReclass:      (id, previewId = '') => req(`/accounting/ask/reviews/${encodeURIComponent(id)}/push`, { method: 'POST', body: JSON.stringify({ previewId }), timeoutMs: 120_000 }),
  // CR-13 rework (Neil, 23 Oct): the push edits the original Intacct entry -
  // a preview first, then the push of exactly that preview, and its log.
  previewAskPush:      (ids)      => req('/accounting/ask/reviews/preview', { method: 'POST', body: JSON.stringify({ ids }), timeoutMs: 120_000 }),
  // A push finishes behind the press (backend/ama_push_queue.py): this answers at once with its job, components/accounting/pushJobs.js asks how far it is.
  startAskPush:        ({ ids, previewId = '' }) => req(`/accounting/ask/reviews/${previewId ? 'push' : 'push-now'}`, { method: 'POST', body: JSON.stringify({ ids, background: true, ...(previewId ? { previewId } : {}) }) }),
  getAskPushJobs:      ()         => req('/accounting/ask/push-jobs'),
  seenAskPushJob:      (id)       => req(`/accounting/ask/push-jobs/${encodeURIComponent(id)}/seen`, { method: 'POST' }),
  markAskChecked:      (id)       => req(`/accounting/ask/reviews/${id}/checked`, { method: 'POST' }),
  getAskPushLog:       (reviewId = '') => req(`/accounting/ask/push-log${reviewId ? `?review=${encodeURIComponent(reviewId)}` : ''}`),
  exportAskReclasses:  (id = '')  => reqBlob(`/accounting/ask/reviews/export.csv${id ? `?id=${encodeURIComponent(id)}` : ''}`),
  // Push Reclasses as its own page (Neil, 12/21/2026): what waits, the push
  // history, and Undo / Edit & Push Again (they stage; the push is the one above).
  getAskPushReady:     ()         => req('/accounting/ask/push-ready'),
  getAskPushHistory:   (p = {})   => req(`/accounting/ask/push-history?${new URLSearchParams(Object.entries(p).filter(([, v]) => v !== '' && v !== null && v !== undefined))}`),
  undoAskPush:         (id)       => req(`/accounting/ask/push-log/${encodeURIComponent(id)}/undo`, { method: 'POST', timeoutMs: 120_000 }),
  editAskPush:         (id, body) => req(`/accounting/ask/push-log/${encodeURIComponent(id)}/edit`, { method: 'POST', body: JSON.stringify(body), timeoutMs: 120_000 }),
  // ── Dashboard Essentials tiles (Oct 7): My Work, My Team, Announcements.
  //    routers/my_work.py, my_team.py (supervisor+), announcements.py.
  //    My Day reads getMyBriefing / actOnMyBriefing; My Time reads
  //    timeStatus / timeMy / timeMySchedule / timesheetReviewWaiting. ──
  getMyWork:            ()         => req(`/me/work?tz_offset_min=${new Date().getTimezoneOffset()}`),
  // { kind: 'birthday' | 'holiday' | '', words, mark, confetti } - what today is to the caller (occasions.py).
  getMyOccasion:        ()         => req(`/me/occasion?tz_offset_min=${new Date().getTimezoneOffset()}`),
  getMyTeamToday:       ()         => req(`/me/team/today?tz_offset_min=${new Date().getTimezoneOffset()}`),
  getMyTeamOverdue:     ()         => req('/me/team/overdue'),
  getAnnouncements:     ()         => req('/announcements'),
  createAnnouncement:   (body)     => req('/announcements', { method: 'POST', body: JSON.stringify(body) }),
  updateAnnouncement:   (id, body) => req(`/announcements/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAnnouncement:   (id)       => req(`/announcements/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  markAnnouncementRead: (id)       => req(`/announcements/${encodeURIComponent(id)}/read`, { method: 'POST', body: '{}' }),
  ackAnnouncement:      (id)       => req(`/announcements/${encodeURIComponent(id)}/ack`, { method: 'POST', body: '{}' }),
  getAnnouncementReads: (id)       => req(`/announcements/${encodeURIComponent(id)}/reads`),
  // Workforce Scorecard (Neil, 10/10) - backend routers/workforce_scorecard.py.
  // The report needs the 'workforce-scorecard' grant (viewer = own reporting
  // line, full / admin = everyone); config, log and test sends are Global-Admin.
  getWorkforceScorecard: (params = {}) => req(`/workforce-scorecard/report?${new URLSearchParams(params).toString()}`),
  emailMeWorkforceScorecard: (weekStart, scope) =>
    req("/workforce-scorecard/email-me", { method: "POST", body: JSON.stringify({ week_start: weekStart, scope }) }),
  getWorkforceScorecardConfig: () => req("/workforce-scorecard/config"),
  updateWorkforceScorecardConfig: (patch) => req("/workforce-scorecard/config", { method: "PUT", body: JSON.stringify(patch) }),
  getWorkforceScorecardRecipients: () => req("/workforce-scorecard/recipients"),
  getWorkforceScorecardLog: (params = {}) => req(`/workforce-scorecard/log?${new URLSearchParams(params).toString()}`),
  forceResendWorkforceScorecard: (logId) => req(`/workforce-scorecard/log/${logId}`, { method: "DELETE" }),
  sendTestWorkforceScorecard: (managerEmail, weekStart) =>
    req("/workforce-scorecard/test-send", { method: "POST", body: JSON.stringify({ manager_email: managerEmail, week_start: weekStart || "" }) }),
  // ── Weather Call (Oct 2026): the watch's settings, Check Now and the record of what was sent.
  weatherWatchSettings:     ()     => req('/weather-watch/settings'),
  weatherWatchSettingsSave: (data) => req('/weather-watch/settings', { method: 'PUT', body: JSON.stringify(data) }),
  weatherWatchScan:         ()     => req('/weather-watch/scan', { method: 'POST' }),
  // The weather call itself: the screen, the decision, follow-up, acknowledging, a person's texts switch.
  weatherCallScreen:    (groupId, date, place = '')       => req(`/weather-call/${encodeURIComponent(groupId)}/${date}${place ? `?place=${encodeURIComponent(place)}` : ''}`),
  weatherCallDecide:    (groupId, date, data, place = '') => req(`/weather-call/${encodeURIComponent(groupId)}/${date}${place ? `?place=${encodeURIComponent(place)}` : ''}`, { method: 'POST', body: JSON.stringify(data) }),
  weatherCallReinstate: (id)                  => req(`/weather-call/${encodeURIComponent(id)}/reinstate`, { method: 'POST' }),
  weatherCallRemind:    (id)                  => req(`/weather-call/${encodeURIComponent(id)}/remind`, { method: 'POST' }),
  weatherCallAck:       (id)                  => req(`/weather-call/${encodeURIComponent(id)}/ack`, { method: 'POST' }),
  weatherCallMine:      ()                    => req('/weather-call/mine'),
  weatherCallMyPrefs:   ()                    => req('/weather-call/my-prefs'),
  weatherCallMyPrefsSave: (data)              => req('/weather-call/my-prefs', { method: 'PUT', body: JSON.stringify(data) }),
  // ── Documents: signature blocks + Publish (Oct 14) ──────────────────────────
  // The document as Nexus Sign gets it: {fileName, pdf (base64), fields, roles},
  // with a field on every signature line the template drew.
  documentSigningPdf: (id) => req(`/documents/${id}/signing-pdf`),
  // Release a template's current wording to the HR packets that use it.
  publishDocTemplate: (id, note = '') => req(`/documents/templates/${id}/publish`, { method: 'POST', body: JSON.stringify({ note }) }),
  // ── HR packets built from Documents (Oct 14) ───────────────────────────────
  saveDocumentsPacket: (data) => req('/hr/packets/documents', { method: 'PUT', body: JSON.stringify(data) }),
  // Who holds each signing role today for a company (the editor's "today: ...").
  packetRoleHolders:   (entityId = '') => req(`/hr/packets/role-holders?entity_id=${encodeURIComponent(entityId)}`),
  // One template as the packet prints it, filled with a sample person -> {blob}.
  renderPacketPreview: (data) => reqBlob('/hr/packets/render-preview', { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }),
  // Start -> review -> Verify And Send. Only the verifier can send.
  startHiringPacket:   (cid, data) => req(`/hr/candidates/${cid}/hiring-packet/start`, { method: 'POST', body: JSON.stringify(data) }),
  getPacketReview:     (eid) => req(`/hr/life-events/${eid}/review`),
  patchPacketValues:   (eid, data) => req(`/hr/life-events/${eid}/values`, { method: 'PATCH', body: JSON.stringify(data) }),
  // The job description of one offer, reworded for that candidate only (12/09/2026). content null = the role's own again.
  getOwnWording:       (eid, did) => req(`/hr/life-events/${eid}/documents/${did}/wording`),
  saveOwnWording:      (eid, did, content) => req(`/hr/life-events/${eid}/documents/${did}/wording`, { method: 'PUT', body: JSON.stringify({ content }) }),
  // Hiring paperwork not done (12/18/2026, hr_paperwork.py): the person's own notice, HR's line on a Time Sheet.
  getMyPaperwork:      () => req('/myhr/paperwork'),
  getPaperworkOf:      (email) => req(`/hr/paperwork?email=${encodeURIComponent(email || '')}`),
  setPaperworkOnFile:  (id, onFile = true) => req(`/hr/employees/${id}/paperwork-on-file`, { method: 'POST', body: JSON.stringify({ on_file: onFile }) }),
  getAddedWording:     (eid, tid) => req(`/hr/life-events/${eid}/added/${encodeURIComponent(tid)}/wording`),
  uploadAddedDocument: (eid, file) => { const fd = new FormData(); fd.append('file', file); return req(`/hr/life-events/${eid}/added/upload`, { method: 'POST', body: fd, timeoutMs: 120_000 }); },
  saveAddedWording:    (eid, tid, content) => req(`/hr/life-events/${eid}/added/${encodeURIComponent(tid)}/wording`, { method: 'PUT', body: JSON.stringify({ content }) }),
  regeneratePacket:    (eid) => req(`/hr/life-events/${eid}/regenerate`, { method: 'POST' }),
  packetDocumentPdf:   (eid, did) => reqBlob(`/hr/life-events/${eid}/documents/${did}/pdf`),
  // Print And Send (11/04/2026): signed in person - print it, then upload the signed copy.
  printInPerson:       (eid)      => reqBlob(`/hr/life-events/${eid}/print`),
  uploadSignedInPerson: (eid, file) => { const fd = new FormData(); fd.append('file', file); return req(`/hr/life-events/${eid}/signed-in-person`, { method: 'POST', body: fd, timeoutMs: 120_000 }); },
  // A hiring packet filled in and signed on paper before it was sent - the scan completes it (11/05/2026).
  uploadSignedOnPaper:  (eid, file) => { const fd = new FormData(); fd.append('file', file); return req(`/hr/life-events/${eid}/signed-on-paper`, { method: 'POST', body: fd, timeoutMs: 120_000 }); },
  offerJdFilePdf:      (eid)      => reqBlob(`/hr/life-events/${eid}/jd-file`),
  verifyAndSendPacket: (eid, data) => req(`/hr/life-events/${eid}/verify-and-send`, { method: 'POST', body: JSON.stringify(data), timeoutMs: 120_000 }),   // builds, stores and emails every document
  // Ask the candidate for their details again - a fresh link, the old one dead.
  reopenPacketIntake:  (eid) => req(`/hr/life-events/${eid}/reopen-intake`, { method: 'POST' }),
  // A promotion letter built from Documents: generated, then verified and sent.
  // The finished letter before Generate Letter (Charmi, 12/23/2026): {pdf, unfilled}; nothing is saved.
  previewPromotionLetter: (eid, data) => req(`/hr/employees/${eid}/promotion/letter-preview`, { method: 'POST', body: JSON.stringify(data) }),
  startPromotion:      (eid, data) => req(`/hr/employees/${eid}/promotion/start`, { method: 'POST', body: JSON.stringify(data) }),
  // Documents > HR Records view: every document HR packets generated (HR only).
  listPacketDocuments: ({ q = '', status = '' } = {}) => req(`/hr/packet-documents?${new URLSearchParams({ q, status })}`),
  // Documents > Documents (Neil, 10/31/2026): the one list, and a template's page.
  getDocumentLibrary: () => req('/documents/library'),
  // Sheets and live editing (Neil, 11/05/2026, routers/documents.py "Working together").
  shareDocument: (id, email, can) => req(`/documents/${encodeURIComponent(id)}/share`, { method: 'PUT', body: JSON.stringify({ email, can }) }),
  unshareDocument: (id, email) => req(`/documents/${encodeURIComponent(id)}/share/${encodeURIComponent(email)}`, { method: 'DELETE' }),
  documentHead: (id) => req(`/documents/${encodeURIComponent(id)}/head`),
  documentCollab: (id) => req(`/documents/${encodeURIComponent(id)}/collab`),
  documentCollabSeed: (id, data) => req(`/documents/${encodeURIComponent(id)}/collab/seed`, { method: 'POST', body: JSON.stringify(data) }),
  documentCollabReset: (id) => req(`/documents/${encodeURIComponent(id)}/collab/reset`, { method: 'POST' }),
  documentMergeValues: (id) => req(`/documents/${encodeURIComponent(id)}/merge-values`),
  docTemplatePreviewPdf: (id) => reqBlob(`/documents/templates/${id}/preview`),
  // PDF templates (12/18/2026): the PDF kept as it is, with fields placed on it.
  docTemplatePdfFile:    (id) => reqBlob(`/documents/templates/${id}/preview?plain=1`),
  createPdfTemplate:     (form) => req('/documents/templates/pdf', { method: 'POST', body: form }),
  // Signs Once (Oct 14): the company signs a packet once - a one-time code,
  // then the signature goes on every packet until someone else holds the role.
  // Ready To Send (Oct 14): the packet's checklist, read again after a fix.
  packetReadiness:     (sid) => req(`/hr/packets/${sid}/readiness`),
  signOnceStatus:      (sid, entityId = '') => req(`/hr/packets/${sid}/sign-once?entity_id=${encodeURIComponent(entityId)}`),
  signOnceCode:        (sid, data) => req(`/hr/packets/${sid}/sign-once/code`, { method: 'POST', body: JSON.stringify(data) }),
  signOnce:            (sid, data) => req(`/hr/packets/${sid}/sign-once`, { method: 'POST', body: JSON.stringify(data) }),
  // Accounting > Loans & Financing > Loan Planning (Charmi, item 25, Oct 15):
  // planned loans saved by name per entity (routers/accounting_loan_plans.py).
  getPlannedLoans:   ()         => req('/accounting/loan-plans/planned'),
  createPlannedLoan: (body)     => req('/accounting/loan-plans/planned', { method: 'POST', body: JSON.stringify(body) }),
  updatePlannedLoan: (id, body) => req(`/accounting/loan-plans/planned/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deletePlannedLoan: (id)       => req(`/accounting/loan-plans/planned/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Loans, Oct 22 (Charmi / Neil): the live index rate for the Loan Calculator
  // (sofr | treasury10 | prime), the vendors a loan can be wired to, and Change
  // Loan's save with room for a slow accounting app (a PUT is never retried,
  // so at the 18s default a slow save read as "Can't reach Nexus").
  getLoanIndexRate:  (index)    => req(`/accounting/loan-plans/index-rate?index=${encodeURIComponent(index)}`),
  getLoanVendors:    (entity, accounts = [], to = '') => req(`/accounting/loans/vendors?entity=${encodeURIComponent(entity)}${accounts.length ? `&accounts=${encodeURIComponent(accounts.join(','))}` : ''}${to ? `&to=${encodeURIComponent(to)}` : ''}`, { timeoutMs: 120_000 }),
  updateLoanSlow:    (id, body) => req(`/accounting/loans/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body), timeoutMs: 90_000 }),
  // Accounting > Reporting > Profitability and Employee Compensation (10/15).
  getProfitability:      (from, to, { locations = [], book = 'accrual', expand = false, compare = true } = {}) => req(`/accounting/profitability?from=${from}&to=${to}${locations.length ? `&locations=${encodeURIComponent(locations.join(','))}` : ''}${book && book !== 'accrual' ? `&book=${encodeURIComponent(book)}` : ''}${expand ? '&expand=true' : ''}${compare ? '' : '&compare=false'}`, { timeoutMs: 120_000 }),
  // One attempt (noRetry): the server bounds the run and says why it stopped.
  getCompensationPeople: (from, to, { timeoutMs = 180_000 } = {}) => req(`/accounting/compensation/people?from=${from}&to=${to}`, { timeoutMs, noRetry: true }),
  // 10/27 call (items 11-17): the report from the Intacct ledger, and the ledger lines behind one figure
  // (`accounts` = account numbers, "61903:d" / ":c" for one side only).
  getCompensationReport: (from, to) => req(`/accounting/compensation/report?from=${from}&to=${to}`, { timeoutMs: 120_000 }),
  // 12/01/2026: hire date, tenure, the pay in force today and every pay change, per person in People.
  getCompensationPay: () => req('/accounting/compensation/pay', { timeoutMs: 60_000 }),
  // Pay history from before Nexus: checked (dryRun) or imported. Never retried - a second send would be a second import.
  importCompensationPayHistory: (rows, dryRun = true) => req('/accounting/compensation/pay-history/import', { method: 'POST', body: JSON.stringify({ rows, dryRun }), timeoutMs: 120_000, noRetry: true }),
  getCompensationLines: ({ from, to, employees = [], accounts = [], payroll = false, vendor = '' }) => req(`/accounting/compensation/lines?from=${from}&to=${to}&employees=${encodeURIComponent(employees.join(','))}&accounts=${encodeURIComponent(accounts.join(','))}${payroll ? '&payroll=true' : ''}${vendor ? `&vendor=${encodeURIComponent(vendor)}` : ''}`, { timeoutMs: 120_000 }),
  // One employee: by year since the first on the books, by month and by vendor for the months asked, and what Nexus holds open with them (12/17/2026).
  getCompensationPerson: (code, from, to) => req(`/accounting/compensation/person?code=${encodeURIComponent(code)}&from=${from}&to=${to}`, { timeoutMs: 120_000 }),
  // Flux Analysis review (Charmi, Oct 15): close (sign off) or reopen one
  // account's review - { entity, period, accountNo, closed }.
  saveAccountingFluxReview: (body) => req('/accounting/flux-notes/review', { method: 'PUT', body: JSON.stringify(body) }),
  // Tasks Home > Updates (Oct 14): what other people did lately on the tasks
  // I am assigned to or follow.
  getMyTaskActivity:   ({ limit = 30, days = 14 } = {}) => req(`/tasks/activity/mine?limit=${limit}&days=${days}`),
  // Oct 21: the card was looked at; answers with the stamp it replaced.
  markUpdatesSeen:     () => req('/tasks/activity/mine/seen', { method: 'POST' }),
  // Add Time (Oct 14): a manager adds a shift, or a run of them, for someone
  // who did not clock in right - the picker's day states, the batch (dry run
  // = the preview), and the undo of a batch.
  timeAddTimeDays:     (email, start, end) => req(`/timeclock/add-time/days?email=${encodeURIComponent(email)}&start=${start}&end=${end}`),
  timeAddTime:         (data) => req('/timeclock/add-time', { method: 'POST', body: JSON.stringify(data) }),
  timeAddTimeUndo:     (batchId) => req(`/timeclock/add-time/${encodeURIComponent(batchId)}/undo`, { method: 'POST' }),
  // Operations: the Cubby -> database sync (10/15). Refresh starts one; the screen polls the status.
  getCubbySync: () => req('/facility-ops/sync'),
  startCubbySync: () => req('/facility-ops/sync', { method: 'POST' }),
  // Shifts Phase 0 (Oct 14): shift settings and shift types per company. No
  // company = the tenant defaults / every shift type; a company id = that
  // company's own settings (PUT saves its override, DELETE drops it) and the
  // shift types it can use.
  timeShiftsFor:              (company = '') => req(`/timeclock/shifts${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  shiftRequestSettingsGetFor: (company = '') => req(`/timeclock/shift-requests/settings${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  shiftRequestSettingsSaveFor: (data, company = '') => req(`/timeclock/shift-requests/settings${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(data) }),
  shiftRequestSettingsReset:  (company) => req(`/timeclock/shift-requests/settings?company=${encodeURIComponent(company)}`, { method: 'DELETE' }),
  // Shifts Phase 1 (Oct 14): what the clock says against the schedule - one
  // cell per person and day (status, punches, late / early minutes), per-
  // person and overall totals. Someone who cannot manage shifts gets their own.
  timeSchedActuals:           (start, end) => req(`/timeclock/schedule/actuals?start=${start}&end=${end}`),
  // Shifts Phase 2 (Oct 2026): rules before publish. The review takes the
  // same params the publish does (start, end, group_id, emails); a shift's
  // history is newest first.
  timeSchedPublishReview:     (params) => req(`/timeclock/schedule/publish/review?${new URLSearchParams(params).toString()}`),
  timeSchedHistory:           (id) => req(`/timeclock/schedule/${id}/history`),
  // Hardening pass (Oct 15): the history an empty cell still has, and the
  // shares made with warnings for the Share dialog's Recent Shares.
  timeSchedCellHistory:       (email, date) => req(`/timeclock/schedule/history?email=${encodeURIComponent(email)}&date=${date}`),
  timeSchedShares:            (params = {}) => req(`/timeclock/schedule/shares${Object.keys(params).length ? `?${new URLSearchParams(params).toString()}` : ''}`),
  // Shifts Phase 3a (Oct 14): the schedule comes to people. My own
  // preferences (the Outlook calendar opt-out), the administrator's calendar
  // sync status, my iCal subscription link (rotate = a new link, the old one
  // stops working), the shared schedules I have not confirmed and the
  // confirm, and for a manager who has confirmed in a range plus a nudge.
  timeMyPrefsGet:             () => req('/timeclock/my-prefs'),
  timeMyPrefsSet:             (data) => req('/timeclock/my-prefs', { method: 'PUT', body: JSON.stringify(data) }),
  timeCalendarSyncStatus:     () => req('/timeclock/calendar-sync/status'),
  timeMyIcalLink:             () => req('/timeclock/my-schedule/ical-link'),
  timeMyIcalRotate:           () => req('/timeclock/my-schedule/ical-link/rotate', { method: 'POST' }),
  timeMyConfirmations:        () => req('/timeclock/my-schedule/confirmations'),
  timeSchedConfirm:           (publishId) => req(`/timeclock/schedule/confirm/${encodeURIComponent(publishId)}`, { method: 'POST' }),
  timeSchedConfirmations:     (start, end) => req(`/timeclock/schedule/confirmations?start=${start}&end=${end}`),
  // Scheduled hours and labor cost for the planner header (Frontline Reach, 11/02/2026); pay hidden for the manager tier.
  timeScheduleLabor:          (start, end) => req(`/timeclock/schedule/labor?start=${start}&end=${end}`),
  timeSchedNudge:             (data) => req('/timeclock/schedule/nudge', { method: 'POST', body: JSON.stringify(data) }),
  // The offer letter first, then the hiring packet (Neil, Oct 14). Options: which
  // letter this kind of hire gets and what it asks of HR; start: generated and
  // sent to the verifier; after-offer: start the packet when it could not start itself.
  offerOptions:        (cid, params = {}) => req(`/hr/candidates/${cid}/offer/options?${new URLSearchParams(params)}`),
  startOffer:          (cid, data) => req(`/hr/candidates/${cid}/offer/start`, { method: 'POST', body: JSON.stringify(data) }),
  // Preview before Create (Neil, 11/04/2026): the letter + job description as Create would make them; nothing is saved.
  previewOffer:        (cid, data) => req(`/hr/candidates/${cid}/offer/preview`, { method: 'POST', body: JSON.stringify(data) }),
  startPacketAfterOffer: (cid) => req(`/hr/candidates/${cid}/hiring-packet/after-offer`, { method: 'POST' }),
  // File Manually (Oct 15 2026): automatic Egnyte filing failed - HR names the folder.
  fileLifeEventManually: (eid, folder) => req(`/hr/life-events/${eid}/file-manually`, { method: 'POST', timeoutMs: 90_000, body: JSON.stringify({ folder }) }),
  // Timesheets, Oct 16 (Neil): the manager's Review & Approve - a click, no
  // signature, with or without the employee submitting first - then the
  // employee's Approve & Sign (they are the only signer). The IIF batch is one
  // company's finalized time cards.
  timesheetReviewApprove:       (id, note = '') => req(`/timesheet-review/${id}/approve`, { method: 'POST', body: JSON.stringify({ note }) }),
  timesheetReviewApprovePeriod: (email, start, note = '') => req('/timesheet-review/approve', { method: 'POST', body: JSON.stringify({ email, start: start || '', note }) }),
  timesheetReviewSign:          (id) => req(`/timesheet-review/${id}/sign`, { method: 'POST' }),
  // HR: Finalize Without Employee Signature (Oct 17) - left, or never signed.
  timesheetReviewFinalizeUnsigned: (email, start, reason) => req('/timesheet-review/finalize-unsigned', { method: 'POST', body: JSON.stringify({ email, start: start || '', reason }) }),
  // HR: the employee signed on paper - HR confirms it and closes the request off (Neil, 12/10/2026).
  timesheetReviewSignedOnPaper: (email, start, note) => req('/timesheet-review/signed-on-paper', { method: 'POST', body: JSON.stringify({ email, start: start || '', confirmed: true, note: note || '' }) }),
  // Close & Finalize Early (Neil, 12/16/2026): someone who leaves or is suspended mid-period -
  // body { through, reason, note, how: paper | email | none, to }.
  timesheetReviewCloseEarly: (email, start, body) => req('/timesheet-review/close-early', { method: 'POST', body: JSON.stringify({ email, start: start || '', ...body }) }),
  // HR's correction of a finalized period (Neil, Oct 22): send the corrected card to sign, or re-lock it unchanged.
  timesheetReviewSendCorrection: (id) => req(`/timesheet-review/${id}/send-correction`, { method: 'POST' }),
  timesheetReviewRelock:         (id) => req(`/timesheet-review/${id}/relock`, { method: 'POST' }),
  // `email` (Charmi, 11/03/2026): one person's finalized card as its own IIF.
  timeExportIifFinalized:       (start, end, company, email = '') =>
    reqBlob(`/timeclock/export.iif?start=${start || ''}&end=${end || ''}&company=${encodeURIComponent(company || '')}${email ? `&email=${encodeURIComponent(email)}` : ''}&finalized_only=true`, { timeoutMs: 120_000 }),
  // Approve All Clean (Oct 17): items are [{id}] or [{email, start}], at most
  // 25 per call (the screen sends 10); each builds its PDF and envelope.
  timesheetReviewApproveBulk: (items, note = '') => req('/timesheet-review/approve-bulk', { method: 'POST', body: JSON.stringify({ items, note }), timeoutMs: 120_000 }),
  // Time Sheets as an outcome (Neil, 12/13/2026): final and final on time, per closed pay period.
  timesheetReviewOutcome: () => req('/timesheet-review/outcome'),
  // Retro Pay (Oct 17): finalized periods a back-dated rate change re-prices -
  // who is owed what. Payroll guard + step-up, read only.
  timeRetroPay: (start, end, email = '') =>
    req(`/timeclock/retro-pay?${new URLSearchParams({ start: start || '', end: end || '', email: email || '' })}`, { timeoutMs: 120_000 }),
  // Payroll Readiness (Oct 17): who is not ready, variance and anomalies for a
  // pay period (step-up, like the Payroll card), and HR's per-company thresholds.
  payrollReadiness:             (start = '', refresh = false) =>
    req(`/payroll-readiness/report?start=${start || ''}${refresh ? '&refresh=true' : ''}`, { timeoutMs: 120_000 }),
  // The export's warning: readiness of what an export of [start, end] carries.
  // `company` / `email` (Charmi, 11/03/2026) narrow it to the people the
  // export actually holds - a one-company IIF used to warn about everyone.
  payrollReadinessExportCheck:  (start, end, company = '', email = '') =>
    req(`/payroll-readiness/export-check?start=${start || ''}&end=${end || ''}${company ? `&company=${encodeURIComponent(company)}` : ''}${email ? `&email=${encodeURIComponent(email)}` : ''}`, { timeoutMs: 120_000 }),
  payrollReadinessSettings:     (company = '') => req(`/payroll-readiness/settings?company=${encodeURIComponent(company || '')}`),
  payrollReadinessSaveSettings: (data) => req('/payroll-readiness/settings', { method: 'PUT', body: JSON.stringify(data) }),
  // Delegate My Approvals (Oct 17): a stand-in for a date range. /mine =
  // {canDelegate, delegations (mine), covering (naming me)}; the bare path is
  // HR / admin - everyone's, and setting one for someone (delegator_email).
  approvalDelegationsMine:     ()     => req('/approval-delegations/mine'),
  approvalDelegationCreate:    (data) => req('/approval-delegations/mine', { method: 'POST', body: JSON.stringify(data) }),
  approvalDelegationRevoke:    (id)   => req(`/approval-delegations/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
  approvalDelegationsAll:      (includePast = false) => req(`/approval-delegations${includePast ? '?include_past=true' : ''}`),
  approvalDelegationCreateFor: (data) => req('/approval-delegations', { method: 'POST', body: JSON.stringify(data) }),
  // Oct 20: who may cover (up or across only) + the delegator's upcoming
  // approved time off - the only days a delegation may cover. HR passes whose.
  approvalDelegationOptions:   (delegatorEmail = '') => req(`/approval-delegations/options${delegatorEmail ? `?delegator_email=${encodeURIComponent(delegatorEmail)}` : ''}`),
  // CA meal and rest breaks (Oct 17): the employee's Yes / No before signing,
  // the manager's premium lines, HR's meal waiver (backend/ca_breaks.py).
  timesheetBreakClaim:   (rid, data) => req(`/timesheet-review/${encodeURIComponent(rid)}/break-claim`, { method: 'POST', body: JSON.stringify(data) }),
  breakPremiumAdd:       (data) => req('/ca-breaks/premiums', { method: 'POST', body: JSON.stringify(data) }),
  breakPremiumRemove:    (id, reason) => req(`/ca-breaks/premiums/${encodeURIComponent(id)}/remove`, { method: 'POST', body: JSON.stringify({ reason }) }),
  // Time Sheet bonuses (Neil, Oct 22): { email, date, description, amount }
  timecardBonusAdd:      (data) => req('/timeclock/bonuses', { method: 'POST', body: JSON.stringify(data) }),
  timecardBonusRemove:   (id) => req(`/timeclock/bonuses/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  mealWaiver:            (email) => req(`/ca-breaks/waiver?email=${encodeURIComponent(email || '')}`),
  mealWaiverSend:        (email) => req('/ca-breaks/waiver/send', { method: 'POST', body: JSON.stringify({ email }) }),
  mealWaiverRevoke:      (email, note) => req('/ca-breaks/waiver/revoke', { method: 'POST', body: JSON.stringify({ email, note }) }),
  // California Review (Oct 18): HR's queue of CA-rule flags (step-up, like Payroll Readiness).
  caReview:              (start = '') => req(`/ca-review/report?start=${start || ''}`, { timeoutMs: 120_000 }),
  caReviewResolve:       (data) => req('/ca-review/resolve', { method: 'POST', body: JSON.stringify(data) }),
  caReviewReopen:        (data) => req('/ca-review/reopen', { method: 'POST', body: JSON.stringify(data) }),
  caReviewSettings:      () => req('/ca-review/settings'),
  caReviewSaveSettings:  (data) => req('/ca-review/settings', { method: 'PUT', body: JSON.stringify(data) }),
  // What is waiting on me: {counts: {view: {tab: n}}} - routers/action_counts.py.
  actionCounts:          (fresh = false) => req(`/me/action-counts${fresh ? '?fresh=1' : ''}`),
  // Ticket default assignee per department (Oct 2026, ticket_auto_assign.py) - "" clears it.
  setTicketDepartmentDefaultAssignee: (deptId, email) => req(`/ticket-departments/${deptId}`, { method: 'PATCH', body: JSON.stringify({ default_assignee_email: email }) }),
  // Ticket saved replies (Oct 2026, routers/ticket_saved_replies.py). companyId
  // narrows the shared ones to a ticket's company; personal ones always come.
  getTicketSavedReplies: (companyId = '') => req(`/ticket-saved-replies${companyId ? `?company_id=${encodeURIComponent(companyId)}` : ''}`),
  createTicketSavedReply: (data) => req('/ticket-saved-replies', { method: 'POST', body: JSON.stringify(data) }),
  updateTicketSavedReply: (id, data) => req(`/ticket-saved-replies/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteTicketSavedReply: (id) => req(`/ticket-saved-replies/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Fire-and-forget when a reply is inserted into the composer.
  countTicketSavedReplyUse: (id) => req(`/ticket-saved-replies/${encodeURIComponent(id)}/use`, { method: 'POST' }),
  // Who may be a company's default assignee - its active desk agents (manager+).
  getTicketDeskAgents: (companyId) => req(`/task-tickets/desk-agents?company_id=${encodeURIComponent(companyId)}`),
  // Location Trail While Clocked In (Oct 20): the web ping (lib/useLocationTrail.js)
  // and the trail map (LiveCrewMap: live team positions, one person's day).
  locationTrailPing: (body)          => req('/timeclock/location-trail/ping', { method: 'POST', body: JSON.stringify(body) }),
  locationTrailLive: ()              => req('/timeclock/location-trail/live'),
  locationTrailDay:  (email, date)   => req(`/timeclock/location-trail/day?email=${encodeURIComponent(email || '')}&date=${encodeURIComponent(date)}`),
  // Operations (Oct 20): the words that make a Cubby unit type a mailbox or a switched-off record.
  getOpsUnitClasses:  ()     => req('/facility-ops/unit-classes'),
  saveOpsUnitClasses: (data) => req('/facility-ops/unit-classes', { method: 'PUT', body: JSON.stringify(data) }),
  // Operations > Revenue Management (Oct 20): rent changes for existing tenants.
  opsRevenueTenants:    (facilityId) => req(`/facility-ops/revenue/tenants?facility_id=${encodeURIComponent(facilityId)}`),
  opsRevenueStrategies: () => req('/facility-ops/revenue/strategies'),
  opsRevenueSaveStrategy: (id, data) => req(id ? `/facility-ops/revenue/strategies/${encodeURIComponent(id)}` : '/facility-ops/revenue/strategies', { method: id ? 'PUT' : 'POST', body: JSON.stringify(data) }),
  opsRevenueArchiveStrategy: (id) => req(`/facility-ops/revenue/strategies/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  opsRevenuePreview:    (data) => req('/facility-ops/revenue/preview', { method: 'POST', body: JSON.stringify(data) }),
  opsRevenueCreateBatch: (data) => req('/facility-ops/revenue/batches', { method: 'POST', body: JSON.stringify(data) }),
  opsRevenueBatches:    (facilityId) => req(`/facility-ops/revenue/batches?facility_id=${encodeURIComponent(facilityId || '')}`),
  opsRevenueBatch:      (id) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}`),
  opsRevenueSetStatus:  (id, status, note = '') => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/status`, { method: 'POST', body: JSON.stringify({ status, note }) }),
  opsRevenueRemoveChange: (id, cid) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/changes/${encodeURIComponent(cid)}`, { method: 'DELETE' }),
  opsRevenueEntered:    (id, cid) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/changes/${encodeURIComponent(cid)}/entered`, { method: 'POST' }),
  opsRevenuePush:       (id, cid) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/changes/${encodeURIComponent(cid)}/push`, { method: 'POST', body: JSON.stringify({}), timeoutMs: 180_000 }),   // up to four Cubby calls
  opsRevenueExport:     (id) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/export`),
  opsRevenueLetters:    (id) => reqBlob(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/letters.pdf`),
  // Push the Whole Batch (12/09/2026): up to 25 change ids a call - the screen sends a bigger batch in groups.
  opsRevenuePushMany:   (id, changeIds) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/push`, { method: 'POST', body: JSON.stringify({ change_ids: changeIds }), timeoutMs: 180_000 }),
  // Check Again: re-read Cubby for one row without sending anything.
  opsRevenueCheck:      (id, cid) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/changes/${encodeURIComponent(cid)}/check`, { method: 'POST', body: JSON.stringify({}), timeoutMs: 60_000 }),
  // Cubby's "Tenant rates" import file: the xlsx plus the counts in X-Nexus-In-File /
  // X-Nexus-Held / X-Nexus-Kept-In-File (null when the server did not send or expose them). reqBlob drops
  // the headers, so this one call reads them itself.
  opsRevenueImportFile: (id, changeIds) => _opsRevenueImportFile(id, changeIds),
  // Mark Not Sent: a Not Sure It Landed row, 30+ minutes after it was sent. The server
  // reads Cubby again and only then puts it back to Pending. -> { result, batch }
  opsRevenueNotSent:    (id, cid) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/changes/${encodeURIComponent(cid)}/not-sent`, { method: 'POST', body: JSON.stringify({}), timeoutMs: 60_000 }),
  // Not Entered: Entered in Cubby pressed by mistake. The server reads Cubby and puts the row
  // back to Pending only when Cubby shows no change. -> { result, batch }
  opsRevenueNotEntered: (id, cid) => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/changes/${encodeURIComponent(cid)}/not-entered`, { method: 'POST', body: JSON.stringify({}), timeoutMs: 60_000 }),
  // Leave Out: a Pending / Held / Failed / In Import File row leaves the batch (Removed). An
  // In Import File row is read in Cubby first and may come back Confirmed or Doesn't Match. -> { result, batch }
  opsRevenueLeaveOut:   (id, cid, reason = '') => req(`/facility-ops/revenue/batches/${encodeURIComponent(id)}/changes/${encodeURIComponent(cid)}/leave-out`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}), timeoutMs: 60_000 }),
  // A tenant's rate history, Cubby's notes and the comments log (Oct 28 2026 call, B16).
  opsTenantHistory:     (facilityId, key) => req(`/facility-ops/revenue/tenant-history?${new URLSearchParams({ facility_id: facilityId, key })}`),
  addOpsTenantComment:  (data) => req('/facility-ops/revenue/tenant-comments', { method: 'POST', body: JSON.stringify(data) }),
  withdrawOpsTenantComment: (id) => req(`/facility-ops/revenue/tenant-comments/${encodeURIComponent(id)}/withdraw`, { method: 'POST' }),
  // Operations: stores another operator runs (CubeSmart, Oct 20 2026). Upload
  // with commit=false is a validation preview; commit=true saves (upsert).
  getThirdPartyFacilities: () => req('/third-party/ops-facilities'),
  uploadThirdPartyReport: (file, { kind = 'auto', propertyId = '', asOf = '', commit = false } = {}) => {
    const fd = new FormData();
    fd.append('file', file); fd.append('kind', kind); fd.append('property_id', propertyId);
    fd.append('as_of', asOf); fd.append('commit', commit ? 'true' : 'false');
    return req('/third-party/upload', { method: 'POST', body: fd, timeoutMs: 120_000 });
  },
  // Tickets <-> properties (Neil, Ops review 10/20) - routers/ticket_property.py.
  getTicketPropertyRules:   () => cachedGet('/ticket-property/rules', 300_000),
  // Settings > Tickets > Property Rules (Oct 23): the editor reads fresh and saves.
  getTicketPropertyRulesFresh: () => req('/ticket-property/rules'),
  saveTicketPropertyRules:  (data) => req('/ticket-property/rules', { method: 'PUT', body: JSON.stringify(data) }),
  suggestTicketProperty:    (text) => req(`/ticket-property/suggest?text=${encodeURIComponent(String(text || '').slice(0, 1500))}`),
  getTicketPropertyUnits:   (id) => cachedGet(`/ticket-property/units/${encodeURIComponent(id)}`, 300_000),
  getPropertyLinkSuggestions: () => req('/ticket-property/link-suggestions'),
  applyPropertyLinkSuggestion: (ticketId, body) => req(`/ticket-property/link-suggestions/${encodeURIComponent(ticketId)}`, { method: 'POST', body: JSON.stringify(body) }),
  dismissPropertyLinkSuggestion: (ticketId) => req(`/ticket-property/link-suggestions/${encodeURIComponent(ticketId)}/dismiss`, { method: 'POST' }),
  // Operations > Reports (Neil, Oct 20): Cubby's reports as interactive tables,
  // tenant / unit drill-down, and the Report Builder (saved, shared, scheduled).
  opsReportCatalog: () => req('/ops-reports/catalog'),
  // Old callers pass { facilityId }; the library passes { facilityIds, options } (_opsReportQuery, end of file).
  opsReport: (kind, opts = {}) => req(`/ops-reports/run/${encodeURIComponent(kind)}?${_opsReportQuery(opts)}`),
  opsTenant: (facilityId, customerId) => req(`/ops-reports/tenant?${new URLSearchParams({ facility_id: facilityId, customer_id: customerId })}`),
  opsTenantLedger: (facilityId, customerId) => req(`/ops-reports/tenant/ledger?${new URLSearchParams({ facility_id: facilityId, customer_id: customerId })}`),
  opsUnit: (facilityId, unitId) => req(`/ops-reports/unit?${new URLSearchParams({ facility_id: facilityId, unit_id: unitId })}`),
  opsBuilderRegistry: () => req('/ops-reports/builder/registry'),
  opsBuilderRun: (spec) => req('/ops-reports/builder/run', { method: 'POST', body: JSON.stringify({ spec }) }),
  opsSavedReports: () => req('/ops-reports/saved'),
  createOpsSavedReport: (data) => req('/ops-reports/saved', { method: 'POST', body: JSON.stringify(data) }),
  updateOpsSavedReport: (id, data) => req(`/ops-reports/saved/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteOpsSavedReport: (id) => req(`/ops-reports/saved/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  shareOpsSavedReport: (id, recipient, message = '') => req(`/ops-reports/saved/${encodeURIComponent(id)}/share`, { method: 'POST', body: JSON.stringify({ recipient, message }) }),
  sendOpsSavedReport: (id, toMe = false) => req(`/ops-reports/saved/${encodeURIComponent(id)}/send`, { method: 'POST', body: JSON.stringify({ to_me: toMe }) }),
  // Operations > Site Map (Oct 20): the site model per Cubby facility with the
  // layer facts, the customer link for a unit, and the Customer Entrance pin.
  getOpsSiteMapFacilities: ()            => req('/facility-ops/site-map/facilities'),
  getOpsSiteMap:           (facilityId)  => req(`/facility-ops/site-map?facility_id=${encodeURIComponent(facilityId)}`),
  getOpsCustomerLink:      (facilityId, unit) => req('/facility-ops/site-map/customer-link', { method: 'POST', body: JSON.stringify({ facility_id: facilityId, unit }) }),
  saveOpsEntrance:         (body)        => req('/facility-ops/site-map/entrance', { method: 'PUT', body: JSON.stringify(body) }),
  // Maintenance layer: built by the maintenance work (another branch); a 404 means not connected yet.
  getOpsMaintenanceMap:    (facilityId)  => req(`/facility-ops/maintenance-map?facility_id=${encodeURIComponent(facilityId)}`),
  // Oct 20 2026: one unit's tenant / lease facts and tickets (staff, Operations read)
  getOpsSiteMapUnit:       (facilityId, unit) => req(`/facility-ops/site-map/unit?facility_id=${encodeURIComponent(facilityId)}&unit=${encodeURIComponent(unit)}`),
  getOpsTicketTenant:      (propertyId, unit) => req(`/facility-ops/site-map/tenant?property_id=${encodeURIComponent(propertyId)}&unit=${encodeURIComponent(unit)}`),
  // Email to ticket (Oct 2026, ticket_inbound.py): the support mailbox's log
  // (supervisors, last 100) and a pass now instead of waiting for the loop.
  getTicketInboundLog: (params = {}) => req(`/task-tickets/inbound/log?${new URLSearchParams(params).toString()}`),
  drainTicketInbox: () => req('/task-tickets/inbound/drain', { method: 'POST' }),
  // Tickets > Reports (Oct 2026, backend/ticket_reports.py): the server-side
  // report, its CSV, and the caller's own Weekly Ticket Report email switch.
  getTicketReport: (params = {}) => req(`/task-tickets/reports?${new URLSearchParams(params).toString()}`),
  ticketReportCsv: (params = {}) => reqBlob(`/task-tickets/reports.csv?${new URLSearchParams(params).toString()}`),
  getTicketReportMeta: () => req("/task-tickets/reports/meta"),
  setTicketWeeklyEmail: (on) => req("/task-tickets/reports/weekly-email", { method: "PUT", body: JSON.stringify({ on }) }),
  // Tickets <-> equipment (Oct 2026, backend/routers/ticket_items.py). The
  // picker's choices (ticketId on a ticket; companyId + requester on the
  // create form), a ticket's linked items, link/unlink, and an item's tickets.
  getTicketItemOptions: (params = {}) => req(`/task-tickets/item-options?${new URLSearchParams(params).toString()}`),
  getTicketItems: (id) => req(`/task-tickets/${id}/items`),
  linkTicketItems: (id, itemIds) => req(`/task-tickets/${id}/items`, { method: "POST", body: JSON.stringify({ item_ids: itemIds }) }),
  unlinkTicketItem: (id, itemId) => req(`/task-tickets/${id}/items/${encodeURIComponent(itemId)}`, { method: "DELETE" }),
  // Ticket AI (Oct 2026, backend/routers/ticket_ai.py): what may show, the
  // desk's switch, Suggested Help Topic and the drawer's AI Summary.
  getTicketAiStatus: () => cachedGet("/ticket-ai/status", 60_000),
  getTicketAiSettings: () => req("/ticket-ai/settings"),
  setTicketAiSettings: (enabled) => req("/ticket-ai/settings", { method: "PUT", body: JSON.stringify({ enabled }) }),
  suggestTicketTopics: (data) => req("/ticket-ai/suggest-topics", { method: "POST", body: JSON.stringify(data) }),
  getTicketSuggestedTopic: (id) => req(`/ticket-ai/tickets/${encodeURIComponent(id)}/suggested-topic`),
  getTicketAiSummary: (id) => req(`/ticket-ai/tickets/${encodeURIComponent(id)}/summary`),
  makeTicketAiSummary: (id, refresh = false) => req(`/ticket-ai/tickets/${encodeURIComponent(id)}/summary`, { method: "POST", body: JSON.stringify({ refresh }), timeoutMs: 60_000 }),
  // Operations > Reports library (Oct 20): a report as a formatted file
  // (xlsx | pdf | csv -> {blob, filename}; saveBlob() below saves it), the
  // Report Builder's table as one, and scheduled report emails.
  opsReportExport: (kind, { format = 'xlsx', ...opts } = {}) =>
    reqBlob(`/ops-reports/export/${encodeURIComponent(kind)}?${_opsReportQuery(opts, { format })}`, { timeoutMs: 180_000 }),
  opsBuilderExport: (spec, name, format = 'xlsx') => reqBlob(`/ops-reports/builder/export?format=${encodeURIComponent(format)}`,
    { method: 'POST', body: JSON.stringify({ spec, name }), headers: { 'Content-Type': 'application/json' }, timeoutMs: 180_000 }),
  opsReportSchedules: () => req('/ops-reports/schedules'),
  createOpsReportSchedule: (data) => req('/ops-reports/schedules', { method: 'POST', body: JSON.stringify(data) }),
  updateOpsReportSchedule: (id, data) => req(`/ops-reports/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteOpsReportSchedule: (id) => req(`/ops-reports/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sendOpsReportSchedule: (id, toMe = false) => req(`/ops-reports/schedules/${encodeURIComponent(id)}/send`, { method: 'POST', body: JSON.stringify({ to_me: toMe }) }),
  // Unified Audit Log (Oct 20, Settings > Logs): every change across Nexus
  // with who, Act As, and the field-by-field before/after. `params` are the
  // screen's filters (module, actor, acting_as, action, q, from, to,
  // include_system, cursor, limit); empty values are left out.
  auditEvents: (params = {}) => req(`/audit/events?${new URLSearchParams(params).toString()}`),
  auditEvent: (id) => req(`/audit/events/${encodeURIComponent(id)}`),
  auditRecordHistory: (type, id) => req(`/audit/records/${encodeURIComponent(type)}/${encodeURIComponent(id)}/history`),
  auditFacets: (params = {}) => req(`/audit/facets?${new URLSearchParams(params).toString()}`),
  auditExport: (params = {}) => reqBlob(`/audit/export.csv?${new URLSearchParams(params).toString()}`, { timeoutMs: 120_000 }),
  // People > Sync Employee Codes From Intacct (Charmi, Oct 21 2026): preview,
  // apply the ticked rows, and the per-company nightly switch.
  intacctCodesPreview: () => req('/hr/intacct-codes/preview', { timeoutMs: 60_000 }),
  intacctCodesApply: (items) => req('/hr/intacct-codes/apply', { method: 'POST', body: JSON.stringify({ items }), timeoutMs: 60_000 }),
  intacctCodesSettings: () => req('/hr/intacct-codes/settings'),
  setIntacctCodesNightly: (companyId, nightly) => req('/hr/intacct-codes/settings', { method: 'PUT', body: JSON.stringify({ companyId, nightly }) }),
  // Operations > Ops Budget (Oct 21 2026, routers/ops_budget.py): results vs
  // budget and last year per site. Upload commit=false is a preview; true saves.
  getOpsBudgetFacilities: () => req('/ops-budget/facilities'),
  getOpsBudget: ({ facility, segment = 'self_storage', month = '', period = 'month' }) =>
    req(`/ops-budget?${new URLSearchParams({ facility, segment, month, period })}`),
  getOpsBudgetTrend: ({ facility, segment = 'self_storage', month = '', months = 24 }) =>
    req(`/ops-budget/trend?${new URLSearchParams({ facility, segment, month, months: String(months) })}`),
  uploadOpsBudget: (file, { facilityId = '', commit = false } = {}) => {
    const fd = new FormData();
    fd.append('file', file); fd.append('facility_id', facilityId); fd.append('commit', commit ? 'true' : 'false');
    return req('/ops-budget/upload', { method: 'POST', body: fd, timeoutMs: 120_000 });
  },
  getOpsBudgetLoads: (facility = '') => req(`/ops-budget/loads?${new URLSearchParams({ facility })}`),
  getOpsBudgetLoadFile: (id) => reqBlob(`/ops-budget/loads/${encodeURIComponent(id)}/file`),
  // Operations > Customer Map (Oct 21 2026, routers/ops_customer_map.py): rounded points, counts only.
  getOpsCustomerMap: ({ facility = 'all', state = '', kind = 'all', since = 'all', band = 'all' } = {}) => req(`/facility-ops/customer-map?${new URLSearchParams({ facility, state, kind, since, band })}`),
  // Ops Budget > Hummingbird History (Oct 21 2026): what the last HB export load holds, per site (admins only).
  getOpsHummingbird: () => req('/ops-budget/hummingbird'),
  // Contractor invoices (Oct 21): drafted when a contractor's Time Sheet is
  // finalized, approved and emailed by HR from People > Time > Invoices.
  contractorInvoices:     (status = 'draft') => req(`/contractor-invoices?status=${encodeURIComponent(status)}`),
  contractorInvoicePdf:   (id) => reqBlob(`/contractor-invoices/${encodeURIComponent(id)}/pdf`),   // bearer-authenticated, so a blob, never a bare link
  contractorInvoiceSend:  (id) => req(`/contractor-invoices/${encodeURIComponent(id)}/send`, { method: 'POST' }),
  // ── Knowledge Base rebuild (Oct 2026) - everything under /kb. The old
  // /knowledge-base functions above are retired with the old screens.
  kbMe: () => req("/kb/me"),
  kbHome: () => req("/kb/home"),
  // log: false = do not record a missed search (the header bar's type-ahead).
  kbSearch: (q, { type = "", collection = "", department = "", limit = 30, log = true } = {}) =>
    req(`/kb/search?q=${encodeURIComponent(q || "")}&type=${encodeURIComponent(type)}&collection=${encodeURIComponent(collection)}&department=${encodeURIComponent(department)}&limit=${limit}${log ? "" : "&log=false"}`),
  kbAsk: (question) => req("/kb/ask", { method: "POST", body: JSON.stringify({ question }), timeoutMs: AI_TIMEOUT_MS }),
  kbCollections: () => req("/kb/collections"),
  kbCollection: (id) => req(`/kb/collections/${id}`),
  kbCreateCollection: (data) => req("/kb/collections", { method: "POST", body: JSON.stringify(data) }),
  kbUpdateCollection: (id, data) => req(`/kb/collections/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  kbTags: () => req("/kb/tags"),
  kbPages: (params = {}) => req(`/kb/pages?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))).toString()}`),
  kbPage: (id) => req(`/kb/pages/${id}`),
  kbPageVersion: (id, vid) => req(`/kb/pages/${id}/versions/${vid}`),
  kbPageOriginal: (id) => req(`/kb/pages/${id}/original`),
  kbCreatePage: (data) => req("/kb/pages", { method: "POST", body: JSON.stringify(data) }),
  kbUpdatePage: (id, data) => req(`/kb/pages/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  kbSubmitPage: (id, data = {}) => req(`/kb/pages/${id}/submit`, { method: "POST", body: JSON.stringify(data) }),
  kbWithdrawPage: (id) => req(`/kb/pages/${id}/withdraw`, { method: "POST" }),
  kbPublishPage: (id, data = {}) => req(`/kb/pages/${id}/publish`, { method: "POST", body: JSON.stringify(data) }),
  kbReviewPage: (id, data) => req(`/kb/pages/${id}/review`, { method: "POST", body: JSON.stringify(data) }),
  kbArchivePage: (id) => req(`/kb/pages/${id}/archive`, { method: "POST" }),
  kbRestorePage: (id) => req(`/kb/pages/${id}/restore`, { method: "POST" }),
  kbVerifyPage: (id) => req(`/kb/pages/${id}/verify`, { method: "POST" }),
  kbPinPage: (id) => req(`/kb/pages/${id}/pin`, { method: "POST" }),
  kbFeedback: (id, helpful) => req(`/kb/pages/${id}/feedback`, { method: "POST", body: JSON.stringify({ helpful }) }),
  kbFlagPage: (id, text) => req(`/kb/pages/${id}/flag`, { method: "POST", body: JSON.stringify({ text }) }),
  kbAddComment: (id, text, mentions = []) => req(`/kb/pages/${id}/comments`, { method: "POST", body: JSON.stringify({ text, mentions }) }),
  kbOpenRevision: (id) => req(`/kb/pages/${id}/revisions`, { method: "POST" }),
  kbRevision: (rid) => req(`/kb/revisions/${rid}`),
  kbUpdateRevision: (rid, data) => req(`/kb/revisions/${rid}`, { method: "PATCH", body: JSON.stringify(data) }),
  kbSubmitRevision: (rid, data = {}) => req(`/kb/revisions/${rid}/submit`, { method: "POST", body: JSON.stringify(data) }),
  kbReviewRevision: (rid, data) => req(`/kb/revisions/${rid}/review`, { method: "POST", body: JSON.stringify(data) }),
  kbDiscardRevision: (rid) => req(`/kb/revisions/${rid}/discard`, { method: "POST" }),
  // extra: { time_zone, version } - the signer's own zone (their local date is kept) and the version on their screen.
  kbSign: (id, typed_name, extra = {}) => req(`/kb/pages/${id}/sign`, { method: "POST", body: JSON.stringify({ typed_name, ...extra }) }),
  kbHandbook: () => req("/kb/handbook"),
  kbHandbookHistory: () => req("/kb/handbook/history"),
  kbLoadHandbook: (data) => req("/kb/handbook", { method: "POST", body: JSON.stringify(data), timeoutMs: 90_000 }),
  kbSignatures: (id) => req(`/kb/pages/${id}/signatures`),
  kbNudge: (id, emails = null) => req(`/kb/pages/${id}/nudge`, { method: "POST", body: JSON.stringify({ emails }) }),
  kbStartTask: (id, data) => req(`/kb/pages/${id}/start-task`, { method: "POST", body: JSON.stringify(data) }),
  kbPageTasks: (id) => req(`/kb/pages/${id}/tasks`),
  kbUploadMedia: (data, folder = "pages") => req("/kb/media", { method: "POST", body: JSON.stringify({ data, folder }), timeoutMs: 90_000 }),
  kbImport: (data) => req("/kb/import", { method: "POST", body: JSON.stringify(data), timeoutMs: 90_000 }),
  kbImportConvert: (data) => req("/kb/import/convert", { method: "POST", body: JSON.stringify(data), timeoutMs: 90_000 }),   // Import As Is (no AI)
  kbJob: (id) => req(`/kb/jobs/${id}`),
  kbSuggest: (id, data) => req(`/kb/pages/${id}/suggest`, { method: "POST", body: JSON.stringify(data), timeoutMs: AI_TIMEOUT_MS }),
  kbTranslate: (id, lang) => req(`/kb/pages/${id}/translate`, { method: "POST", body: JSON.stringify({ lang }) }),
  kbTranslation: (id, lang) => req(`/kb/pages/${id}/translations/${lang}`),
  kbRequestPage: (data) => req("/kb/requests", { method: "POST", body: JSON.stringify(data) }),
  kbHealth: () => req("/kb/health"),
  kbResolveFlag: (id, resolution = "") => req(`/kb/flags/${id}/resolve`, { method: "POST", body: JSON.stringify({ resolution }) }),
  kbCloseRequest: (id, resolution = "") => req(`/kb/requests/${id}/close`, { method: "POST", body: JSON.stringify({ resolution }) }),
  kbAssignRequest: (id, email) => req(`/kb/requests/${id}/assign`, { method: "POST", body: JSON.stringify({ email }) }),
  kbSaveSynonyms: (groups) => req("/kb/synonyms", { method: "PUT", body: JSON.stringify({ groups }) }),
  kbMigrationReport: () => req("/kb/migrate", { timeoutMs: 180_000 }),
  kbMigrationApply: () => req("/kb/migrate", { method: "POST", timeoutMs: 600_000 }),
  kbAudienceOptions: () => req("/kb/audience/options"),
  kbAudiencePreview: (audience) => req("/kb/audience/preview", { method: "POST", body: JSON.stringify({ audience }) }),
  kbPeople: () => cachedGet("/kb/people"),
  kbPrintUrl: (id) => `${API_BASE}/kb/print/${id}`,
  // training
  kbTrainingMe: () => req("/kb/training/me"),
  kbCourses: (all = false) => req(`/kb/courses${all ? "?all=true" : ""}`),
  kbCourse: (id) => req(`/kb/courses/${id}`),
  kbCreateCourse: (data) => req("/kb/courses", { method: "POST", body: JSON.stringify(data) }),
  kbCourseBuilder: (id) => req(`/kb/courses/${id}/builder`),
  kbUpdateCourse: (id, data) => req(`/kb/courses/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  kbPublishCourse: (id, data = {}) => req(`/kb/courses/${id}/publish`, { method: "POST", body: JSON.stringify(data) }),
  kbDiscardCourseDraft: (id) => req(`/kb/courses/${id}/discard-draft`, { method: "POST" }),
  kbMarkLessonDone: (cid, lid) => req(`/kb/courses/${cid}/lessons/${lid}/done`, { method: "POST" }),
  kbQuizStart: (cid) => req(`/kb/courses/${cid}/quiz/start`, { method: "POST" }),
  kbQuizSubmit: (aid, answers) => req(`/kb/quiz/${aid}/submit`, { method: "POST", body: JSON.stringify({ answers }) }),
  kbCheckpointStart: (cid, lid) => req(`/kb/courses/${cid}/lessons/${lid}/checkpoint/start`, { method: "POST" }),
  kbCheckpointSubmit: (aid, answers) => req(`/kb/checkpoint/${aid}/submit`, { method: "POST", body: JSON.stringify({ answers }) }),
  kbUnlockQuiz: (cid, email, note = "") => req(`/kb/courses/${cid}/unlock`, { method: "POST", body: JSON.stringify({ email, note }) }),
  kbCourseReport: (cid) => req(`/kb/courses/${cid}/report`),
  // In-person training (WP 5.1): sessions, attendance, hands-on sign-off.
  kbSessions: (cid) => req(`/kb/courses/${cid}/sessions`),
  kbReadingReport: (days = 30) => req(`/kb/reports/reading?days=${days}`),   // WP 5.4
  kbPhotoReviews: () => req("/kb/photo-reviews"),   // WP 5.5 photo proof
  kbDecidePhoto: (id, decision, note = "") => req(`/kb/photo-reviews/${id}/decide`, { method: "POST", body: JSON.stringify({ decision, note }) }),
  kbVideoUploadLink: (content_type, size) => req("/kb/media/video-upload", { method: "POST", body: JSON.stringify({ content_type, size }) }),   // WP 5.10
  kbExport: (format = "pdf", collection = "") => reqBlob(`/kb/export?format=${format}${collection ? `&collection=${encodeURIComponent(collection)}` : ""}`),   // WP 5.11
  kbTrainingReport: (months = 6) => req(`/kb/reports/training?months=${months}`),   // WP 5.6
  kbCourseFeedback: (cid, rating, comment = "") => req(`/kb/courses/${cid}/feedback`, { method: "POST", body: JSON.stringify({ rating, comment }) }),   // WP 5.7
  kbCreateSession: (cid, data) => req(`/kb/courses/${cid}/sessions`, { method: "POST", body: JSON.stringify(data) }),
  kbUpdateSession: (sid, data) => req(`/kb/sessions/${sid}`, { method: "PATCH", body: JSON.stringify(data) }),
  kbMarkAttendance: (sid, email, status, note = "") => req(`/kb/sessions/${sid}/attendance`, { method: "POST", body: JSON.stringify({ email, status, note }) }),
  kbSignOff: (cid, email, note = "") => req(`/kb/courses/${cid}/sign-off`, { method: "POST", body: JSON.stringify({ email, note }) }),
  kbAssignCourse: (cid, emails, due_date = "") => req(`/kb/courses/${cid}/assign`, { method: "POST", body: JSON.stringify({ emails, due_date }) }),
  kbCourseAssignments: (cid) => req(`/kb/courses/${cid}/assignments`),
  kbRemoveAssignment: (aid) => req(`/kb/assignments/${aid}`, { method: "DELETE" }),
  kbRules: () => req("/kb/rules"),
  kbCreateRule: (data) => req("/kb/rules", { method: "POST", body: JSON.stringify(data) }),
  kbDeleteRule: (id) => req(`/kb/rules/${id}`, { method: "DELETE" }),
  kbPlans: () => req("/kb/plans"),
  kbCreatePlan: (data) => req("/kb/plans", { method: "POST", body: JSON.stringify(data) }),
  kbUpdatePlan: (id, data) => req(`/kb/plans/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  kbAssignPlan: (id, emails) => req(`/kb/plans/${id}/assign`, { method: "POST", body: JSON.stringify({ emails }) }),
  kbGenerateCourse: (cid, data) => req(`/kb/courses/${cid}/generate`, { method: "POST", body: JSON.stringify(data) }),
  kbCertificateLookup: (serial) => req(`/kb/certificates/lookup?serial=${encodeURIComponent(serial)}`),
  kbCertificatePdf: (id) => reqBlob(`/kb/certificates/${id}/pdf`),
  kbCompliance: (params = {}) => req(`/kb/compliance?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))).toString()}`),
  kbComplianceNudge: (emails) => req("/kb/compliance/nudge", { method: "POST", body: JSON.stringify({ emails }) }),
  // Learning paths and the catalog (Neil, 11/07/2026)
  kbCatalog: () => req("/kb/catalog"),
  kbPlan: (id) => req(`/kb/plans/${id}`),
  kbEnrollPlan: (id) => req(`/kb/plans/${id}/enroll`, { method: "POST" }),
  // Keeps Up and the Refresher (Neil, 11/07/2026)
  kbMarkReviewed: (id) => req(`/kb/courses/${id}/reviewed`, { method: "POST" }),
  kbLearn: (module) => req(`/kb/learn?module=${encodeURIComponent(module || "")}`),
  // the lessons that teach from one Documentation page (a lesson's `docs`, 12/24/2026)
  kbLearnDoc: (doc) => req(`/kb/learn?doc=${encodeURIComponent(doc || "")}`),
  kbRefresherToday: () => req("/kb/refresher/today"),
  kbRefresherAnswer: (item_id, answer) => req("/kb/refresher/answer", { method: "POST", body: JSON.stringify({ item_id, answer }) }),
  // the help widget's corpus, in the shape docsSearch.buildKbSections reads
  kbCorpusDocs: () => req("/kb/pages?status=approved").then((rows) => (rows || []).map((d) => ({
    id: d.id, title: d.title, status: d.status, doc_code: d.code, doc_type: d.type_label, departments: (d.collection || []).map((c) => c.name).join(", "),
    service: "", tags: (d.tags || []).join(","), body: { purpose: d.summary || "" }, content_text: d.summary || "",
  }))),
  kbCorpusCourses: () => req("/kb/courses").then((rows) => (rows || []).map((c) => ({ ...c, course_code: c.code, overview: [] }))),
  // What The New Hire Will Be Asked - the packet editor's unsaved documents and form
  packetIntakePreview: (data) => req('/hr/packets/intake-preview', { method: 'POST', body: JSON.stringify(data) }),
  // People > Records Audit - missing details and expired documents (hr_record_audit.py)
  getRecordsAudit: () => req('/hr/checklists/records-audit'),
  // A picture ID kept in Egnyte (Neil, 12/16/2026): the folder to look in, and Seen in Egnyte.
  getPictureIdFolder: (employeeId) => req(`/hr/checklists/records-audit/${encodeURIComponent(employeeId)}/picture-id`),
  markPictureIdSeen: (employeeId, body) => req(`/hr/checklists/records-audit/${encodeURIComponent(employeeId)}/picture-id`, { method: 'POST', body: JSON.stringify(body || {}) }),

  // Task labels (Oct 22 2026): the company's label colors, for labels on
  // tasks the caller can open (tasks/labels.js). `all` = Manage's view: the
  // whole map and every label in use with counts (managers). Changes name
  // the company only when someone in several companies picks one.
  getTaskLabels: ({ company = "", all = false } = {}) => req(`/task-labels?${new URLSearchParams({ ...(company ? { company } : {}), ...(all ? { all: "true" } : {}) }).toString()}`),
  // What a rename / delete would change (rules, row colors, saved views, templates).
  getTaskLabelImpact: (name, company = "") => req(`/task-labels/impact?${new URLSearchParams({ name, ...(company ? { company } : {}) }).toString()}`),
  setTaskLabelColor: (name, color, company = "") => req("/task-labels/color", { method: "PUT", body: JSON.stringify({ name, color, company }) }),
  renameTaskLabel: (name, to, company = "") => req("/task-labels/rename", { method: "POST", body: JSON.stringify({ name, to, company }) }),
  deleteTaskLabel: (name, company = "") => req("/task-labels/delete", { method: "POST", body: JSON.stringify({ name, company }) }),
  // The batch bar's Add Label / Remove Label: merged into each task's labels.
  bulkTaskLabels: (ids, { add = [], remove = [] } = {}) => req("/tasks/bulk", { method: "POST", body: JSON.stringify({ ids, tags_add: add, tags_remove: remove }) }),

  // Build Mode (Oct 24 2026, frontend/src/devnotes, backend routers/dev_notes.py):
  // pins on the live app that Claude Code picks up from a terminal. /enabled
  // answers { enabled: false } for anyone without the grant - never a 403.
  devNotesEnabled: () => req("/dev-notes/enabled"),
  devNotesSaveSettings: (data) => req("/dev-notes/settings", { method: "PUT", body: JSON.stringify(data) }),
  devNotesCreate: (data) => req("/dev-notes", { method: "POST", body: JSON.stringify(data) }),
  devNotesList: (params = {}) => req(`/dev-notes?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null && v !== false))).toString()}`),
  devNotesPins: (route, sub = "") => req(`/dev-notes/pins?${new URLSearchParams({ route: route || "", sub: sub || "" }).toString()}`),
  devNotesGet: (id) => req(`/dev-notes/${encodeURIComponent(id)}`),
  devNotesPatch: (id, data) => req(`/dev-notes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  devNotesThread: (id, text, imageUrl = "") => req(`/dev-notes/${encodeURIComponent(id)}/thread`, { method: "POST", body: JSON.stringify({ text, imageUrl }) }),
  devNotesVerify: (id, accepted, comment = "") => req(`/dev-notes/${encodeURIComponent(id)}/verify`, { method: "POST", body: JSON.stringify({ accepted, comment }) }),
  devNotesDispatch: (data = {}) => req("/dev-notes/dispatch", { method: "POST", body: JSON.stringify(data) }),
  devNotesSessions: (params = {}) => req(`/dev-notes/sessions?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))).toString()}`),
  devNotesSessionPatch: (id, data) => req(`/dev-notes/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  devNotesSessionReport: (id) => reqBlob(`/dev-notes/sessions/${encodeURIComponent(id)}/report`, { timeoutMs: 60000 }),
  devNotesTeamsPost: (data) => req("/dev-notes/teams-post", { method: "POST", body: JSON.stringify(data) }),
  devNotesClaudeConnection: () => req("/dev-notes/claude-connection"),
  devNotesTokens: () => req("/dev-notes/tokens"),
  devNotesTokenCreate: (label) => req("/dev-notes/tokens", { method: "POST", body: JSON.stringify({ label }) }),
  devNotesTokenRevoke: (id) => req(`/dev-notes/tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // { pins: {...}, medianPinToPrHours, reopenRate, firstClaimHitRate } - the Sessions tab's Stats strip.
  devNotesStats: () => req("/dev-notes/stats"),
  // Build Mode v2: a pin on someone's area is held for them until they (or a
  // Global Admin) release it to Claude Code; a pin Ready To Check is accepted
  // or reopened (a note is required to reopen) against its local preview.
  devNotesRelease: (id) => req(`/dev-notes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ release: true }) }),
  devNotesPreviewVerdict: (id, { accepted, comment = "" } = {}) => req(`/dev-notes/${encodeURIComponent(id)}/preview-verdict`, { method: "POST", body: JSON.stringify({ accepted: !!accepted, comment }) }),
  // Merge To Dev (11/12/2026): a Super Administrator merges the pin's pull request; the look reads only.
  // A ticket becomes one pin in the caller's Build Session (11/12/2026).
  devNotesFromTicket: (ticketId) => req(`/dev-notes/from-ticket/${encodeURIComponent(ticketId)}`, { method: "POST" }),
  devNotesMergeLook: (id) => req(`/dev-notes/${encodeURIComponent(id)}/merge`),
  devNotesMerge: (id, headSha) => req(`/dev-notes/${encodeURIComponent(id)}/merge`, { method: "POST", body: JSON.stringify({ headSha }) }),
  // { owner: {name, email} | null, held } for a source stamp - the composer
  // asks before saving whether the pin would be held for that owner.
  devNotesOwnerOf: (path) => req(`/dev-notes/owner-of?${new URLSearchParams({ path: path || "" }).toString()}`),
  // Claude Code in the cloud (Neil, 11/12/2026): the developer's own scheduled
  // task trigger, saved once - Send To Claude Code then starts a cloud session.
  // The server never sends the trigger token back.
  devNotesCloud: () => req("/dev-notes/cloud"),
  devNotesCloudSave: (fireUrl, token) => req("/dev-notes/cloud", { method: "PUT", body: JSON.stringify({ fireUrl, token }) }),
  devNotesCloudClear: () => req("/dev-notes/cloud", { method: "DELETE" }),
  devNotesCloudStart: (noteIds = []) => req("/dev-notes/cloud/start", { method: "POST", body: JSON.stringify({ noteIds }) }),
  // ── More Details: custom fields on employee records (Oct 27 2026) ──
  // Definitions (Settings > People & Access); one person's values in People
  // ({ fields, values, canEdit } - HR Only ones only for HR); My HR's own.
  // A save sends only the changed fields: { [fieldKey]: value }.
  hrCustomFields: (includeArchived = false) => req(`/hr/custom-fields${includeArchived ? "?include_archived=true" : ""}`),
  hrCustomFieldCreate: (data) => req("/hr/custom-fields", { method: "POST", body: JSON.stringify(data) }),
  hrCustomFieldUpdate: (id, data) => req(`/hr/custom-fields/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  hrCustomFieldsReorder: (ids) => req("/hr/custom-fields/reorder", { method: "POST", body: JSON.stringify({ ids }) }),
  hrEmployeeCustomFields: (eid) => req(`/hr/employees/${encodeURIComponent(eid)}/custom-fields`),
  hrEmployeeCustomFieldsSave: (eid, values) => req(`/hr/employees/${encodeURIComponent(eid)}/custom-fields`, { method: "PUT", body: JSON.stringify({ values }) }),
  myHrCustomFields: () => req("/myhr/custom-fields"),
  myHrCustomFieldsSave: (values) => req("/myhr/custom-fields", { method: "PUT", body: JSON.stringify({ values }) }),
  // ── People Analytics (Oct 27 2026): every number from backend/hr_analytics.py ──
  // { company, type: employees|contractors|all, from_month, to_month (YYYY-MM), parts }
  getHrAnalytics: (params = {}) => req(`/hr/analytics/summary?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))).toString()}`),
  // The people behind one number: { metric, month, key } plus the same filters.
  getHrAnalyticsPeople: (params = {}) => req(`/hr/analytics/people?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))).toString()}`),
  // Approvals (Oct 27 2026): everything waiting on my decision, across
  // modules - {rows, counts, groups, groupLabels, errors, total}. The
  // decisions go to each module's own endpoint (lib/approvalActions.js).
  approvalsInbox: () => req("/approvals/inbox"),
  approvalsHistory: (days = 30) => req(`/approvals/history?days=${encodeURIComponent(days)}`),
  approvalsDecided: (data) => req("/approvals/decided", { method: "POST", body: JSON.stringify(data) }),
  // HR letters (Neil, Oct 27 2026, routers/hr_letters.py): employees request
  // them from My HR, HR for their company issues them through Nexus Sign.
  hrLetterTypes: () => req('/letter-requests/types'),
  hrLettersMine: () => req('/letter-requests/mine'),
  hrLetterRequest: (data) => req('/letter-requests', { method: 'POST', body: JSON.stringify(data) }),
  hrLetterQueue: (status = 'open') => req(`/letter-requests/queue?status=${encodeURIComponent(status)}`),
  hrLetterReview: (id) => req(`/letter-requests/${encodeURIComponent(id)}/review`),
  hrLetterStartReview: (id) => req(`/letter-requests/${encodeURIComponent(id)}/start-review`, { method: 'POST' }),
  hrLetterSaveValues: (id, data) => req(`/letter-requests/${encodeURIComponent(id)}/values`, { method: 'PUT', body: JSON.stringify(data) }),
  hrLetterPreview: (id, data) => reqBlob(`/letter-requests/${encodeURIComponent(id)}/preview`, { method: 'POST', body: JSON.stringify(data || {}), headers: { 'Content-Type': 'application/json' } }),
  hrLetterIssue: (id, data) => req(`/letter-requests/${encodeURIComponent(id)}/issue`, { method: 'POST', body: JSON.stringify(data) }),
  hrLetterDecline: (id, reason) => req(`/letter-requests/${encodeURIComponent(id)}/decline`, { method: 'POST', body: JSON.stringify({ reason }) }),
  hrLetterSettings: (companyId = '') => req(`/letter-requests/settings?company_id=${encodeURIComponent(companyId || '')}`),
  hrLetterSettingsSave: (companyId, data) => req(`/letter-requests/settings?company_id=${encodeURIComponent(companyId || '')}`, { method: 'PUT', body: JSON.stringify(data) }),
  // Duplicate Day (HR only, Oct 27 2026): copy one day onto others; dry_run is the preview.
  timeDuplicateDay: (data) => req("/timeclock/duplicate-day", { method: "POST", body: JSON.stringify(data) }),
  timeDuplicateDayUndo: (batchId) => req(`/timeclock/duplicate-day/${encodeURIComponent(batchId)}/undo`, { method: "POST" }),
  // Add Time From Record (HR only, Oct 27 2026): the review grid's days, the
  // record itself (a picture or PDF, staged in the private hr-docs bucket) and
  // a five-minute link to open it. The batch saves through timeDuplicateDay.
  timeRecordDays: (email, start, end) => req(`/timeclock/duplicate-day/days?email=${encodeURIComponent(email)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
  timeRecordSourceDoc: (email, file) => { const fd = new FormData(); fd.append('file', file); return req(`/timeclock/duplicate-day/source-doc?email=${encodeURIComponent(email)}`, { method: 'POST', body: fd, timeoutMs: 120_000 }); },
  timeRecordSourceDocUrl: (batchId) => req(`/timeclock/duplicate-day/${encodeURIComponent(batchId)}/source-doc`),
  // Hiring before the candidate (Neil, Oct 27 2026, routers/hiring.py):
  // headcount requests (department line, then HR) and the job openings an
  // approval makes. Salary / pay fields come back only for Pay & Benefits.
  headcountMeta: (companyId = '') => req(`/hiring/headcount/meta?company_id=${encodeURIComponent(companyId || '')}`),
  listHeadcount: () => req('/hiring/headcount'),
  createHeadcount: (data) => req('/hiring/headcount', { method: 'POST', body: JSON.stringify(data) }),
  updateHeadcount: (id, data) => req(`/hiring/headcount/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  submitHeadcount: (id) => req(`/hiring/headcount/${encodeURIComponent(id)}/submit`, { method: 'POST' }),
  decideHeadcount: (id, decision, note = '') => req(`/hiring/headcount/${encodeURIComponent(id)}/decide`, { method: 'POST', body: JSON.stringify({ decision, note }) }),
  // Off for every company until Settings > Hiring & Onboarding turns it on (Neil, Oct 30 2026).
  headcountSettings: (company) => req(`/hiring/headcount/settings?company=${encodeURIComponent(company || '')}`),
  headcountSaveSettings: (company, on) => req('/hiring/headcount/settings', { method: 'PUT', body: JSON.stringify({ company, on: !!on }) }),
  // A Draft opening started by hand - only where Headcount Requests are off.
  createOpening: (data) => req('/hiring/openings', { method: 'POST', body: JSON.stringify(data) }),
  listOpenings: () => req('/hiring/openings'),
  updateOpening: (id, data) => req(`/hiring/openings/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  openingPosting: (id) => req(`/hiring/openings/${encodeURIComponent(id)}/posting`),
  careersLinks: () => req('/hiring/careers-links'),
  // Probation (Oct 27 2026, routers/hr_probation.py): a person's record, the
  // manager's recommendation / HR's decision, HR's tracking controls, the
  // letter, and Settings > Hiring & Onboarding > Probation.
  probationGet: (eid) => req(`/hr/employees/${encodeURIComponent(eid)}/probation`),
  probationDecide: (eid, data) => req(`/hr/employees/${encodeURIComponent(eid)}/probation/decision`, { method: 'POST', body: JSON.stringify(data) }),
  probationApprove: (eid, data = {}) => req(`/hr/employees/${encodeURIComponent(eid)}/probation/approve`, { method: 'POST', body: JSON.stringify(data) }),
  probationDecline: (eid, note) => req(`/hr/employees/${encodeURIComponent(eid)}/probation/decline`, { method: 'POST', body: JSON.stringify({ note }) }),
  probationStart: (eid, data = {}) => req(`/hr/employees/${encodeURIComponent(eid)}/probation/start`, { method: 'POST', body: JSON.stringify(data) }),
  probationEdit: (eid, data) => req(`/hr/employees/${encodeURIComponent(eid)}/probation`, { method: 'PATCH', body: JSON.stringify(data) }),
  probationSendLetter: (eid) => req(`/hr/employees/${encodeURIComponent(eid)}/probation/send-letter`, { method: 'POST' }),
  probationLetterPreview: (eid, data) => reqBlob(`/hr/employees/${encodeURIComponent(eid)}/probation/letter-preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), timeoutMs: 60000 }),
  probationSettings: (company = '') => req(`/hr/probation/settings?company=${encodeURIComponent(company || '')}`),
  probationSaveSettings: (data) => req('/hr/probation/settings', { method: 'PUT', body: JSON.stringify(data) }),
  // Remove From Probation (Oct 29 2026) - HR only, a reason required; nothing restarts it by itself.
  probationRemove: (eid, reason) => req(`/hr/employees/${encodeURIComponent(eid)}/probation/remove`, { method: 'POST', body: JSON.stringify({ reason }) }),
  // Salary advances (Neil, Oct 27 2026; on the Time Sheet since Oct 29): HR
  // decides, pays out and changes the repayment schedule.
  salaryAdvancesPending:    ()          => req('/salary-advances/pending'),
  personSalaryAdvances:     (email)     => req(`/salary-advances/person/${encodeURIComponent(email)}`),
  decideSalaryAdvance:      (id, body)  => req(`/salary-advances/${encodeURIComponent(id)}/decide`, { method: 'POST', body: JSON.stringify(body) }),
  cancelSalaryAdvance:      (id, body)  => req(`/salary-advances/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify(body || {}) }),
  paySalaryAdvance:         (id, body)  => req(`/salary-advances/${encodeURIComponent(id)}/paid`, { method: 'POST', body: JSON.stringify(body) }),
  moveSalaryAdvanceInstallment: (id, iid, body) => req(`/salary-advances/${encodeURIComponent(id)}/installments/${encodeURIComponent(iid)}/move`, { method: 'POST', body: JSON.stringify(body) }),
  setSalaryAdvanceSchedule: (id, body)  => req(`/salary-advances/${encodeURIComponent(id)}/schedule`, { method: 'PUT', body: JSON.stringify(body) }),
  // People > Offboarding (Exits until 12/28/2026): who is leaving, what is left, the final pay figures.
  exitStatements:           (includeClosed = false) => req(`/exit-statements${includeClosed ? '?include_closed=true' : ''}`),
  exitStatement:            (eid)       => req(`/exit-statements/${encodeURIComponent(eid)}`),
  generateExitStatement:    (eid, figures = '') => req(`/exit-statements/${encodeURIComponent(eid)}/generate`, { method: 'POST', body: JSON.stringify({ figures }) }),
  closeExitStatement:       (eid, note = '') => req(`/exit-statements/${encodeURIComponent(eid)}/close`, { method: 'POST', body: JSON.stringify({ note }) }),

  // Performance: goals and 1:1s (Neil, Oct 27 2026) - routers/performance.py.
  // Workday > Performance (mine and my team), People > Performance (HR).
  perfMe: () => req("/performance/me"),
  perfGoals: (scope = "mine", { person = "", company = "", archived = false } = {}) =>
    req(`/performance/goals?${new URLSearchParams({ scope, person, company, archived: archived ? "true" : "false" }).toString()}`),
  perfGoal: (id) => req(`/performance/goals/${encodeURIComponent(id)}`),
  perfGoalCreate: (data) => req("/performance/goals", { method: "POST", body: JSON.stringify(data) }),
  perfGoalUpdate: (id, data) => req(`/performance/goals/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  perfGoalCheckin: (id, data) => req(`/performance/goals/${encodeURIComponent(id)}/checkins`, { method: "POST", body: JSON.stringify(data) }),
  perfCheckinUpdate: (goalId, id, data) => req(`/performance/goals/${encodeURIComponent(goalId)}/checkins/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  perfGoalArchive: (id, restore = false) => req(`/performance/goals/${encodeURIComponent(id)}/archive?restore=${restore ? "true" : "false"}`, { method: "POST" }),
  perfTeam: () => req("/performance/team"),
  perfPeople: () => req("/performance/people"),
  perfPeopleNumbers: () => req("/performance/people/numbers"),
  // The teammate's page, goals answered, wins and KPIs (12/21/2026) - perf_wins.py, perf_kpis.py.
  perfHome: () => req("/performance/home"),
  perfWinAdd: (text) => req("/performance/wins", { method: "POST", body: JSON.stringify({ text }) }),
  perfWinUpdate: (id, text) => req(`/performance/wins/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ text }) }),
  perfWinRemove: (id) => req(`/performance/wins/${encodeURIComponent(id)}`, { method: "DELETE" }),
  perfGoalAccept: (id) => req(`/performance/goals/${encodeURIComponent(id)}/accept`, { method: "POST" }),
  perfGoalTalk: (id, note = "") => req(`/performance/goals/${encodeURIComponent(id)}/talk`, { method: "POST", body: JSON.stringify({ note }) }),
  perfGoalCelebrated: (id, note = "") => req(`/performance/goals/${encodeURIComponent(id)}/celebrated`, { method: "POST", body: JSON.stringify({ note }) }),
  perfKpiOptions: (people = [], site = "") => req(`/performance/kpi-options?${new URLSearchParams({ people: people.join(","), site }).toString()}`),
  perfKpiRoles: () => req("/performance/kpi-roles"),
  perfPersonKpis: (person = "") => req(`/performance/person-kpis?person=${encodeURIComponent(person || "")}`),
  perfKpiGive: (data) => req("/performance/kpi-targets", { method: "POST", body: JSON.stringify(data) }),
  perfKpiEnd: (id) => req(`/performance/kpi-targets/${encodeURIComponent(id)}`, { method: "DELETE" }),
  perfOneOnOneAsk: (note = "") => req("/performance/one-on-ones/ask", { method: "POST", body: JSON.stringify({ note }) }),
  perfReviewSecond: (id, data) => req(`/performance/reviews/${encodeURIComponent(id)}/second`, { method: "PUT", body: JSON.stringify(data) }),
  perfOneOnOnes: () => req("/performance/one-on-ones"),
  perfOneOnOne: (id) => req(`/performance/one-on-ones/${encodeURIComponent(id)}`),
  perfOneOnOneCreate: (data) => req("/performance/one-on-ones", { method: "POST", body: JSON.stringify(data), timeoutMs: 60000 }),
  perfOneOnOneEnd: (id) => req(`/performance/one-on-ones/${encodeURIComponent(id)}/end`, { method: "POST", timeoutMs: 60000 }),
  perfOneOnOneMove: (id, data) => req(`/performance/one-on-ones/${encodeURIComponent(id)}/reschedule`, { method: "POST", body: JSON.stringify(data), timeoutMs: 60000 }),
  perfMeetingUpdate: (id, data) => req(`/performance/meetings/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  perfAgendaAdd: (meetingId, text) => req(`/performance/meetings/${encodeURIComponent(meetingId)}/agenda`, { method: "POST", body: JSON.stringify({ text }) }),
  perfAgendaUpdate: (id, data) => req(`/performance/agenda/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  perfAgendaRemove: (id) => req(`/performance/agenda/${encodeURIComponent(id)}`, { method: "DELETE" }),
  perfActionAdd: (meetingId, data) => req(`/performance/meetings/${encodeURIComponent(meetingId)}/actions`, { method: "POST", body: JSON.stringify(data) }),
  perfActionUpdate: (id, data) => req(`/performance/actions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  perfActionRemove: (id) => req(`/performance/actions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  perfSettings: (company = "") => req(`/performance/settings?company=${encodeURIComponent(company || "")}`),
  perfSettingsSave: (data) => req("/performance/settings", { method: "PUT", body: JSON.stringify(data) }),
  // KPI scorecards per department (Charmi, 10/30/2026) - routers/perf_scorecards.py.
  perfScorecards: (company) => req(`/performance/scorecards?company=${encodeURIComponent(company || "")}`),
  perfScorecardSave: (data) => req("/performance/scorecards", { method: "PUT", body: JSON.stringify(data) }),
  perfScorecardRetire: (id) => req(`/performance/scorecards/${encodeURIComponent(id)}/retire`, { method: "POST" }),
  perfScorecardCopySource: (company, sourceId) => req(`/performance/scorecards/copy-source/${encodeURIComponent(sourceId)}?company=${encodeURIComponent(company || "")}`),
  perfSharedScorecardSave: (data) => req("/performance/scorecards/shared", { method: "PUT", body: JSON.stringify(data) }),
  perfMyScorecard: () => req("/performance/scorecards/current"),
  perfScore: (person = "", month = "") => req(`/performance/score?person=${encodeURIComponent(person || "")}&month=${encodeURIComponent(month || "")}`),
  perfTeamScores: (month = "") => req(`/performance/score/team?month=${encodeURIComponent(month || "")}`),
  perfRateKpi: (data) => req("/performance/score/rating", { method: "PUT", body: JSON.stringify(data) }),
  // Bonus plans per role and bonus runs (Oct 30 2026) - routers/perf_bonus.py.
  perfBonusPlans: (company) => req(`/performance/bonus/plans?company=${encodeURIComponent(company || "")}`),
  perfBonusPlanSave: (data) => req("/performance/bonus/plans", { method: "PUT", body: JSON.stringify(data) }),
  perfBonusRuns: (company) => req(`/performance/bonus/runs?company=${encodeURIComponent(company || "")}`),
  perfBonusRunStart: (data) => req("/performance/bonus/runs", { method: "POST", body: JSON.stringify(data) }),
  perfBonusRun: (id) => req(`/performance/bonus/runs/${encodeURIComponent(id)}`),
  perfBonusLineAdjust: (id, data) => req(`/performance/bonus/lines/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }),
  perfBonusRunApprove: (id) => req(`/performance/bonus/runs/${encodeURIComponent(id)}/approve`, { method: "POST" }),
  perfBonusRunPay: (id) => req(`/performance/bonus/runs/${encodeURIComponent(id)}/pay`, { method: "POST" }),
  perfBonusRunCancel: (id) => req(`/performance/bonus/runs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  perfBonusReview: () => req("/performance/bonus/review"),
  perfBonusReadiness: (company, period) => req(`/performance/bonus/readiness?company=${encodeURIComponent(company || "")}&period=${encodeURIComponent(period || "")}`),
  perfBonusRunUpdate: (id, data) => req(`/performance/bonus/runs/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }),
  perfBonusRunReviewed: (id, emails = []) => req(`/performance/bonus/runs/${encodeURIComponent(id)}/reviewed`, { method: "POST", body: JSON.stringify({ emails }) }),
  perfBonusPlanHistory: (id) => req(`/performance/bonus/plans/${encodeURIComponent(id)}/history`),
  perfKpis: (company) => req(`/performance/kpis?company=${encodeURIComponent(company || "")}`),
  perfKpiCreate: (data) => req("/performance/kpis", { method: "POST", body: JSON.stringify(data) }),
  perfKpiUpdate: (id, data) => req(`/performance/kpis/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),

  // Performance review cycles (Neil, Oct 27 2026) - routers/perf_reviews.py.
  perfCycles: (company = "") => req(`/performance/cycles?company=${encodeURIComponent(company || "")}`),
  perfCycle: (id) => req(`/performance/cycles/${encodeURIComponent(id)}`),
  perfCycleCreate: (data) => req("/performance/cycles", { method: "POST", body: JSON.stringify(data), timeoutMs: 60000 }),
  perfCycleClose: (id, force = false) => req(`/performance/cycles/${encodeURIComponent(id)}/close`, { method: "POST", body: JSON.stringify({ force }) }),
  perfReviews: (person = "") => req(`/performance/reviews${person ? `?person=${encodeURIComponent(person)}` : ""}`),
  perfReview: (id) => req(`/performance/reviews/${encodeURIComponent(id)}`),
  perfReviewSelf: (id, data) => req(`/performance/reviews/${encodeURIComponent(id)}/self`, { method: "PUT", body: JSON.stringify(data) }),
  perfReviewManager: (id, data) => req(`/performance/reviews/${encodeURIComponent(id)}/manager`, { method: "PUT", body: JSON.stringify(data) }),
  perfReviewReturn: (id, note) => req(`/performance/reviews/${encodeURIComponent(id)}/return`, { method: "POST", body: JSON.stringify({ note }) }),
  perfReviewReviewer: (id, email) => req(`/performance/reviews/${encodeURIComponent(id)}/reviewer`, { method: "POST", body: JSON.stringify({ email }) }),
  perfReviewShare: (id) => req(`/performance/reviews/${encodeURIComponent(id)}/share`, { method: "POST" }),
  perfReviewRecall: (id, note = "") => req(`/performance/reviews/${encodeURIComponent(id)}/recall`, { method: "POST", body: JSON.stringify({ note }) }),
  // Performance, made simple (Oct 29 2026) - My Numbers, goal approval,
  // Share All Ready, Remove From Cycle, the employee's Acknowledge.
  perfScorecard: ({ email = "", period = "quarter", start = "", end = "" } = {}) =>
    req(`/performance/scorecard?${new URLSearchParams({ email, period, start, end }).toString()}`),
  perfGoalApprove: (id) => req(`/performance/goals/${encodeURIComponent(id)}/approve`, { method: "POST" }),
  perfCycleShareAll: (id) => req(`/performance/cycles/${encodeURIComponent(id)}/share-all`, { method: "POST" }),
  perfReviewRemove: (id) => req(`/performance/reviews/${encodeURIComponent(id)}/remove`, { method: "POST" }),
  perfReviewAcknowledge: (id, comment = "") => req(`/performance/reviews/${encodeURIComponent(id)}/acknowledge`, { method: "POST", body: JSON.stringify({ comment }), timeoutMs: 60000 }),
  // India Contractor Policy (Neil, Oct 27 2026, docs/India-Contractor-Pay.md):
  // the per-company switch and Policy Starts - { mode: '' | 'on' | 'off',
  // startDate, enabled, companyCountry, hasOverride, companies }.
  timeIndiaPolicyGet: (company = "") => req(`/timeclock/payroll/india-contractor-policy${company ? `?company=${encodeURIComponent(company)}` : ""}`),
  timeIndiaPolicySet: (data, company = "") => req(`/timeclock/payroll/india-contractor-policy${company ? `?company=${encodeURIComponent(company)}` : ""}`, { method: "PUT", body: JSON.stringify(data) }),
  // Extra Time claims: the contractor files / edits / withdraws; HR, the HR
  // contact or a Global Admin approves (fewer hours allowed) or declines.
  extraTimeFile: (data) => req("/extra-time/claims", { method: "POST", body: JSON.stringify(data) }),
  extraTimeEdit: (id, data) => req(`/extra-time/claims/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }),
  extraTimeWithdraw: (id) => req(`/extra-time/claims/${encodeURIComponent(id)}/withdraw`, { method: "POST" }),
  extraTimeDecide: (id, data) => req(`/extra-time/claims/${encodeURIComponent(id)}/decide`, { method: "POST", body: JSON.stringify(data) }),
  extraTimeQueue: () => req("/extra-time/queue"),
  // Workflows (Oct 28 2026, routers/workflows.py): the module's every route,
  // one wf* function each. Query strings drop empty values so the server
  // sees only the filters the person set.
  wfCatalog: () => req("/workflows/catalog"),
  wfCatalogSeen: () => req("/workflows/catalog/seen", { method: "POST" }),
  wfList: (params = {}) => req(`/workflows${_wfQs(params)}`),
  wfCreate: (data) => req("/workflows", { method: "POST", body: JSON.stringify(data) }),
  wfGet: (id) => req(`/workflows/${encodeURIComponent(id)}`),
  // The draft plus the name / scope / run-as the builder edits beside it (PUT body {definition, name?, companyId?, runAs?}).
  wfSaveDraft: (id, definition, meta = {}) => req(`/workflows/${encodeURIComponent(id)}/draft`, { method: "PUT", body: JSON.stringify({ ...meta, definition }) }),
  wfPublish: (id, data = {}) => req(`/workflows/${encodeURIComponent(id)}/publish`, { method: "POST", body: JSON.stringify(data) }),
  wfStatus: (id, data) => req(`/workflows/${encodeURIComponent(id)}/status`, { method: "POST", body: JSON.stringify(data) }),
  wfReown: (id, data) => req(`/workflows/${encodeURIComponent(id)}/reown`, { method: "POST", body: JSON.stringify(data) }),
  wfDuplicate: (id, data = {}) => req(`/workflows/${encodeURIComponent(id)}/duplicate`, { method: "POST", body: JSON.stringify(data) }),
  // Delete for good (Oct 28 2026) - past runs stay in Runs; waiting ones are cancelled.
  wfDelete: (id) => req(`/workflows/${encodeURIComponent(id)}`, { method: "DELETE" }),
  wfVersions: (id) => req(`/workflows/${encodeURIComponent(id)}/versions`),
  wfVersion: (id, v) => req(`/workflows/${encodeURIComponent(id)}/versions/${encodeURIComponent(v)}`),
  wfRestore: (id, v) => req(`/workflows/${encodeURIComponent(id)}/versions/${encodeURIComponent(v)}/restore`, { method: "POST" }),
  wfDiff: (id, a, b) => req(`/workflows/${encodeURIComponent(id)}/diff${_wfQs({ a, b })}`),
  wfRecentEvents: (id) => req(`/workflows/${encodeURIComponent(id)}/recent-events`),
  wfTest: (id, data = {}) => req(`/workflows/${encodeURIComponent(id)}/test`, { method: "POST", body: JSON.stringify(data), timeoutMs: 60000 }),
  wfPreviewSchedule: (id) => req(`/workflows/${encodeURIComponent(id)}/preview-schedule`, { method: "POST" }),
  wfRun: (id, data) => req(`/workflows/${encodeURIComponent(id)}/run`, { method: "POST", body: JSON.stringify(data) }),
  wfRuns: (params = {}) => req(`/workflows/runs${_wfQs(params)}`),
  wfRunGet: (id) => req(`/workflows/runs/${encodeURIComponent(id)}`),
  wfRunReplay: (id) => req(`/workflows/runs/${encodeURIComponent(id)}/replay`, { method: "POST" }),
  wfRunCancel: (id) => req(`/workflows/runs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  wfOverview: () => req("/workflows/overview"),
  wfTemplates: () => req("/workflows/templates"),
  wfUseTemplate: (key, data = {}) => req(`/workflows/templates/${encodeURIComponent(key)}/use`, { method: "POST", body: JSON.stringify(data) }),
  wfSaveAsTemplate: (id, data = {}) => req(`/workflows/${encodeURIComponent(id)}/save-as-template`, { method: "POST", body: JSON.stringify(data) }),
  wfAutomations: () => req("/workflows/automations"),
  wfTaskRuleEnabled: (id, enabled) => req(`/workflows/automations/task-rules/${encodeURIComponent(id)}/enabled`, { method: "POST", body: JSON.stringify({ enabled: !!enabled }) }),
  wfSettings: (company = "") => req(`/workflows/settings${_wfQs({ company })}`),
  wfSettingsSave: (data, company = "") => req(`/workflows/settings${_wfQs({ company })}`, { method: "PUT", body: JSON.stringify(data) }),
  wfPauseAll: (data) => req("/workflows/settings/pause-all", { method: "POST", body: JSON.stringify(data) }),
  wfDescribe: (data) => req("/workflows/describe", { method: "POST", body: JSON.stringify(data), timeoutMs: 60000 }),
  wfApprovalDecide: (id, data) => req(`/workflows/approvals/${encodeURIComponent(id)}/decide`, { method: "POST", body: JSON.stringify(data) }),
  // Built-in automation off switch (Oct 28 2026): Global Admins only, one org-wide list.
  wfJobOff: (key, off) => req(`/workflows/automations/jobs/${encodeURIComponent(key)}/off`, { method: "POST", body: JSON.stringify({ off: !!off }) }),
  // Salary advance from the person's Time Sheet (Neil, Oct 29 2026): their
  // direct manager or HR asks - the server grants or requests by who asks.
  askSalaryAdvanceFor: (email, body) => req(`/salary-advances/for/${encodeURIComponent(email)}`, { method: "POST", body: JSON.stringify(body) }),
  // Help Center (Oct 2026) - backend/routers/help_center.py. Ask Nexus answers
  // from the guide sections sent here and the Knowledge Base, docs only.
  helpAsk: (question, guide) => req("/help-center/ask", { method: "POST", body: JSON.stringify({ question, guide }), timeoutMs: AI_TIMEOUT_MS }),
  helpSearchLog: (q, results, source) => req("/help-center/search-log", { method: "POST", body: JSON.stringify({ q, results, source }) }),
  helpFeedback: (data) => req("/help-center/feedback", { method: "POST", body: JSON.stringify(data) }),
  helpSignals: () => req("/help-center/signals"),
  // Training Reminders switches - see backend/kb_reminder_config.py
  getKbReminderSettings:    ()     => req("/kb-reminder-settings"),
  updateKbReminderSettings: (data) => req("/kb-reminder-settings", { method: "PUT", body: JSON.stringify(data) }),
  // The person's own training-email switch (Profile > Email Settings, WP 2.4)
  getKbMyEmailPref:    ()     => req("/kb-reminder-settings/mine"),
  updateKbMyEmailPref: (data) => req("/kb-reminder-settings/mine", { method: "PUT", body: JSON.stringify(data) }),
  // Performance: peer feedback, kudos, improvement plans, calibration (Neil,
  // Oct 29 2026) - routers/perf_feedback.py and routers/perf_reviews.py.
  perfFeedbackList: (person = "") => req(`/performance/feedback${person ? `?person=${encodeURIComponent(person)}` : ""}`),
  perfFeedback: (id) => req(`/performance/feedback/${encodeURIComponent(id)}`),
  perfFeedbackAsk: (data) => req("/performance/feedback", { method: "POST", body: JSON.stringify(data) }),
  perfFeedbackAnswer: (id, data) => req(`/performance/feedback/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }),
  perfFeedbackDecline: (id, note = "") => req(`/performance/feedback/${encodeURIComponent(id)}/decline`, { method: "POST", body: JSON.stringify({ note }) }),
  perfFeedbackCancel: (id) => req(`/performance/feedback/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  perfKudos: ({ scope = "company", person = "", company = "", limit = 60 } = {}) =>
    req(`/performance/kudos?${new URLSearchParams({ scope, person, company, limit: String(limit) }).toString()}`),
  perfKudosGive: (data) => req("/performance/kudos", { method: "POST", body: JSON.stringify(data) }),
  perfKudosHide: (id) => req(`/performance/kudos/${encodeURIComponent(id)}/hide`, { method: "POST" }),
  // Kudos thanks, the recipient's moment and the Teams chat (Neil, 11/08/2026).
  perfKudosThank: (id, note = "") => req(`/performance/kudos/${encodeURIComponent(id)}/thanks`, { method: "POST", body: JSON.stringify({ note }) }),
  perfKudosUnthank: (id) => req(`/performance/kudos/${encodeURIComponent(id)}/thanks`, { method: "DELETE" }),
  perfKudosUnseen: () => req("/performance/kudos/unseen"),
  perfKudosSeen: (id) => req(`/performance/kudos/${encodeURIComponent(id)}/seen`, { method: "POST" }),
  perfKudosSummary: () => req("/performance/kudos/summary"),
  perfKudosOptions: (to) => req(`/performance/kudos/options?to=${encodeURIComponent(to || "")}`),
  perfPlans: ({ person = "", company = "" } = {}) => req(`/performance/plans?${new URLSearchParams({ person, company }).toString()}`),
  perfPlan: (id) => req(`/performance/plans/${encodeURIComponent(id)}`),
  perfPlanCreate: (data) => req("/performance/plans", { method: "POST", body: JSON.stringify(data) }),
  perfPlanUpdate: (id, data) => req(`/performance/plans/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  perfPlanAct: (id, action, data = {}) => req(`/performance/plans/${encodeURIComponent(id)}/${action}`, { method: "POST", body: JSON.stringify(data) }),
  perfCalibration: (cycleId) => req(`/performance/cycles/${encodeURIComponent(cycleId)}/calibration`),
  perfCalibrate: (reviewId, rating, note) => req(`/performance/reviews/${encodeURIComponent(reviewId)}/calibrate`, { method: "POST", body: JSON.stringify({ rating, note }) }),
  // Notes - Dashboard > Notes, Quick Note, the Notes widget (Neil, Oct 29
  // 2026; routers/notes.py). A PATCH carries the rev it was read with; a 409
  // brings the server copy back in err.detail.note.
  notesList: (params = {}) => req(`/notes?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString()}`),
  noteGet: (id) => req(`/notes/${encodeURIComponent(id)}`),
  // Boards (Neil, 11/02/2026): a whiteboard is a note of kind 'board'. noteCreate
  // takes { kind: 'board', title, scene, source, templateKey }; noteUpdate takes
  // { rev, scene, thumbUrl, source } beside the note fields (scene is the
  // board JSON string, 2 MB at most; thumbUrl our storage; source {} clears).
  noteCreate: (data) => req("/notes", { method: "POST", body: JSON.stringify(data) }),
  noteUpdate: (id, data) => req(`/notes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  noteDaily: (day) => req(`/notes/daily?day=${encodeURIComponent(day)}`),
  noteDailyAppend: (day, text) => req("/notes/daily/append", { method: "POST", body: JSON.stringify({ day, text }) }),
  noteTrash: (id) => req(`/notes/${encodeURIComponent(id)}/trash`, { method: "POST" }),
  noteRestore: (id) => req(`/notes/${encodeURIComponent(id)}/restore`, { method: "POST" }),
  noteDeleteForever: (id) => req(`/notes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  noteShare: (id, email, can = "read") => req(`/notes/${encodeURIComponent(id)}/share`, { method: "PUT", body: JSON.stringify({ email, can }) }),
  noteUnshare: (id, email) => req(`/notes/${encodeURIComponent(id)}/share/${encodeURIComponent(email)}`, { method: "DELETE" }),
  noteVersions: (id) => req(`/notes/${encodeURIComponent(id)}/versions`),
  noteRestoreVersion: (id, versionId) => req(`/notes/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`, { method: "POST" }),
  // Record Links (11/06/2026): the notes the caller may read that link to a
  // record - ref is "<kind>:<id>" (note | task | job | kb), as a [[ link stores it.
  noteMentions: (ref) => req(`/notes/mentions?ref=${encodeURIComponent(ref)}`),
  // Working together (Oct 30 2026): the open note's heartbeat (who else is
  // here, and its rev), and for a shared note's editors the live co-typing
  // key, channel and shared state, seeded once (409 = someone else did).
  notePresence: (id, state) => req(`/notes/${encodeURIComponent(id)}/presence`, { method: "POST", body: JSON.stringify({ state }) }),
  noteCollab: (id) => req(`/notes/${encodeURIComponent(id)}/collab`),
  noteCollabSeed: (id, data) => req(`/notes/${encodeURIComponent(id)}/collab/seed`, { method: "POST", body: JSON.stringify(data) }),
  noteCollabReset: (id) => req(`/notes/${encodeURIComponent(id)}/collab/reset`, { method: "POST" }),
  // Notes boards (11/02/2026): a protected file (an image on a board) as a
  // Blob through the signed-in viewer, whatever form of its URL the scene
  // kept - canonical or the viewer's. The engine wants a data URL in memory;
  // the scene never stores one.
  viewerBlob: (u) => reqBlob(`/files/view?u=${encodeURIComponent(fromViewUrl(u))}`),
  // Mark Up (11/02/2026): a finished board goes back to the task or ticket it
  // was made from as an ordinary image attachment - the EXISTING attachment
  // endpoints, no new path. `source` is the board's { kind, id }; anything
  // but a task or a ticket is refused here so a caller can hide the action.
  attachMarkup: (source, { url, name, size = "", blob = null }) => {
    const data = { name, size, kind: "image", url };
    if (source?.kind === "task") return api.addTaskAttachment(source.id, data);
    if (source?.kind === "ticket") return api.addTicketAttachment(source.id, data);
    // A job photo (Construction, 11/03/2026): the board's PNG goes into the
    // job's own construction-media folder and comes back as a photo beside
    // the original. `blob` is the PNG; the job is in the source's link.
    if (source?.kind === "construction_media") return _attachConstructionMarkup(source, { name, blob });
    return Promise.reject(new Error("Only a task, a ticket or a job photo can take a markup back."));
  },
  // One kept copy of a note in full (11/02/2026): noteVersions' rows are
  // light (a board's carry shapes / words, never its scene); this one
  // carries the board's scene for a preview or a restore.
  noteVersionGet: (noteId, versionId) => req(`/notes/${encodeURIComponent(noteId)}/versions/${encodeURIComponent(versionId)}`),
  // Board comment @mentions bell the board's own people (Neil, 11/10/2026):
  // body { pin, text, emails } -> { sent, skipped }.
  boardMentions: (noteId, body) => req(`/notes/${encodeURIComponent(noteId)}/board-mentions`, { method: "POST", body: JSON.stringify(body) }),
  // The weather follows the jobsite (10/30/2026): "+ New Jobsite" in the
  // shift popup - a name and an address make a Construction project.
  createJobsite: (data) => req("/timeclock/jobsites", { method: "POST", body: JSON.stringify(data) }),
  // Diagram From a Sentence (Neil, 11/08/2026): OFF - the setting reads
  // { diagramAiEnabled, aiAvailable } and the route answers 403 ai_off unless
  // AI is on for Nexus AND a Super Administrator turned this on.
  getDiagramAiSettings: () => req("/notes/diagram/settings"),
  setDiagramAiSettings: (diagramAiEnabled) => req("/notes/diagram/settings", { method: "PUT", body: JSON.stringify({ diagramAiEnabled }) }),
  diagramFromSentence: (sentence) => req("/notes/diagram/from-sentence", { method: "POST", body: JSON.stringify({ sentence }), timeoutMs: 90_000 }),
  // MRI / MRE > Untracked Recurring (12/01/2026): what posts most months and has no line.
  getMreCoverage:      () => req('/accounting/mre/coverage', { timeoutMs: 60_000 }),
  getLeasingCoverage:  () => req('/accounting/leasing/coverage', { timeoutMs: 60_000 }),
  // Reclassify Transactions (Neil, 12/18/2026; routers/accounting_reclassify.py):
  // any account's lines, many at once, through AMA's own preview and push
  // (previewAskPush / startAskPush).
  getReclassifyAccounts: (p = {}) => req(`/accounting/reclassify/accounts?${new URLSearchParams(Object.entries(p).filter(([, v]) => v))}`, { timeoutMs: 60_000 }),
  getReclassifyLines:  (p = {}) => req(`/accounting/reclassify/lines?${new URLSearchParams(Object.entries(p).filter(([, v]) => v !== '' && v !== null && v !== undefined))}`, { timeoutMs: 60_000 }),
  stageReclassify:     (body) => req('/accounting/reclassify/stage', { method: 'POST', body: JSON.stringify(body), timeoutMs: 120_000 }),
  getReclassifyHistory: () => req('/accounting/reclassify/batches'),
  getReclassifyLinesNow: (id) => req(`/accounting/reclassify/batches/${encodeURIComponent(id)}/lines-now`, { timeoutMs: 120_000 }),
  undoReclassify:      (id) => req(`/accounting/reclassify/batches/${encodeURIComponent(id)}/undo`, { method: 'POST', timeoutMs: 120_000 }),
};

// Workflows' query strings (Oct 28 2026): "" for nothing, "?a=1&b=2" with
// empty / null / undefined values left out.
function _wfQs(params) {
  const qs = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== "") qs.set(k, String(v)); });
  const s = qs.toString();
  return s ? `?${s}` : "";
}

// Build Mode's network buffer (Oct 24 2026): every request through req()
// reports { method, path, status, ms, at } to the listeners - status 0 when
// fetch itself failed. Nothing else changes: a listener that throws is
// swallowed, and with no listener this is one Set lookup per request.
const _apiRequestListeners = new Set();
// Bodies travel only while a listener asked for them (setApiBodyCapture):
// the response is cloned for the listener to read, the request body is the
// string that was sent. Off (the default) nothing is cloned or kept.
let _apiBodyCapture = false;
let _apiBodyFilter = null;      // (path) => bool, set by the listener (Build Mode skips its blocked routes)
const BODY_MAX_BYTES = 64 * 1024;
// Clone only what the buffer will keep: JSON, at most 64 KB when the server
// says how long it is, and only when the listener's filter agrees.
function _apiBodyWanted(path, res) {
  if (!_apiBodyCapture) return false;
  try {
    if (_apiBodyFilter && !_apiBodyFilter(path)) return false;
    if (!/json/i.test(res.headers.get('content-type') || '')) return false;
    const len = res.headers.get('content-length');
    return !len || Number(len) <= BODY_MAX_BYTES;
  } catch { return false; }
}
function _emitApiRequest(path, options, status, startedAt, responseClone = null) {
  if (!_apiRequestListeners.size) return;
  const entry = { method: (options?.method || 'GET').toUpperCase(), path, status, ms: Date.now() - startedAt, at: new Date().toISOString() };
  if (_apiBodyCapture) {
    entry.requestBody = typeof options?.body === 'string' ? options.body : (options?.body instanceof FormData ? '[multipart form]' : '');
    entry.response = responseClone;
  }
  _apiRequestListeners.forEach((fn) => { try { fn(entry); } catch { /* a listener must never break a request */ } });
}
export function onApiRequest(listener) {
  _apiRequestListeners.add(listener);
  return () => _apiRequestListeners.delete(listener);
}
export function setApiBodyCapture(on, filter = null) { _apiBodyCapture = !!on; _apiBodyFilter = on && typeof filter === 'function' ? filter : null; }

// Public signing page (/sign/{token}) talks to /esign/public/* with plain fetch -
// no MSAL involved, the token in the URL is the credential.
export const API_BASE = BASE;

// A candidate's details page (/intake/{token}, Oct 14) - no Nexus login; the
// link's token is the credential, so these are plain fetches.
async function _publicIntake(token, init, path = '') {
  const res = await fetch(`${BASE}/hr/intake/public/${encodeURIComponent(token)}${path}`, init);
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.detail; } catch { /* not JSON */ }
    throw new Error(typeof detail === 'string' && detail ? detail : `Could not load this page (${res.status})`);
  }
  return res.json();
}
export const fetchPublicIntake = (token) => _publicIntake(token);
export const submitPublicIntake = (token, values) => _publicIntake(token, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values }),
});
// Upload Documents on that same link, and Edit My Details, which carries the
// person's own signing token instead (12/22/2026, routers/hire_documents.py).
export const publicIntake = {
  upload: (token, id, file) => { const fd = new FormData(); fd.append('file', file); return _publicIntake(token, { method: 'POST', body: fd }, `/files/${encodeURIComponent(id)}`); },
  removeFile: (token, id) => _publicIntake(token, { method: 'DELETE' }, `/files/${encodeURIComponent(id)}`),
  showAnother: (token, id) => _publicIntake(token, { method: 'POST' }, `/another/${encodeURIComponent(id)}`),
  finish: (token) => _publicIntake(token, { method: 'POST' }, '/finish'),
  editPage: (token) => _publicIntake(token, undefined, '/edit'),
  editSave: (token, values) => _publicIntake(token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values }) }, '/edit'),
};

// A login shared OUTSIDE Nexus (/vault-share/{token}, 11/13/2026): no login -
// the emailed link plus a one-time code (routers/vault_share.py).
async function _vaultShare(token, path = '', body) {
  const res = await fetch(`${BASE}/vault-share/${encodeURIComponent(token)}${path}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.detail; } catch { /* not JSON */ }
    throw new Error(typeof detail === 'string' && detail ? detail : res.status === 429 ? 'Too many tries - wait a minute and try again.' : `Could not load this page (${res.status})`);
  }
  return res.json();
}
export const fetchVaultShare = (token) => _vaultShare(token);
export const sendVaultShareCode = (token, channel) => _vaultShare(token, '/code', { channel });
export const verifyVaultShare = (token, challengeId, code) => _vaultShare(token, '/verify', { challengeId, code });

// Public unit finder (/map/{propertyId}) - a customer looking for their unit
// has no Nexus login, so this is a plain fetch of the customer-safe model.
export async function fetchPublicSiteModel(id) {
  const res = await fetch(`${BASE}/site-models/public/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(res.status === 404 ? 'No map for this property' : `Could not load the map (${res.status})`);
  return res.json();
}

// Customer unit map (/find/<token>, /find/u?f=..&k=..&unit=..) - one customer's
// unit and the route to it, no login (routers/unit_map.py).
export async function fetchPublicUnitMap(token) {
  const res = await fetch(`${BASE}/unit-map/t/${encodeURIComponent(token)}`);
  if (!res.ok) { let d = ''; try { d = (await res.json()).detail; } catch { /* not JSON */ } throw new Error(typeof d === 'string' && d ? d : res.status === 429 ? 'Too many requests - try again in a minute.' : `Could not load the map (${res.status})`); }
  return res.json();
}
export async function fetchPublicUnitMapTemplate(params) {
  const q = new URLSearchParams({ f: params.f || '', k: params.k || '', unit: params.unit || '' });
  const res = await fetch(`${BASE}/unit-map/u?${q}`);
  if (!res.ok) { let d = ''; try { d = (await res.json()).detail; } catch { /* not JSON */ } throw new Error(typeof d === 'string' && d ? d : `Could not load the map (${res.status})`); }
  return res.json();
}

// Operations reports: the query string for /ops-reports/run and /export.
// { facilityId } (one, or '' for all) is the old form; { facilityIds } is a
// list ([] = all) and also sends facility_id when it holds one, so a server
// without facility_ids still gets it right. Options go as their own params.
// Operations > ECRI: Cubby's import file with the two counts the server puts in
// its headers (see opsRevenueImportFile). A POST, so never re-sent, as in reqBlob.
async function _opsRevenueImportFile(id, changeIds, tokenRefreshed = false) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 120_000);
  let res;
  try {
    res = await fetch(`${BASE}/facility-ops/revenue/batches/${encodeURIComponent(id)}/import-file`, {
      method: 'POST', signal: controller.signal,
      body: JSON.stringify(changeIds?.length ? { change_ids: changeIds } : {}),
      ...(BFF_MODE ? { credentials: 'include' } : {}),
      headers: { 'Content-Type': 'application/json', ...(await getAuthHeader(tokenRefreshed)), ..._actAsHeader(),
        ...(BFF_MODE ? { 'X-CSRF-Token': csrfToken() } : {}) },
    });
  } catch (err) {
    throw _networkError(err);
  } finally {
    clearTimeout(tid);
  }
  if (await sessionDead401(res)) {
    if (!tokenRefreshed) return _opsRevenueImportFile(id, changeIds, true);
    if (BFF_MODE) bffLogin(); else _maybeReauth();
  }
  if (!res.ok) {
    let detail;
    try { detail = (await res.json())?.detail; } catch { /* not JSON */ }
    const err = new Error(_detailToMessage(detail, res.status));
    err.status = res.status;
    err.detail = detail;
    throw err;
  }
  const disposition = res.headers.get('content-disposition') || '';
  const ext = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename="?([^";]+)"?/);
  let filename = 'Cubby Tenant Rates.xlsx';
  if (ext) { try { filename = decodeURIComponent(ext[1]); } catch { filename = ext[1]; } }
  else if (plain) filename = plain[1];
  const count = (name) => { const v = res.headers.get(name); return v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v); };
  return { blob: await res.blob(), filename, inFile: count('X-Nexus-In-File'), held: count('X-Nexus-Held'), keptInFile: count('X-Nexus-Kept-In-File') };
}

function _opsReportQuery({ facilityId = '', facilityIds, start = '', end = '', options } = {}, extra = {}) {
  const ids = Array.isArray(facilityIds) ? facilityIds.filter(Boolean) : null;
  const q = new URLSearchParams({ ...extra, facility_id: ids ? (ids.length === 1 ? ids[0] : '') : facilityId, start, end });
  if (ids?.length) q.set('facility_ids', ids.join(','));
  const opts = Object.fromEntries(Object.entries(options || {}).filter(([, v]) => v !== undefined && v !== null));
  Object.entries(opts).forEach(([k, v]) => q.set(k, typeof v === 'boolean' ? String(v) : v));
  // The export endpoint reads them as one JSON object.
  if (Object.keys(opts).length) q.set('options', JSON.stringify(opts));
  return q;
}

// Save a {blob, filename} from reqBlob as a download.
export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The public careers page (/careers/<company>[/<opening>], Oct 27 2026) - job
// seekers have no Nexus login, so these are plain fetches. credentials:
// 'omit' - a visitor who happens to be signed in to Nexus never sends their
// session with an application (and the CSRF guard never sees one).
async function _publicCareers(path, init = {}) {
  const res = await fetch(`${BASE}/careers/${path}`, { credentials: 'omit', ...init });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.detail; } catch { /* not JSON */ }
    const err = new Error(typeof detail === 'string' && detail ? detail
      : res.status === 429 ? 'Too many tries - please wait a minute and try again.' : `Could not load this page (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
export const fetchCareersCompany = (slug) => _publicCareers(`public/${encodeURIComponent(slug)}`);
export const fetchCareersOpening = (slug, id) => _publicCareers(`public/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`);
// `form` is a FormData: first_name, last_name, email, phone, location,
// linkedin_url, consent, nx_f2 (the honeypot - always empty) and resume.
export const submitCareersApplication = (openingId, form) => _publicCareers(`apply/${encodeURIComponent(openingId)}`, { method: 'POST', body: form });

// A construction outside link (/outside/<token>, Round Three item 4, 11/11/2026): the
// architect answering one RFI or a sub marking their punch items done. No login - the URL
// token is the credential - so plain fetches with credentials 'omit', like the careers page.
async function _publicOutside(path, init = {}) {
  const res = await fetch(`${BASE}/construction-outside/${path}`, { credentials: 'omit', ...init });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.detail; } catch { /* not JSON */ }
    const err = new Error(typeof detail === 'string' && detail ? detail
      : res.status === 429 ? 'Too many tries - please wait a minute and try again.' : `Could not load this page (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
export const fetchOutsideLink = (token) => _publicOutside(encodeURIComponent(token));
// `form` is a FormData: answer and up to three files.
export const submitOutsideAnswer = (token, form) => _publicOutside(`${encodeURIComponent(token)}/answer`, { method: 'POST', body: form });
// `form` is a FormData: photo and an optional note.
export const submitOutsideDone = (token, taskId, form) => _publicOutside(`${encodeURIComponent(token)}/done/${encodeURIComponent(taskId)}`, { method: 'POST', body: form });

// Web Push devices (Frontline Reach, Neil 11/02/2026; backend routers/push.py).
// `pushConfig` says whether the server has keys and which public key the
// browser subscribes with; the rest register and remove THIS device.
api.pushConfig = () => req('/push/config');
api.pushSubscribe = (sub) => req('/push/subscribe', { method: 'POST', body: JSON.stringify(sub) });
api.pushUnsubscribe = (endpoint) => req('/push/subscribe', { method: 'DELETE', body: JSON.stringify({ endpoint }) });
api.pushSubscriptions = () => req('/push/subscriptions');

// Forms (Neil, 11/02/2026; backend routers/forms.py). A form is a template with
// docType 'form' - its build, publish, duplicate and archive are the template
// calls above. These are the entries: what this person may fill, the fill
// payload, a submission (idempotent on entryKey), the viewer's list, review,
// links to a ticket / task / asset, the PDF, and one CSV per form.
api.getFormsMine = () => req('/forms/mine');
api.getFormFill = (tid) => req(`/forms/${encodeURIComponent(tid)}`);
api.submitFormEntry = (tid, data) => req(`/forms/${encodeURIComponent(tid)}/entries`, { method: 'POST', body: JSON.stringify(data) });
// params: template, site, status, from, to, person, page - empty ones left out.
// Answers {items: [entry], total, page, pageSize}.
api.getFormEntries = (params = {}) => {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null));
  return req(`/forms/entries${q.toString() ? `?${q}` : ''}`);
};
api.getFormEntry = (id) => req(`/forms/entries/${encodeURIComponent(id)}`);
api.reviewFormEntry = (id, data) => req(`/forms/entries/${encodeURIComponent(id)}/review`, { method: 'POST', body: JSON.stringify(data) });
api.linkFormEntry = (id, data) => req(`/forms/entries/${encodeURIComponent(id)}/link`, { method: 'POST', body: JSON.stringify(data) });
api.formEntryPdf = (id) => reqBlob(`/forms/entries/${encodeURIComponent(id)}/pdf`);
// params: from, to, status, site - the list's filters, empty ones left out.
api.formTemplateCsv = (tid, params = {}) => {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null));
  return reqBlob(`/forms/templates/${encodeURIComponent(tid)}/export.csv${q.toString() ? `?${q}` : ''}`);
};
// Forms & Checklists (Neil, 11/02/2026; backend routers/forms.py). The forms
// this person may fill (the server's audience rule), one form's released
// fields for the fill screen, and the send - idempotent on `entryKey`, so a
// retry files the same entry once. Photos and signatures go to task-files
// under forms/<entryKey>/ first (tasks/lib storeTaskFile); the body carries
// their URLs. body: {entryKey, answers, workSiteId?, shiftId?, source, gps?}.
// The same three calls under the names the fill screen uses (one definition above).
api.formsMine = (...a) => api.getFormsMine(...a);
api.formGet = (...a) => api.getFormFill(...a);
api.formSubmit = (...a) => api.submitFormEntry(...a);
// Federal forms (Neil, 11/02/2026; backend federal_forms/ + routers/hr.py):
// HR++ sends one form - w4 / i9 / direct_deposit - to one employee, and
// Settings reads the edition watch. A hiring packet's forms travel as
// `federal_forms` on saveDocumentsPacket's body like its other fields.
api.sendFederalForm = (eid, kind) => req(`/hr/employees/${encodeURIComponent(eid)}/federal-forms/send`, { method: 'POST', body: JSON.stringify({ kind }) });
api.federalFormsStatus = () => req('/hr/federal-forms/status');
// My Profile > Security (Neil, 11/02/2026; backend routers/me_sessions.py):
// where you are signed in (a session is named by a hash - the cookie value
// itself never comes back), sign one or every other device out, and the last
// 20 sign-ins with the device and the approximate place.
api.mySessions = () => req('/me/sessions');
api.mySignIns = () => req('/me/sign-ins');
api.signOutSession = (id) => req(`/me/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
api.signOutOtherSessions = () => req('/me/sessions/others', { method: 'POST' });

// PDF Tools: one Audit Log row per action (routers/pdf_tools.py). Name, page count
// and places only, never the file. The caller ignores the answer.
api.pdfToolsEvent = (body) => req('/pdf-tools/events', { method: 'POST', body: JSON.stringify(body) });
// A jobsite placed from its Google Maps link (11/02/2026), like a work site:
// the exact point its weather is read at, and the address the link names.
api.resolveProjectLink = (link) => req('/construction/resolve-link', { method: 'POST', body: JSON.stringify({ link }) });
api.resolveJobsiteLink = (link) => req('/timeclock/jobsites/resolve-link', { method: 'POST', body: JSON.stringify({ link }) });
// Settings walls (11/02/2026): the companies a Full Employee Tracking grant
// holder may open the Workforce Analytics Policy for (Settings' company list
// when People's /hr/entities is not theirs to read), and a shift settings
// reset of one Settings group's own keys (the rest of the override stays).
api.timeMonitoringCompanies = () => req('/timeclock/monitoring/companies');
api.shiftRequestSettingsResetKeys = (company, keys) => req(`/timeclock/shift-requests/settings?company=${encodeURIComponent(company)}&keys=${encodeURIComponent((keys || []).join(','))}`, { method: 'DELETE' });
// The companies again, past the 2-minute cache: Settings asks once when an
// address names a company it does not know (someone may have just added it).
api.getEntitiesFresh = () => req('/hr/entities');
// Items QR tags + phone scan (Items phase 4, Neil 11/02/2026; routers/items.py):
// the item a scanned tag or a typed serial names (walled - 404 outside the
// caller's companies), and what a printed tag needs for each id.
api.getItemByCode = (code) => req(`/items/by-code?code=${encodeURIComponent(code || '')}`);
api.getItemTags = (ids) => req('/items/tags', { method: 'POST', body: JSON.stringify({ ids: ids || [] }) });
// On the Schedule (Neil, 11/03/2026, backend shift_roster.py): a person switched
// off never appears in scheduling; off turns their shifts from today on into open
// slots and answers their ids, which the Undo hands back to put them on the person.
api.setOnSchedule = (email, on) => req('/timeclock/schedule/on-schedule', { method: 'PUT', body: JSON.stringify({ email, on: !!on }) });
api.undoOffSchedule = (email, shiftIds) => req('/timeclock/schedule/on-schedule/undo', { method: 'POST', body: JSON.stringify({ email, shiftIds: shiftIds || [] }) });
// Documents > Filing & Sorting (Nov 2026, routers/filing.py): rules-based
// Egnyte filing from the #Unsorted staging folders. Scan proposes a canonical
// name + destination per the naming SOPs; a person applies; switching a doc
// class to auto-file (config) is manager+. No AI anywhere in this path.
api.filingStatus = () => req('/filing/status');
api.filingScan = (body) => req('/filing/scan', { method: 'POST', body: JSON.stringify(body || {}) });
api.filingApply = (moves) => req('/filing/apply', { method: 'POST', body: JSON.stringify({ moves }) });
api.filingConfig = (body) => req('/filing/config', { method: 'PUT', body: JSON.stringify(body) });
api.filingActivity = () => req('/filing/activity');
// Construction foundations (Neil, 11/03/2026; routers/construction.py): one
// job (its health row, the project URL /construction/project:<id>), the Edit
// Job sheet's save, the server's AI status (every AI chip hides while it is
// off), the one way back from Approved (a reason on the record), a manager
// removing a draft's photo (a reason), and the review queue for one jobsite.
api.getConstructionProject = (projectId) => req(`/construction/projects/${encodeURIComponent(projectId)}`);
api.updateConstructionProject = (projectId, data) => req(`/construction/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify(data) });
api.getConstructionMeta = () => cachedGet('/construction/meta', 300_000);
api.reopenConstructionLog = (logId, reason) => req(`/construction/logs/${logId}/reopen`, { method: 'POST', body: JSON.stringify({ reason }) });
api.removeConstructionMedia = (mediaId, reason = '') => req(`/construction/media/${mediaId}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`, { method: 'DELETE' });
api.getConstructionReviewQueueFor = (projectId) => req(`/construction/review-queue?project_id=${encodeURIComponent(projectId || '')}`);
// The Job, connected (Neil, 11/03/2026; routers/construction_jobs.py): the
// job's task project (schedule, punch), Start Job from a ticket, crew and
// hours, forms, equipment, a property's jobs, the Jobs search group. Writes
// a phone may resend carry an id it made (the offline outbox).
api.getJobSchedule = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/schedule`);
api.makeJobTaskProject = (jobId, templateId = '') => req(`/construction/projects/${encodeURIComponent(jobId)}/task-project`, { method: 'POST', body: JSON.stringify({ templateId }) });
api.addJobToPortfolio = (jobId, portfolioId) => req(`/construction/projects/${encodeURIComponent(jobId)}/portfolio`, { method: 'POST', body: JSON.stringify({ portfolio_id: portfolioId || '' }) });
api.addPunchItem = (jobId, data) => req(`/construction/projects/${encodeURIComponent(jobId)}/punch`, { method: 'POST', body: JSON.stringify(data) });
api.setPunchDone = (taskId, done) => req(`/construction/punch/${encodeURIComponent(taskId)}/done`, { method: 'POST', body: JSON.stringify({ done: !!done }) });
api.setPunchVerified = (taskId, verified) => req(`/construction/punch/${encodeURIComponent(taskId)}/verify`, { method: 'POST', body: JSON.stringify({ verified: !!verified }) });
api.getJobConnected = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/connected`);
api.newJobMeeting = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/meetings`, { method: 'POST' });
api.getJobLabor = (jobId, from = '', to = '') => req(`/construction/projects/${encodeURIComponent(jobId)}/labor?date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}`);
api.getJobForms = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/forms`);
api.getJobPhotos = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/photos`);
api.getJobEquipment = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/equipment`);
api.linkJobEquipment = (jobId, data) => req(`/construction/projects/${encodeURIComponent(jobId)}/equipment`, { method: 'POST', body: JSON.stringify(data) });
api.endJobEquipment = (linkId) => req(`/construction/equipment-links/${encodeURIComponent(linkId)}/end`, { method: 'POST' });
api.startJobFromTicket = (ticketId, data = {}) => req(`/construction/tickets/${encodeURIComponent(ticketId)}/start-job`, { method: 'POST', body: JSON.stringify(data) });
api.getTicketJobs = (ticketId) => req(`/construction/tickets/${encodeURIComponent(ticketId)}/jobs`);
api.getTaskProjectJob = (taskProjectId) => cachedGet(`/construction/task-projects/${encodeURIComponent(taskProjectId)}/job`, 300_000);
api.getPropertyJobs = (propertyId) => req(`/construction/properties/${encodeURIComponent(propertyId)}/jobs`);
api.getMyJobs = () => cachedGet('/construction/my-jobs', 60_000);
api.searchJobs = (q, limit = 6) => req(`/construction/search?q=${encodeURIComponent(q)}&limit=${limit}`);
// A job's Money (Neil, 11/03/2026, plan phase 4; routers/construction_money.py):
// budget, requested-not-billed, actual from the books by the job's Intacct
// Project-Job, changes and the worked-out forecast ({allowed: false} for
// anyone who may not see it); Over Budget for the dashboard cards; the Edit
// Job picker and save for the job's Project-Job code and entity; the jobs a
// purchase request or a reimbursement may be tagged with.
api.getJobMoney = (jobId) => cachedGet(`/construction/projects/${encodeURIComponent(jobId)}/money`, 60_000);
api.getJobMoneyFlags = () => cachedGet('/construction/money/flags', 60_000);
api.getBookProjects = (entity = '') => req(`/construction/books/projects${entity ? `?entity=${encodeURIComponent(entity)}` : ''}`);
api.mapJobBooks = (jobId, body) => req(`/construction/projects/${encodeURIComponent(jobId)}/books`, { method: 'PUT', body: JSON.stringify(body) });
api.getSpendJobs = () => cachedGet('/construction/spend-jobs', 120_000);
// Field and Closeout (Neil, 11/03/2026, plan phase 3; routers/construction_field.py,
// routers/construction_handover.py): the self-drafting daily log, the photo
// timeline (pairs, Mark Up, the photo report), punch spots and Done photos,
// field tickets, change orders, closeout. Writes the phone's outbox may resend
// take opts.headers (the Idempotency-Key - docs/Offline.md).
const _jp = (id) => `/construction/projects/${encodeURIComponent(id)}`;
const _post = (path, data, opts = {}) => req(path, { method: 'POST', body: JSON.stringify(data || {}), headers: opts.headers });
api.getLogPrefill = (jobId, day = '') => req(`${_jp(jobId)}/logs/prefill?date=${encodeURIComponent(day)}`);
api.submitConstructionLogSigned = (logId, signedName, opts = {}) => _post(`/construction/logs/${encodeURIComponent(logId)}/submit`, { signed_name: signedName || '' }, opts);
api.getJobTimeline = (jobId, { tag = '', q = '', logId = '' } = {}) => req(`${_jp(jobId)}/timeline?tag=${encodeURIComponent(tag)}&q=${encodeURIComponent(q)}&log_id=${encodeURIComponent(logId)}`);
api.addJobMedia = (jobId, data, opts = {}) => _post(`${_jp(jobId)}/media`, data, opts);
api.updateMediaMeta = (mediaId, data, opts = {}) => req(`/construction/media/${encodeURIComponent(mediaId)}/meta`, { method: 'PATCH', body: JSON.stringify(data), headers: opts.headers });
api.makePhotoPair = (jobId, data, opts = {}) => _post(`${_jp(jobId)}/pairs`, data, opts);
api.removePhotoPair = (pairId) => req(`/construction/pairs/${encodeURIComponent(pairId)}`, { method: 'DELETE' });
api.attachConstructionMarkup = (mediaId, data, opts = {}) => _post(`/construction/media/${encodeURIComponent(mediaId)}/markup`, data, opts);
api.photoReportPdf = (jobId, data) => reqBlob(`${_jp(jobId)}/photo-report`, { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } });
api.addPunchItemQueued = (jobId, data, opts = {}) => _post(`${_jp(jobId)}/punch`, data, opts);
api.setPunchDoneWithPhoto = (taskId, done, photo, opts = {}) => _post(`/construction/punch/${encodeURIComponent(taskId)}/done`, { done: !!done, ...(photo ? { photo } : {}) }, opts);
api.setPunchVerifiedQueued = (taskId, verified, opts = {}) => _post(`/construction/punch/${encodeURIComponent(taskId)}/verify`, { verified: !!verified }, opts);
api.setPunchSpot = (taskId, locationText, opts = {}) => _post(`/construction/punch/${encodeURIComponent(taskId)}/spot`, { location_text: locationText || '' }, opts);
api.getJobChanges = (jobId) => req(`${_jp(jobId)}/changes`);
api.getFieldTicketLabor = (jobId, day = '') => req(`${_jp(jobId)}/field-tickets/labor?date=${encodeURIComponent(day)}`);
api.createFieldTicket = (jobId, data, opts = {}) => _post(`${_jp(jobId)}/field-tickets`, data, opts);
api.signFieldTicket = (ticketId, data, opts = {}) => _post(`/construction/field-tickets/${encodeURIComponent(ticketId)}/sign`, data, opts);
api.voidFieldTicket = (ticketId) => _post(`/construction/field-tickets/${encodeURIComponent(ticketId)}/void`, {});
api.createChangeOrder = (jobId, data, opts = {}) => _post(`${_jp(jobId)}/change-orders`, data, opts);
api.updateChangeOrder = (coId, data) => req(`/construction/change-orders/${encodeURIComponent(coId)}`, { method: 'PATCH', body: JSON.stringify(data) });
api.sendChangeOrder = (coId, data = {}) => _post(`/construction/change-orders/${encodeURIComponent(coId)}/send`, data);
api.approveChangeOrder = (coId) => _post(`/construction/change-orders/${encodeURIComponent(coId)}/approve`, {});
api.sendBackChangeOrder = (coId, note) => _post(`/construction/change-orders/${encodeURIComponent(coId)}/send-back`, { note });
// A declined change order back to Draft, to change and send again (12/27/2026).
api.redraftChangeOrder = (coId) => _post(`/construction/change-orders/${encodeURIComponent(coId)}/redraft`, {});
api.voidChangeOrder = (coId, note = '') => _post(`/construction/change-orders/${encodeURIComponent(coId)}/void`, { note });
api.getJobCloseout = (jobId) => req(`${_jp(jobId)}/closeout`);
api.addCloseoutRecord = (jobId, data, opts = {}) => _post(`${_jp(jobId)}/closeout/records`, data, opts);
api.removeCloseoutRecord = (recordId) => req(`/construction/closeout/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' });
api.updateCloseoutRecord = (recordId, data) => req(`/construction/closeout/records/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: JSON.stringify(data) });
api.closeOutJob = (jobId) => _post(`${_jp(jobId)}/closeout`, { write_back: true });
api.sendOwnerSignoff = (jobId, data) => _post(`${_jp(jobId)}/closeout/signoff`, data);
// Subs and their papers (Round Two item 7, 11/05/2026; routers/construction_subs.py):
// the vendor is Intacct's (Accounting > Vendors & Customers), the papers one
// row per vendor id, read from the job's Subs tab and the vendor record alike.
api.searchConstructionVendors = (q, jobId) => req(`/construction/vendors?q=${encodeURIComponent(q)}&job_id=${encodeURIComponent(jobId)}`);
api.getJobSubs = (jobId) => req(`${_jp(jobId)}/subs`);
api.addJobSub = (jobId, data) => _post(`${_jp(jobId)}/subs`, data);
api.endJobSub = (linkId) => _post(`/construction/sub-links/${encodeURIComponent(linkId)}/end`, {});
api.getVendorCompliance = (vendorId) => req(`/construction/vendors/${encodeURIComponent(vendorId)}/compliance`);
api.saveVendorCompliance = (vendorId, data) => req(`/construction/vendors/${encodeURIComponent(vendorId)}/compliance`, { method: 'PUT', body: JSON.stringify(data) });
// Drawings, the current set (Round Two item 9, 11/06/2026; routers/construction_drawings.py).
api.getJobDrawings = (jobId) => req(`${_jp(jobId)}/drawings`);
api.addJobDrawing = (jobId, data) => _post(`${_jp(jobId)}/drawings`, data);
api.removeJobDrawing = (drawingId) => req(`/construction/drawings/${encodeURIComponent(drawingId)}`, { method: 'DELETE' });
// Commitments and lien waivers (Round Two item 8, 11/06/2026; routers/construction_money.py):
// read with the job's Money (getJobMoney), kept by its managers with Accounting access.
api.addCommitment = (jobId, data) => _post(`${_jp(jobId)}/commitments`, data);
api.updateCommitment = (id, data) => req(`/construction/commitments/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
api.addCommitmentWaiver = (id, data) => _post(`/construction/commitments/${encodeURIComponent(id)}/waivers`, data);
api.removeCommitmentWaiver = (id, waiverId) => _post(`/construction/commitments/${encodeURIComponent(id)}/waivers/${encodeURIComponent(waiverId)}/remove`, {});
// A job's budget, line by line (Neil, 11/28/2026; routers/construction_budget.py): read with the
// job's Money (getJobMoney -> budgetLines), kept by its managers with Accounting access.
api.addBudgetLine = (jobId, data) => _post(`${_jp(jobId)}/budget-lines`, data);
api.addBudgetLines = (jobId, lines) => _post(`${_jp(jobId)}/budget-lines/bulk`, { lines });
api.updateBudgetLine = (id, data) => req(`/construction/budget-lines/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
// Draws on a job's budget lines (Neil, 11/28/2026; routers/construction_draws.py): proposed from the
// books, kept by the job's managers with Accounting access. Never cached - a draw is worked on.
api.getJobDraws = (jobId) => req(`${_jp(jobId)}/draws`);
api.startJobDraw = (jobId, data) => _post(`${_jp(jobId)}/draws`, data);
api.getDraw = (id) => req(`/construction/draws/${encodeURIComponent(id)}`, { timeoutMs: 60_000 });
api.updateDraw = (id, data) => req(`/construction/draws/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
api.proposeDraw = (id) => _post(`/construction/draws/${encodeURIComponent(id)}/propose`, {});
api.setDrawStatus = (id, data) => _post(`/construction/draws/${encodeURIComponent(id)}/status`, data);
// The client and cost codes, read from Intacct (Round Three item 2, 11/11/2026;
// routers/construction_subs.py and construction_money.py).
api.searchJobCustomers = (jobId, q) => req(`${_jp(jobId)}/customers?q=${encodeURIComponent(q)}`);
api.setJobClient = (jobId, data) => req(`${_jp(jobId)}/client`, { method: 'PUT', body: JSON.stringify(data) });
api.getJobCostCodes = (jobId) => req(`${_jp(jobId)}/cost-codes`);
// Labor by cost code (Round Three item 3, 11/11/2026): the job's labor codes and the Time Clock's offer.
api.setJobLaborCodes = (jobId, codes) => req(`${_jp(jobId)}/labor-codes`, { method: 'PUT', body: JSON.stringify({ codes }) });
api.getMyCostCodes = (date, minute = -1) => req(`/construction/my-cost-codes?date=${encodeURIComponent(date)}&minute=${encodeURIComponent(minute)}`);
// Outside parties (Round Three item 4, 11/11/2026; routers/construction_outside.py): a job
// manager sends one person a link for one RFI or one sub's punch list; the URL is in the
// send answer only. A punch item is given to a sub (an Intacct VENDORID on the job).
api.sendOutsideLink = (jobId, data) => req(`${_jp(jobId)}/outside-links`, { method: 'POST', body: JSON.stringify(data) });
api.getOutsideLinks = (jobId) => req(`${_jp(jobId)}/outside-links`);
api.revokeOutsideLink = (linkId) => _post(`/construction/outside-links/${encodeURIComponent(linkId)}/revoke`, {});
api.setPunchSub = (taskId, vendorId) => _post(`/construction/punch/${encodeURIComponent(taskId)}/sub`, { vendor_id: vendorId });
// The Job page, 12/29/2026: the job's Money read again past the 60-second cache (Retry, a change
// made on another tab), and the owner sign-off taken back by a job manager.
api.getJobMoneyFresh = (jobId) => req(`${_jp(jobId)}/money`);
api.voidOwnerSignoff = (jobId) => _post(`${_jp(jobId)}/closeout/signoff/void`, {});
// A field ticket not signed yet is corrected in place (12/29/2026: the route had no way in from a
// screen, so a typo meant void and write it again). Its writer or a job manager; 409 once signed.
api.updateFieldTicket = (ticketId, data, opts = {}) => req(`/construction/field-tickets/${encodeURIComponent(ticketId)}`, { method: 'PATCH', body: JSON.stringify(data), headers: opts.headers });

// Mark Up "Attach to" a job photo (lib/markup.js source kind construction_media).
async function _attachConstructionMarkup(source, { name, blob }) {
  const m = /project:([^:/?#]+)/.exec(String(source?.url || ''));
  if (!m || !blob) throw new Error('This board does not know which job it belongs to.');
  const { uploadConstructionMedia } = await import('./construction/lib/upload');
  const base = String(name || 'Mark Up').replace(/[\\/:*?"<>|]+/g, '-');
  const file = new File([blob], base.endsWith('.png') ? base : `${base}.png`, { type: 'image/png' });
  const { payload, error } = await uploadConstructionMedia(file, { projectId: decodeURIComponent(m[1]) });
  if (error) throw new Error(error);
  return api.attachConstructionMarkup(source.id, { url: payload.url, storage_path: payload.storage_path || '', mime_type: payload.mime_type || 'image/png', size_bytes: payload.size_bytes || 0, name: name || 'Mark Up' });
}

// Tasks scheduling (Neil, 11/08/2026): what automatic scheduling would move
// if a task were saved with these fields (nothing written), and a project's
// schedule baselines (routers/task_projects.py).
api.previewTaskSchedule = (id, data) => req(`/tasks/${encodeURIComponent(id)}/schedule-preview`, { method: 'POST', body: JSON.stringify(data || {}) });
api.getTaskProjectBaselines = (projectId) => req(`/task-projects/${encodeURIComponent(projectId)}/baselines`);
api.takeTaskProjectBaseline = (projectId, name = '') => req(`/task-projects/${encodeURIComponent(projectId)}/baselines`, { method: 'POST', body: JSON.stringify({ name }) });
api.getTaskProjectBaselineDiff = (projectId, baselineId) => req(`/task-projects/${encodeURIComponent(projectId)}/baselines/${encodeURIComponent(baselineId)}/diff`);
api.deleteTaskProjectBaseline = (projectId, baselineId) => req(`/task-projects/${encodeURIComponent(projectId)}/baselines/${encodeURIComponent(baselineId)}`, { method: 'DELETE' });
// Meeting Notes (Neil, 11/12/2026; routers/meetings.py): the caller's Teams
// meetings between two times (their own calendar), their note for one (made
// once), the meeting behind a note, and its transcript read from Teams each
// time - Nexus keeps no copy of a transcript or a recording.
// Testers first (11/12/2026): whether Meetings shows for this person.
api.meetingsAccess = () => req('/meetings/access');
api.meetingsDay = (start, end) => req(`/meetings/day?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`);
api.meetingNoteOpen = (eventId, day) => req('/meetings/notes', { method: 'POST', body: JSON.stringify({ eventId, day }) });
api.meetingOfNote = (noteId) => req(`/meetings/notes/${encodeURIComponent(noteId)}`);
api.meetingTranscript = (noteId) => req(`/meetings/notes/${encodeURIComponent(noteId)}/transcript`);
// Phase 2 (11/12/2026): the person's own opt-in to the Transcript Ready bell.
api.meetingAlerts = (on) => req('/meetings/alerts', { method: 'PUT', body: JSON.stringify({ on: !!on }) });
// Phase 3 (11/12/2026): meetings outside Teams. A note for a meeting not on
// the calendar, and the transcript recorded on the device - words only,
// every session started with the consent confirmed.
api.meetingAdhoc = (title, day) => req('/meetings/adhoc', { method: 'POST', body: JSON.stringify({ title, day }) });
api.meetingRecorded = (noteId) => req(`/meetings/notes/${encodeURIComponent(noteId)}/recorded`);
api.meetingRecordedStart = (noteId, session) => req(`/meetings/notes/${encodeURIComponent(noteId)}/recorded/sessions`, { method: 'POST', body: JSON.stringify(session) });
api.meetingRecordedSegments = (noteId, sessionId, segments) => req(`/meetings/notes/${encodeURIComponent(noteId)}/recorded/segments`, { method: 'POST', body: JSON.stringify({ sessionId, segments }) });
api.meetingRecordedEnd = (noteId, sessionId) => req(`/meetings/notes/${encodeURIComponent(noteId)}/recorded/sessions/${encodeURIComponent(sessionId)}/end`, { method: 'POST' });
api.meetingRecordedSpeakers = (noteId, speakers) => req(`/meetings/notes/${encodeURIComponent(noteId)}/recorded/speakers`, { method: 'PUT', body: JSON.stringify({ speakers }) });
api.meetingRecordedDelete = (noteId) => req(`/meetings/notes/${encodeURIComponent(noteId)}/recorded`, { method: 'DELETE' });
// The header search (11/13/2026, components/search/useNexusSearch.js): each
// source asks its own module, which answers with its own list's access rule
// and a few rows - tickets (the list's scope, the caller's own Ask HR
// included, `view` = where each opens), notes and boards (own and shared),
// and the Documents library narrowed by title.
api.searchTicketsEverywhere = (q, limit = 6) => req(`/task-tickets/search?header=true&q=${encodeURIComponent(q)}&limit=${limit}`);
api.searchNotes = (q, limit = 6) => req(`/notes/search?q=${encodeURIComponent(q)}&limit=${limit}`);
api.searchDocumentLibrary = (q, limit = 6) => req(`/documents/library?q=${encodeURIComponent(q)}&limit=${limit}`);
// Exits (Neil, 11/14/2026): the Offboard sheet's context (direct reports,
// approver settings, a scheduled exit), Change Last Day (never re-sends the
// package), Send Separation Package after they left, and on the exit:
// Retry Egnyte, Reopen, the shared mailbox handover, Received / Lost for an
// item still out with them (Return Pending - also from Item Management).
api.offboardContext = (eid) => req(`/hr/employees/${encodeURIComponent(eid)}/offboard/context`);
api.changeLastDay = (eid, lastDay) => req(`/hr/employees/${encodeURIComponent(eid)}/offboard/last-day`, { method: 'POST', body: JSON.stringify({ last_day: lastDay }) });
api.previewSeparationPackage = (eid, data) => req(`/hr/employees/${encodeURIComponent(eid)}/separation-package/preview`, { method: 'POST', body: JSON.stringify(data) });
api.sendSeparationPackage = (eid, data) => req(`/hr/employees/${encodeURIComponent(eid)}/separation-package`, { method: 'POST', body: JSON.stringify(data) });
api.retryExitEgnyte = (eid) => req(`/exit-statements/${encodeURIComponent(eid)}/egnyte`, { method: 'POST' });
api.reopenExitStatement = (eid, note = '') => req(`/exit-statements/${encodeURIComponent(eid)}/reopen`, { method: 'POST', body: JSON.stringify({ note }) });
api.exitMailboxHandover = (eid, done = true) => req(`/exit-statements/${encodeURIComponent(eid)}/mailbox-handover`, { method: 'POST', body: JSON.stringify({ done }) });
api.exitItemOutcome = (eid, kind, rowId, outcome, body = {}) => req(`/exit-statements/${encodeURIComponent(eid)}/items/${encodeURIComponent(kind)}/${encodeURIComponent(rowId)}/${encodeURIComponent(outcome)}`, { method: 'POST', body: JSON.stringify(body) });
api.settleReturnPending = (kind, rowId, outcome, body = {}) => req(`/items/return-pending/${encodeURIComponent(kind)}/${encodeURIComponent(rowId)}/${encodeURIComponent(outcome)}`, { method: 'POST', body: JSON.stringify(body) });
// Operations > Tenants (Neil, 11/17/2026): Nexus keeps a READ-ONLY copy of
// tenant contact details - Cubby stays the source of truth, nothing here
// edits a tenant. Who sees tenant details, and in which facilities, is the
// access rules (Settings > Operations > Tenants And Facility Access).
// `opsTenantRecord` is the tenant sheet's read (it re-reads the tenant live
// from Cubby); `opsTenant(facilityId, customerId)` above stays the Reports
// drill-down's.
api.opsAccessMe = () => req('/facility-ops/access/me');
api.opsAccess = () => req('/facility-ops/access');
api.saveOpsAccess = (body) => req('/facility-ops/access', { method: 'PUT', body: JSON.stringify(body) });
api.deleteOpsAccess = (id) => req(`/facility-ops/access/${encodeURIComponent(id)}`, { method: 'DELETE' });
api.opsTenants = ({ q = '', facility = '', facilities = '', status = 'current', limit = 50, offset = 0 } = {}) =>
  req(`/facility-ops/tenants?${new URLSearchParams({ q, facility, facilities, status, limit: String(limit), offset: String(offset) })}`);
api.opsTenantRecord = (customerId) => req(`/facility-ops/tenants/${encodeURIComponent(customerId)}`, { timeoutMs: 20_000 });
// Asset Management > Maintenance (Neil, 11/17/2026; routers/maintenance.py):
// tickets per property - open, all, the newest, preventive schedules and
// overdue - walled like /maintenance/rollup (403 for anyone it is not for).
api.getMaintenancePortfolio = () => req('/maintenance/portfolio');

// Accounting > Entities (Neil, 11/17/2026, routers/accounting_entities.py):
// each entity's legal record, its structure (owners, what it owns, who
// manages it) and its live figures; a deal's Legal line and the investor
// profile that IS one of our entities, for Investor Relations.
const entityPath = (code) => `/accounting/entities/${encodeURIComponent(code)}`;
api.getLegalEntities = () => req('/accounting/entities');
api.getLegalEntityStructure = () => req('/accounting/entities/structure');
api.getLegalEntityFigures = (codes) => req(`/accounting/entities/figures?codes=${encodeURIComponent(codes.join(','))}`, { timeoutMs: 120_000 });
api.getLegalEntity = (code) => req(entityPath(code));
api.saveLegalEntity = (code, body) => req(entityPath(code), { method: 'PUT', body: JSON.stringify(body) });
api.revealLegalEntityEin = (code) => req(`${entityPath(code)}/ein`, { method: 'POST' });
api.getLegalEntityBooks = (code) => req(`${entityPath(code)}/books`, { timeoutMs: 90_000 });
api.getLegalEntityAgreements = (code) => req(`${entityPath(code)}/agreements`);
api.getLegalEntitySuggestions = (code) => req(`${entityPath(code)}/suggestions`);
api.addLegalEntityOwner = (code, body) => req(`${entityPath(code)}/owners`, { method: 'POST', body: JSON.stringify(body) });
api.updateLegalEntityOwner = (code, ownerId, body) => req(`${entityPath(code)}/owners/${encodeURIComponent(ownerId)}`, { method: 'PUT', body: JSON.stringify(body) });
api.endLegalEntityOwner = (code, ownerId, until = '') => req(`${entityPath(code)}/owners/${encodeURIComponent(ownerId)}/end`, { method: 'POST', body: JSON.stringify({ until }) });
api.getIrFundLegal = (fundId) => req(`/investor-relations/funds/${encodeURIComponent(fundId)}/legal`);
api.linkIrInvestorEntity = (investorId, code) => req(`/investor-relations/investors/${encodeURIComponent(investorId)}/entity`, { method: 'PUT', body: JSON.stringify({ code }) });
// What an entity owns is each property's ledger entity in Asset Management (Neil, 12/16/2026):
// link / unlink / books locations go through Asset Management's own row save.
api.saveLegalEntityPlaces = (code, body) => req(`${entityPath(code)}/places`, { method: 'POST', body: JSON.stringify(body) });
api.getLegalEntityPropertyPicks = () => req('/accounting/entities/property-picks');
// Nexus MCP: the person's own tokens (Profile > Security, docs/Nexus-MCP.md).
api.nexusMcpTokens = () => req('/nexus-mcp/tokens');
api.nexusMcpTokenCreate = (label, canWrite = false) => req('/nexus-mcp/tokens', { method: 'POST', body: JSON.stringify({ label, can_write: canWrite }) });
api.nexusMcpTokenRevoke = (id) => req(`/nexus-mcp/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
// Nexus MCP sign-in (12/07/2026): the Allow page (/connect-ai) and the apps a person connected.
api.nexusMcpOauthRequest = (reqToken) => req(`/nexus-mcp/oauth/request?req=${encodeURIComponent(reqToken)}`);
api.nexusMcpOauthApprove = (reqToken, allow, canWrite = false) => req('/nexus-mcp/oauth/approve', { method: 'POST', body: JSON.stringify({ req: reqToken, allow, can_write: canWrite }) });
api.nexusMcpGrantRevoke = (id) => req(`/nexus-mcp/grants/${encodeURIComponent(id)}`, { method: 'DELETE' });
// Settings > Hiring & Onboarding > Employee Handbook (Neil, 12/02/2026): the link California employees open from My Documents.
api.employeeHandbook = () => req('/hr/employee-handbook');
api.documentsWanted = () => req('/hr/documents-wanted');
api.documentsWantedSave = (lists) => req('/hr/documents-wanted', { method: 'PUT', body: JSON.stringify({ lists }) });
api.saveWantedDocs = (eid, rows) => req(`/hr/life-events/${eid}/wanted-docs`, { method: 'PUT', body: JSON.stringify({ rows }) });
api.retryHireFiles = (eid) => req(`/hr/life-events/${eid}/hire-files/retry`, { method: 'POST' });
api.hireFileUrl = (fid) => req(`/hr/hire-files/${fid}/url`);
api.employeeHandbookSave = (url) => req('/hr/employee-handbook', { method: 'PUT', body: JSON.stringify({ url }) });
api.myHrHandbook = () => req('/myhr/handbook');   // the handbook folder's files; each opens through myhrEgnyteFile
// Asset Management placed from a Google Maps link (Neil, 12/02/2026): the work-site reader behind the asset edit gate.
api.resolveAssetLink = (link) => req('/property-assets/resolve-link', { method: 'POST', body: JSON.stringify({ link }) });
// Settings > Time & Pay > Time Sheet Approval Due (Neil, 12/02/2026): days after the period ends and the time of day, layered per company.
api.timeApprovalDueGet = (company = '') => req(`/timeclock/payroll/approval-due${company ? `?company=${encodeURIComponent(company)}` : ''}`);
api.timeApprovalDueSet = (data, company = '') => req(`/timeclock/payroll/approval-due${company ? `?company=${encodeURIComponent(company)}` : ''}`, { method: 'PUT', body: JSON.stringify(data) });
// Accounting > MRE: a note on one month, the Exceptions review and its task
// (Neil, 12/02/2026, routers/accounting_mre_months.py).
const mreLine = (id) => `/accounting/mre/lines/${encodeURIComponent(id)}`;
api.getMreMonths = (year, entities = []) => req(`/accounting/mre/months?year=${year}${entities.length ? `&entities=${encodeURIComponent(entities.join(','))}` : ''}`);
api.saveMreMonthNote = (id, body) => req(`${mreLine(id)}/months`, { method: 'PUT', body: JSON.stringify(body) });
api.reviewMreMonths = (id, months, reviewed = true) => req(`${mreLine(id)}/months/review`, { method: 'POST', body: JSON.stringify({ months, reviewed }) });
api.setMreMonthTask = (id, months, taskId) => req(`${mreLine(id)}/months/task`, { method: 'POST', body: JSON.stringify({ months, taskId }) });
api.getMreAssignees = (id) => req(`${mreLine(id)}/assignees`);
api.fixMreLine = (id, body) => req(`${mreLine(id)}/fix`, { method: 'POST', body: JSON.stringify(body) });

// A job and its property (Neil, 12/04/2026, backend/construction_property.py):
// what Edit Job offers from the job's property - its address and map point,
// units, square feet and ledger entity. Offered, never copied by itself.
api.getPropertyFacts = (propertyId) => req(`/construction/properties/${encodeURIComponent(propertyId)}/facts`);

// The property's stage (Round Two item 5, 12/04/2026): the move a job offers
// its property in Asset Management (start -> Construction, close out ->
// Lease-Up / Stabilized). Offered, never made by itself; `action` is move or
// decline, with the move the person saw.
api.getJobPropertyStage = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/property-stage`);
api.decideJobPropertyStage = (jobId, body) => req(`/construction/projects/${encodeURIComponent(jobId)}/property-stage`, { method: 'POST', body: JSON.stringify(body) });

// Fleet and heavy equipment on a job (Round Two item 7, 12/04/2026,
// backend/construction_fleet.py): a manager puts a machine on the job; anyone
// on the job logs its hours or miles, which become the asset's own reading.
api.linkJobFleet = (jobId, data) => req(`/construction/projects/${encodeURIComponent(jobId)}/fleet`, { method: 'POST', body: JSON.stringify(data) });
api.logFleetReading = (linkId, data) => req(`/construction/fleet-links/${encodeURIComponent(linkId)}/reading`, { method: 'POST', body: JSON.stringify(data) });
// Make a Task from a failed inspection or a permit waiting on us (Round Two,
// Tasks): the task made through New Task's one door is kept on the record.
api.linkCloseoutFollowTask = (recordId, taskId) => req(`/construction/closeout/records/${encodeURIComponent(recordId)}/follow-task`, { method: 'POST', body: JSON.stringify({ task_id: taskId }) });
// Live warranties on a ticket and the warranty-work mark (Construction Round
// Two - Tickets, 12/04/2026; backend/ticket_warranties.py).
api.getTicketWarranties = (ticketId) => req(`/task-tickets/${encodeURIComponent(ticketId)}/warranties`);
api.markTicketWarrantyWork = (ticketId, data) => req(`/task-tickets/${encodeURIComponent(ticketId)}/warranty-work`, { method: 'PUT', body: JSON.stringify(data) });
// Start a Preventive Schedule from a closeout warranty or O&M document (Round
// Two, Tickets): the schedule made in the property's own form, kept on the record.
api.linkCloseoutSchedule = (recordId, serviceId) => req(`/construction/closeout/records/${encodeURIComponent(recordId)}/schedule`, { method: 'POST', body: JSON.stringify({ service_id: serviceId }) });
// The property's new units and square feet, offered at close out (plan item 9).
api.getJobPropertyFacts = (jobId) => req(`/construction/projects/${encodeURIComponent(jobId)}/property-facts`);
api.decideJobPropertyFacts = (jobId, body) => req(`/construction/projects/${encodeURIComponent(jobId)}/property-facts`, { method: 'POST', body: JSON.stringify(body) });
// The subs who worked on a property's jobs, for its Vendors in Asset
// Management (12/04/2026) - read only.
api.getPropertySubs = (propertyId) => req(`/construction/properties/${encodeURIComponent(propertyId)}/subs`);
// A job's daily logs from a day on (12/29/2026): the list answers the last 60
// days unless a start day is given - Daily Logs' Show Older reads from here.
api.getConstructionLogsFrom = (projectId, dateFrom) => req(`/construction/projects/${encodeURIComponent(projectId)}/logs?date_from=${encodeURIComponent(dateFrom || '')}`);
// A draft daily log its author never submitted, discarded (12/29/2026), and
// the job's History: who did what, newest first, for the people who review it
// ({ rows, more }; `before` is the `at` of the last row shown).
api.discardConstructionLog = (logId) => req(`/construction/logs/${encodeURIComponent(logId)}`, { method: 'DELETE' });
api.getJobActivity = (jobId, { limit = 50, before = '', entityId = '' } = {}) => req(`/construction/projects/${encodeURIComponent(jobId)}/activity?${new URLSearchParams({ limit, before, entity_id: entityId })}`);
// The Job page's Field tab and Overview (12/29/2026; routers/construction_jobs.py). Hours read with
// the days punched with no job on them (`unplaced`, a reviewer's) and one such day put on the job;
// a machine's reading, an equipment link ended and a new meeting sent with an Idempotency-Key
// (opts.headers) so a resend is answered once; a source ticket taken off the job. The four reads
// and writes above them keep their names - these take their place with one more argument.
api.getJobLabor = (jobId, from = '', to = '', { unplaced = false } = {}) => req(`/construction/projects/${encodeURIComponent(jobId)}/labor?date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}${unplaced ? '&unplaced=1' : ''}`);
api.placeJobLaborDay = (jobId, email, date, opts = {}) => req(`/construction/projects/${encodeURIComponent(jobId)}/labor/place`, { method: 'POST', body: JSON.stringify({ email, date }), headers: opts.headers });
api.logFleetReading = (linkId, data, opts = {}) => req(`/construction/fleet-links/${encodeURIComponent(linkId)}/reading`, { method: 'POST', body: JSON.stringify(data), headers: opts.headers });
api.endJobEquipment = (linkId, opts = {}) => req(`/construction/equipment-links/${encodeURIComponent(linkId)}/end`, { method: 'POST', headers: opts.headers });
api.newJobMeeting = (jobId, opts = {}) => req(`/construction/projects/${encodeURIComponent(jobId)}/meetings`, { method: 'POST', headers: opts.headers });
api.unlinkJobTicket = (jobId, ticketId) => req(`/construction/projects/${encodeURIComponent(jobId)}/tickets/${encodeURIComponent(ticketId)}/unlink`, { method: 'POST' });

// One Place (Neil, 12/05/2026): which property each Cubby facility, work site
// and investor deal is (backend/place_links.py, routers/place_connections.py).
// A pick is one confirmed connection, written through the asset's own row
// save; `expect` is the property the screen showed it on, so a pick made on
// a stale list is refused.
api.getPlaceConnections = () => req('/property-assets/connections');
api.getPlaceOptions = () => req('/property-assets/connections/options');
api.pickPlaceFacility = (body) => req('/property-assets/connections/facility', { method: 'POST', body: JSON.stringify(body) });
api.pickPlaceWorkSite = (body) => req('/property-assets/connections/work-site', { method: 'POST', body: JSON.stringify(body) });
// The whole place on a property's page (One Place, merge 2 - backend/place_view.py):
// { connected, operations, onSite, tasks, marketing }. Each section is read by
// its own module's rule; null = not this person's to see, so it is not drawn.
api.getPropertyPlace = (id) => req(`/property-assets/${encodeURIComponent(id)}/place`);
// A facility's way out of Operations (One Place, merge 3): for each id its
// property, open tickets and jobs, tasks and who is on site - null where the
// person could not open it in its own module.
api.getFacilityPlaces = (ids) => req(`/facility-ops/places?ids=${encodeURIComponent((ids || []).join(','))}`);
// The place index (One Place, merge 3 - backend/place_view.py index): for the
// properties this person may open, which facility, work site, Marketing site
// and ledger entity each one is - what makes a place's name a link elsewhere.
// Asset Management's own gate; lib/placeIndex.js reads a refusal as "no links".
api.getPlaceIndex = () => cachedGet('/property-assets/place-index', 300_000);

// One Record Reference (12/05/2026): the records a few words find, grouped by
// kind, and each ref as its record is now (backend/record_kinds.py - every
// kind answers by its own module's access rule).
api.searchRecords = (q, kinds = [], limit = 5) => req(`/records/search?q=${encodeURIComponent(q)}&kinds=${encodeURIComponent((kinds || []).join(','))}&limit=${limit}`);
api.resolveRecords = (refs = []) => req(`/records/resolve?refs=${encodeURIComponent((refs || []).join(','))}`);

// One Vendor (Neil, 12/05/2026 - backend/routers/vendor_book.py): Intacct's
// vendors for the ONE picker a ticket, a property's vendor and warranty rows
// and a purchase request share. A row is a name, an id, active or not and the
// papers in words (the one rule, vendor_compliance.state) - never a contact.
// `vendorBookMe` says whether this person may pick at all (everyone else
// types a name, as before); `getVendorWork` is where a vendor has worked,
// each section read by its own module's rule (null = not drawn).
api.vendorBookMe = () => cachedGet('/vendor-book/me', 300_000);
api.findVendors = (q) => req(`/vendor-book/find?q=${encodeURIComponent(q)}`);
api.getVendorPapers = (ids = []) => req(`/vendor-book/papers?ids=${encodeURIComponent((ids || []).join(','))}`);
api.getVendorWork = (id) => req(`/vendor-book/${encodeURIComponent(id)}/work`);

// One Person (Neil, 12/05/2026, the integration pass - backend/person_holds.py).
// What Nexus has handed a person, each row from its own module: read by the
// person, HR for them and their manager line. `leavePersonGroups` is
// Offboard's Remove From Access Groups (an Administrator's press and hold);
// `getAwayOn` says who has approved time off over a day - the dates only.
api.getPersonHolds = (eid) => req(`/person-holds/${encodeURIComponent(eid)}`);
api.getMyHolds = () => req('/person-holds/me');
api.leavePersonGroups = (eid) => req(`/person-holds/${encodeURIComponent(eid)}/leave-groups`, { method: 'POST' });
api.getAwayOn = (emails = [], day = '') => req(`/person-holds/away?emails=${encodeURIComponent((emails || []).join(','))}&on=${encodeURIComponent(day)}`);
// Settings > Hiring & Onboarding > Offboarding Handover (12/05/2026): who a leaver's work goes to when nobody is named.
api.offboardHandover = () => req('/hr/offboard-handover');
api.offboardHandoverSave = (email) => req('/hr/offboard-handover', { method: 'PUT', body: JSON.stringify({ email }) });

// Corrective Action (Neil, 12/07/2026 - backend/routers/hr_incidents.py): an
// incident report from a supervisor, HR's review and decision, and the notice
// the employee receives - signed in Nexus Sign, or printed and signed on paper.
// HR's review only ever comes back to HR for the employee's company.
const _inc = (id) => `/hr-incidents/${encodeURIComponent(id)}`;
const _incPost = (path, body) => req(path, { method: 'POST', body: JSON.stringify(body || {}) });
api.incidentCatalog = () => cachedGet('/hr-incidents/catalog', 600_000);
api.incidentPeople = () => req('/hr-incidents/people');
api.incidents = (person = '') => req(`/hr-incidents${person ? `?person=${encodeURIComponent(person)}` : ''}`);
api.incident = (id) => req(_inc(id));
api.incidentCreate = (data) => _incPost('/hr-incidents', data);
api.incidentSave = (id, data) => req(_inc(id), { method: 'PUT', body: JSON.stringify(data) });
api.incidentSubmit = (id) => _incPost(`${_inc(id)}/submit`);
api.incidentAddEvidence = (id, data) => _incPost(`${_inc(id)}/evidence`, data);
api.incidentReview = (id, data) => req(`${_inc(id)}/review`, { method: 'PUT', body: JSON.stringify(data) });
api.incidentHold = (id, note) => _incPost(`${_inc(id)}/hold`, { note });
api.incidentRelease = (id, note) => _incPost(`${_inc(id)}/release`, { note });
api.incidentSendBack = (id, note) => _incPost(`${_inc(id)}/send-back`, { note });
api.incidentDecide = (id, data) => _incPost(`${_inc(id)}/decide`, data);
api.incidentApprove = (id, ok, note = '') => _incPost(`${_inc(id)}/approve`, { ok, note });
api.incidentNotice = (id, data) => req(`${_inc(id)}/notice`, { method: 'PUT', body: JSON.stringify(data) });
api.incidentNoticePdf = (id) => reqBlob(`${_inc(id)}/notice.pdf`);
api.incidentIssue = (id, mode, meetingDate = '') => _incPost(`${_inc(id)}/issue`, { mode, meetingDate });
api.incidentResult = (id, data) => _incPost(`${_inc(id)}/result`, data);
api.incidentCopy = (id, url, name) => _incPost(`${_inc(id)}/copy`, { url, name });
api.incidentFollowUp = (id, result, note) => _incPost(`${_inc(id)}/follow-up`, { result, note });
api.incidentClose = (id, note) => _incPost(`${_inc(id)}/close`, { note });
api.incidentVoid = (id, reason) => _incPost(`${_inc(id)}/void`, { reason });
api.incidentSuggest = (employeeId, category, incidentDate, exclude = '') => req(`/hr-incidents/suggest?employeeId=${encodeURIComponent(employeeId)}&category=${encodeURIComponent(category)}&incidentDate=${encodeURIComponent(incidentDate || '')}&exclude=${encodeURIComponent(exclude)}`);
api.incidentReopen = (id) => _incPost(`${_inc(id)}/reopen`);
api.incidentPersonSummary = (eid) => req(`/hr-incidents/person/${encodeURIComponent(eid)}/summary`);

// The Nexus Map (What's New > Map; Neil, 12/09/2026): the pull requests open
// on GitHub with the modules each touches, and Under the Hood for IT.
api.nexusMapPulls = () => req('/nexus-map/pulls');
api.nexusMapDetail = () => req('/nexus-map/detail');

// Underwriting (Neil, 12/08/2026 - backend/routers/underwriting.py): deals,
// their scenarios and the Library. The engine runs in the browser; a scenario
// save carries the model, the headline it worked out and the rev it was read
// with (a 409 hands back the server's copy in err.detail.current).
const _uw = (path = '') => `/underwriting${path}`;
const _uwSend = (method, path, body) => req(_uw(path), { method, body: JSON.stringify(body || {}) });
api.uwMe = () => req(_uw('/me'));
api.uwDeals = () => req(_uw('/deals'));
api.uwTrash = () => req(_uw('/trash'));
api.uwDeal = (id) => req(_uw(`/deals/${encodeURIComponent(id)}`));
api.uwCreateDeal = (data) => _uwSend('POST', '/deals', data);
api.uwPatchDeal = (id, data) => _uwSend('PATCH', `/deals/${encodeURIComponent(id)}`, data);
api.uwTrashDeal = (id) => _uwSend('POST', `/deals/${encodeURIComponent(id)}/trash`);
api.uwRestoreDeal = (id) => _uwSend('POST', `/deals/${encodeURIComponent(id)}/restore`);
api.uwDeleteDeal = (id) => req(_uw(`/deals/${encodeURIComponent(id)}`), { method: 'DELETE' });
api.uwAddScenario = (dealId, data) => _uwSend('POST', `/deals/${encodeURIComponent(dealId)}/scenarios`, data);
api.uwSaveScenario = (sid, data) => _uwSend('PUT', `/scenarios/${encodeURIComponent(sid)}`, data);
api.uwMakeBase = (sid) => _uwSend('POST', `/scenarios/${encodeURIComponent(sid)}/base`);
api.uwDeleteScenario = (sid) => req(_uw(`/scenarios/${encodeURIComponent(sid)}`), { method: 'DELETE' });
api.uwLibrary = (kind = '') => req(_uw(`/library${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`));
api.uwAddLibraryItem = (data) => _uwSend('POST', '/library', data);
api.uwSaveLibraryItem = (id, data) => _uwSend('PUT', `/library/${encodeURIComponent(id)}`, data);
api.uwDeleteLibraryItem = (id) => req(_uw(`/library/${encodeURIComponent(id)}`), { method: 'DELETE' });
// The market study (its own rev), competitors Operations already tracks, and the AI helpers (424 until Nexus AI is on).
api.uwSaveMarket = (dealId, data) => _uwSend('PUT', `/deals/${encodeURIComponent(dealId)}/market`, data);
api.uwOpsFacilities = () => req(_uw('/ops/facilities'));
api.uwOpsCompetitors = (facilityId) => req(_uw(`/ops/competitors?facility_id=${encodeURIComponent(facilityId)}`));
const _uwAi = (path, body) => req(_uw(`/ai/${path}`), { method: 'POST', body: JSON.stringify(body), timeoutMs: 120_000 });
api.uwAiMemo = (facts) => _uwAi('memo', { facts });
api.uwAiCompetitors = (text) => _uwAi('competitors', { text });
api.uwAiOffering = (text) => _uwAi('offering', { text });
// Packages received and what was read out of them (12/09/2026, routers/underwriting_packages.py).
// A reading is a draft: filing one changes nothing in a deal.
api.uwPackages = (dealId = '') => req(_uw(`/packages${dealId ? `?deal_id=${encodeURIComponent(dealId)}` : ''}`));
api.uwAddPackage = (data) => _uwSend('POST', '/packages', data);
api.uwPatchPackage = (id, data) => _uwSend('PATCH', `/packages/${encodeURIComponent(id)}`, data);
api.uwAddPackageFiles = (id, files) => _uwSend('POST', `/packages/${encodeURIComponent(id)}/files`, { files });
api.uwRemovePackage = (id) => _uwSend('POST', `/packages/${encodeURIComponent(id)}/remove`);
api.uwRestorePackage = (id) => _uwSend('POST', `/packages/${encodeURIComponent(id)}/restore`);
api.uwAddReading = (packageId, source, data) => _uwSend('POST', `/packages/${encodeURIComponent(packageId)}/readings`, { source, data });
api.uwDecideReading = (id, status, kept = {}) => _uwSend('POST', `/readings/${encodeURIComponent(id)}/decide`, { status, kept });
api.uwAiReading = (text, files) => _uwAi('reading', { text, files });
// One of our own facilities (12/09/2026, routers/underwriting_own.py): Operations' unit mix and rents as a draft reading.
api.uwOwnFacilities = () => req(_uw('/ops/own'));
api.uwOwnFacility = (facilityId) => req(_uw(`/ops/own/${encodeURIComponent(facilityId)}`));
api.uwOwnReading = (facilityId, dealId) => _uwSend('POST', `/ops/own/${encodeURIComponent(facilityId)}/reading`, { dealId });
// Twelve months from our own books (12/09/2026, routers/underwriting_books.py): Accounting grant and entity access; a draft reading.
api.uwDealBooks = (dealId) => req(_uw(`/deals/${encodeURIComponent(dealId)}/books`));
api.uwBooksReading = (dealId) => _uwSend('POST', `/deals/${encodeURIComponent(dealId)}/books/reading`);
// Demo deals (12/10/2026): Remove Demo Deals moves the caller's own demos to the Trash.
api.uwTrashDemos = () => _uwSend('POST', '/demos/trash');
// Nexus Status (Neil, 12/10/2026, routers/status.py): incidents and planned
// windows, What's New > Status. Everyone inside reads; the `status` grant posts.
api.status = () => req('/status');
api.statusPost = (data) => req('/status', { method: 'POST', body: JSON.stringify(data) });
api.statusEdit = (id, data) => req(`/status/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
api.statusAddUpdate = (id, data) => req(`/status/${encodeURIComponent(id)}/updates`, { method: 'POST', body: JSON.stringify(data) });
api.statusRemove = (id) => req(`/status/${encodeURIComponent(id)}`, { method: 'DELETE' });
api.statusMeToo = (id, on = true) => req(`/status/${encodeURIComponent(id)}/me-too`, { method: on ? 'POST' : 'DELETE' });
// Places and jobs (12/10/2026): what the post sheet offers, and how many a post would tell.
api.statusPlaces = () => req('/status/places');
api.statusAudience = (data) => req('/status/audience', { method: 'POST', body: JSON.stringify(data) });
// Start the Raise (Neil, 12/10/2026, routers/ir_underwriting.py): an Underwriting deal under
// contract becomes an Investor Relations deal. The plan kept with it is read only by people who
// also have Underwriting.
api.irRaiseForDeal = (dealId) => req(`/investor-relations/underwriting/${encodeURIComponent(dealId)}`);
api.irStartRaise = (dealId, data) => req(`/investor-relations/underwriting/${encodeURIComponent(dealId)}/raise`, { method: 'POST', body: JSON.stringify(data) });
api.irUnderwritten = (fundId) => req(`/investor-relations/funds/${encodeURIComponent(fundId)}/underwritten`);
api.irUpdateUnderwritten = (fundId, data) => req(`/investor-relations/funds/${encodeURIComponent(fundId)}/underwritten`, { method: 'POST', body: JSON.stringify(data) });
// Tasks > Recently Assigned (Neil, 12/11/2026, routers/task_handoffs.py): what I handed to someone
// else since `since` (14 days at most) - ids, people and times; the screen joins its own tasks.
api.getRecentHandoffs = (since) => req(`/tasks/handoffs/recent?since=${encodeURIComponent(since)}`);

// Monthly Recurring Income > a lease's property (12/15/2026): which property in Asset Management each lease not yet
// tied to one looks like - the server's rule, for someone who may open Asset Management.
api.getLeasePropertyFits = () => req('/leasing/property-fits');
// Match Them: the leases a person ticked, each tied to its property under the single save's own checks.
api.tieLeaseProperties = (ties) => req('/leasing/property-ties', { method: 'POST', body: JSON.stringify({ ties }) });
// Check It Now on a lease: the Google Maps link is saved on the PROPERTY, through Asset Management's own row save.
// The place index is read again afterwards, so every screen sees the checked address.
api.saveAssetMapLink = (id, link) => req(`/property-assets/${encodeURIComponent(id)}/map-link`, { method: 'POST', body: JSON.stringify({ link }) })
  .then((r) => { _getCache.delete('/property-assets/place-index'); return r; });
// What's New > Builders (Neil, 12/16/2026): who built Nexus, counted from git by the API deploy. Administrators only.
api.whatsNewBuilders = () => req('/whats-new/builders');
// What's New > Release (Neil, 12/21/2026): is dev ready for production - Super Administrators only, read only.
api.whatsNewRelease = () => req('/whats-new/release');
// Ask My Accountant's slide-out and entry editor (Neil, 12/22/2026, routers/accounting_ask_review.py): the changes
// Nexus keeps on one entry's lines, and a saved change taken back before it is pushed.
api.getAskEntryChanges = (entryId) => req(`/accounting/ask/entries/${encodeURIComponent(entryId)}/changes`);
api.withdrawAskReclass = (id) => req(`/accounting/ask/reviews/${encodeURIComponent(id)}/withdraw`, { method: 'POST' });
// The journal entry editor (Neil, 12/23/2026, routers/accounting_entry_edit.py): one Intacct entry, whole - read,
// kept as it is typed, reviewed, posted once and read back.
const entryEdit = (id, step, body, more) => req(`/accounting/entry-editor/${encodeURIComponent(id)}${step}`, { method: 'POST', body: JSON.stringify(body || {}), ...more });
api.openEntryEdit = (body) => req('/accounting/entry-editor/open', { method: 'POST', body: JSON.stringify(body), timeoutMs: 120_000 });
api.newEntryEdit = (body) => req('/accounting/entry-editor/new', { method: 'POST', body: JSON.stringify(body || {}), timeoutMs: 120_000 });
api.entryDrafts = () => req('/accounting/entry-editor/drafts');
// Accounting > Tools > Journal Entries (Neil, 12/30/2026): drafts, templates and what was posted from here.
api.journalEntryHome = () => req('/accounting/entry-editor/home');
api.entryBalances = ({ date, pairs }) => req('/accounting/entry-editor/balances', { method: 'POST', body: JSON.stringify({ date, pairs }) });
api.entryAllocations = () => req('/accounting/entry-editor/allocations');
api.entryDueAccounts = (entities) => req(`/accounting/entry-editor/due-accounts?entities=${encodeURIComponent(entities.join(','))}`);
api.saveEntryTemplate = (id, body) => entryEdit(id, '/template', body);
api.changeEntryTemplate = (id, body) => req(`/accounting/entry-editor/templates/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
api.removeEntryTemplate = (id) => req(`/accounting/entry-editor/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
api.entryStatus = ({ entryId, entryNo = '', chargeLine = '' }) => req(`/accounting/entry-editor/status?${new URLSearchParams({ entryId, entryNo, chargeLine })}`, { timeoutMs: 60_000 });
api.saveEntryEdit = (id, body) => req(`/accounting/entry-editor/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
api.pingEntryEdit = (id, hold) => entryEdit(id, '/ping', { hold });
api.closeEntryEdit = (id, hold) => entryEdit(id, '/close', { hold });
api.cancelEntryEdit = (id) => entryEdit(id, '/cancel');
api.reviewEntryEdit = (id, rev) => entryEdit(id, '/review', { rev }, { timeoutMs: 120_000 });
// Answers as soon as the entry is claimed (state 'posting'); entryPostState says what came of it (12/29/2026).
api.postEntryEdit = (id, rev, key) => entryEdit(id, '/post', { rev, key, background: true }, { timeoutMs: 180_000 });
api.entryPostState = (id) => req(`/accounting/entry-editor/${encodeURIComponent(id)}/post-state`);
api.checkEntryEdit = (id) => entryEdit(id, '/check', {}, { timeoutMs: 120_000 });
api.entryEditHistory = (id) => req(`/accounting/entry-editor/${encodeURIComponent(id)}/history`);
api.putBackEntryEdit = (id, rev, versionId) => entryEdit(id, '/put-back', { rev, versionId });
api.vendorHabits = ({ vendor, location = '', side = 1, date = '', entryNo = '' }) => req(`/accounting/entry-editor/habits?${new URLSearchParams({ vendor, location, side, date, entryNo })}`);
// A dated California minimum wage, and a California Vacation policy not in force yet, taken back (01/01/2027).
api.caReviewRemoveWage = (day) => req(`/ca-review/settings/min-wage/${encodeURIComponent(day)}`, { method: 'DELETE' });
api.caVacationWithdraw = (day) => req(`/leave-balances/ca-vacation/${encodeURIComponent(day)}`, { method: 'DELETE' });

// Settings > Marketing > Location Groups: the whole list, with the ids this
// screen changed and removed - a group it never saw is kept.
api.saveMarketingGroupChanges = (groups, { changed, deleted }) => req('/marketing/groups', { method: 'PUT', body: JSON.stringify({ groups, changed, deleted }) });
// The item types as they are now (getItemTypes may be a minute old).
api.getItemTypesNow = () => req('/items/types');

// The screen lock on a shared computer (01/01/2027, lib/screenLock.js). As the
// person signed in, whoever they are acting as.
const lockReq = (path, method, body) => req(`/screen-lock${path}`, { asSelf: true, ...(method ? { method, body: JSON.stringify(body || {}) } : {}) });
api.screenLock = () => lockReq('');
api.screenLockNow = () => lockReq('/lock', 'POST');
api.screenLockReady = () => lockReq('/ready', 'POST');
api.screenUnlock = (pin) => lockReq('/unlock', 'POST', { pin });
api.screenPinTargets = () => lockReq('/code');
api.screenPinCode = (channel) => lockReq('/code', 'POST', { channel });
api.screenPinCheck = (challengeId, code) => lockReq('/code/check', 'POST', { challengeId, code });
api.saveScreenPin = (pin) => lockReq('/pin', 'PUT', { pin });
api.saveScreenLockMinutes = (minutes) => lockReq('/minutes', 'PUT', { minutes });
