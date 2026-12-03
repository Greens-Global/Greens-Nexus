// Egnyte module - shared helpers.
//
// Egnyte is the source of truth. Nexus lists, reads, writes and links; it never
// keeps a second copy and never re-uploads content into Supabase. Every helper
// here therefore deals in Egnyte paths and Egnyte web links, never in local
// storage of file bytes.
//
// All server calls go through frontend/src/api.js (api.egnyte*). Note the older
// api.egnyteBrowse / api.egnyteFetchFile pair hits /documents/egnyte/* and is
// the DMS importer's extension-filtered view - do not point one at the other.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { formatDate as usFormatDate } from '../lib/datetime';

// ── connection state ─────────────────────────────────────────────────────────

// /egnyte/status answers 200 even when Egnyte is unconfigured - it exists so the
// UI can decide what to render instead of discovering the 503 through a failed
// browse. Unconfigured is a first-class, explained state, not an error banner.
export function useEgnyteStatus() {
  const [state, setState] = useState({ loading: true, configured: false, error: '', oauth: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    api.egnyteStatus()
      .then(r => alive && setState({ loading: false, configured: !!r?.configured, error: '', oauth: r?.oauth || null }))
      .catch(err => alive && setState({ loading: false, configured: false, error: egnyteErrorMessage(err, 'Could not reach the Egnyte service.'), oauth: null }));
    return () => { alive = false; };
  }, [attempt]);

  const recheck = useCallback(() => {
    setState({ loading: true, configured: false, error: '', oauth: null });
    setAttempt(a => a + 1);
  }, []);

  return { ...state, recheck };
}

// ── paths ────────────────────────────────────────────────────────────────────

// Egnyte paths are absolute and slash-prefixed; the backend normalizes too, but
// keeping the UI's idea of "the current folder" canonical stops the breadcrumb
// from producing '//Shared' style keys that never match a cached web URL.
export function normPath(path) {
  const p = (path || '').replace(/\\/g, '/').replace(/\/+/g, '/');
  const trimmed = p.replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}

// The ONE reader of what a person pastes in a folder box (Neil, 12/02/2026:
// "when we copy the url from egnyte web it's not working. Make it work with
// the standard Egnyte web url (it has "%") in the URLs"). The same rule as
// backend/services/egnyte.py link_path - change both together.
//
//   the address bar      .../app/index.do#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra
//   through Teams/Outlook  the "#" before "storage" arrives as %23 too
//   without https://     greensglobal.egnyte.com/app/index.do#storage/...
//   a plain path         /Shared/#Entities/31850 Paseo Navarra (or with % codes)
//   the folder number    .../navigate/folder/<id> - only Egnyte knows its path (`link`)
//
// Returns { path, alt } (alt: the other reading when the % codes could mean
// two things - the box opens whichever one Egnyte has), { link } for a
// folder-number link, or null when it is none of these.
const WEB_LINK = /(?:#|%23)storage\/files\/1(\/[^?]*)/i;
const NAVIGATE_FOLDER = /\/navigate\/folder\/[0-9a-f-]{36}/i;
const CODED = /%[0-9a-f]{2}/i;
const decoded = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
export function readEgnytePaste(value) {
  const s = String(value || '').trim().replace(/^[<"']+|[>"']+$/g, '');
  if (!s) return null;
  const m = s.match(WEB_LINK);
  if (m) {
    const once = normPath(decoded(m[1]));
    const twice = CODED.test(once) ? normPath(decoded(once)) : '';
    return once ? { path: once, alt: twice && twice !== once ? twice : '' } : null;
  }
  if (NAVIGATE_FOLDER.test(s)) return { link: s };
  if (/^\/?(shared|private)(\/|$)/i.test(s)) {
    const plain = normPath(s);
    const once = CODED.test(plain) ? normPath(decoded(plain)) : '';
    // A typed path with % codes: almost always a copied piece of an address.
    return once && once !== plain ? { path: once, alt: plain } : { path: plain, alt: '' };
  }
  return null;
}

/**
 * Finds the folder a pasted value means, in Egnyte: { path, webUrl } when it
 * opens, { path, missing: true } when Egnyte has no such folder, and
 * { path, unchecked: true } when Egnyte could not be asked (not connected, no
 * signal) - the box still takes the path then. An address that points at a
 * file opens the file's folder. null when the value is not an address or path.
 */
export async function findEgnyteFolder(value) {
  const read = readEgnytePaste(value);
  if (!read) return null;
  if (read.link) {
    try { const d = await api.egnyteFolderByLink(read.link); return { path: normPath(d.path), webUrl: d.webUrl || '' }; }
    catch (e) { return { path: '', missing: true, message: egnyteErrorMessage(e, 'Could not look that link up in Egnyte.') }; }
  }
  const parent = read.path.includes('/') && /\.[a-z0-9]{2,5}$/i.test(read.path) ? read.path.replace(/\/[^/]+$/, '') : '';
  let asked = false;
  for (const path of [read.path, read.alt, parent].filter(Boolean)) {
    try {
      const d = await api.egnyteFolder(path, { count: 1 });
      return { path: normPath(d?.path || path), webUrl: d?.webUrl || '' };
    } catch (e) {
      if (e?.status === 404 || e?.status === 400) { asked = true; continue; }
      return { path: read.path, unchecked: true };
    }
  }
  return asked ? { path: read.path, missing: true } : { path: read.path, unchecked: true };
}

export function crumbsFor(path) {
  const segs = normPath(path).split('/').filter(Boolean);
  return segs.map((name, i) => ({ name, path: `/${segs.slice(0, i + 1).join('/')}` }));
}

// ── listing cache ────────────────────────────────────────────────────────────
//
// Every Egnyte listing is a live round-trip, and the tree + the contents pane
// ask for the same folders constantly (expand a node, then click it; go back
// up; hover). One shared session cache with a short TTL plus in-flight dedupe
// makes all of that instant after the first fetch, without ever holding a
// listing long enough to feel stale. Mutations (upload, new folder) invalidate
// their folder so the next read is live.
const FOLDER_TTL_MS = 5 * 60 * 1000;
// Under this age a listing is served with NO network at all; past it the cached
// copy still paints instantly while a background refresh trues it up (stale-
// while-revalidate). Native-Egnyte feel: a click never waits on a round-trip
// the cache can answer.
export const FOLDER_FRESH_MS = 30 * 1000;
const FOLDER_CACHE_MAX = 500;
const _folderCache = new Map();      // path -> { t, data }
const _folderInflight = new Map();   // path -> Promise

// ── persistence ──────────────────────────────────────────────────────────────
// The in-memory cache dies with the tab's JS context, so every module open or
// page reload used to start cold - one round-trip per folder all over again.
// Mirror the newest listings into sessionStorage (per-tab, gone on tab close:
// listings are permission-filtered per signed-in user, so they must not outlive
// the tab the way localStorage would) and hydrate on module load. Failures are
// swallowed everywhere: private mode or a full quota just means cold starts.
const PERSIST_KEY = 'egx-folders-v1';
const PERSIST_MAX_ENTRIES = 150;
const PERSIST_MAX_CHARS = 2_500_000;
let _persistTimer = 0;

function _persistSoon() {
  clearTimeout(_persistTimer);
  _persistTimer = setTimeout(() => {
    try {
      const entries = [..._folderCache.entries()]
        .sort((a, b) => b[1].t - a[1].t)
        .slice(0, PERSIST_MAX_ENTRIES);
      let json = JSON.stringify(entries);
      while (json.length > PERSIST_MAX_CHARS && entries.length > 10) {
        entries.length = Math.floor(entries.length / 2);
        json = JSON.stringify(entries);
      }
      sessionStorage.setItem(PERSIST_KEY, json);
    } catch { /* private mode / quota - cold starts, nothing worse */ }
  }, 800);
}

(function _hydrate() {
  try {
    const raw = sessionStorage.getItem(PERSIST_KEY);
    if (!raw) return;
    for (const [key, entry] of JSON.parse(raw)) {
      if (entry && entry.data && typeof entry.t === 'number') _folderCache.set(key, entry);
    }
  } catch { /* corrupt blob - ignore, it rewrites itself */ }
})();

// A cached listing of ANY age, or null - the instant-paint path. `age` lets the
// caller decide whether a background revalidate is worth a request.
export function peekFolder(path) {
  const hit = _folderCache.get(normPath(path));
  return hit ? { data: hit.data, age: Date.now() - hit.t } : null;
}

// Rewrite a cached listing in place (optimistic mutations: a rename/delete/
// create paints before Egnyte confirms). Keeps the entry's timestamp AGED so
// the next SWR read still revalidates against the real listing.
export function mutateFolderCache(path, fn) {
  const key = normPath(path);
  const hit = _folderCache.get(key);
  if (!hit) return;
  const next = fn(hit.data);
  if (next) {
    _folderCache.set(key, { t: Math.min(hit.t, Date.now() - FOLDER_FRESH_MS), data: next });
    _persistSoon();
  }
}

// One page of a listing (Nov 3 - Priyanka/Urmi: the picker died with "Can't
// reach Nexus" on Greens Global's and OSM's Vendors folders). Big enough that
// ordinary folders arrive whole in one answer; a huge one paints its first
// page fast and the browser offers Show More for the rest.
export const FOLDER_PAGE = 400;

export function getFolderCached(path, { force = false, background = false } = {}) {
  const key = normPath(path);
  if (!force) {
    const hit = _folderCache.get(key);
    if (hit && Date.now() - hit.t < FOLDER_TTL_MS) return Promise.resolve(hit.data);
    const inflight = _folderInflight.get(key);
    if (inflight) return inflight;
  }
  // A folder the person asked for holds the warm-ups back until it lands.
  if (!background) {
    _foreground += 1;
    const done = () => { _foreground = Math.max(0, _foreground - 1); _pumpPrefetch(); };
    return _fetchFolder(key).then((d) => { done(); return d; }, (e) => { done(); throw e; });
  }
  return _fetchFolder(key);
}

function _fetchFolder(key) {
  const p = api.egnyteFolder(key, { count: FOLDER_PAGE })
    .then(d => {
      if (_folderCache.size >= FOLDER_CACHE_MAX) _folderCache.delete(_folderCache.keys().next().value);
      _folderCache.set(key, { t: Date.now(), data: d });
      _folderInflight.delete(key);
      _persistSoon();
      return d;
    })
    .catch(err => { _folderInflight.delete(key); throw err; });
  _folderInflight.set(key, p);
  return p;
}

// The next page of a folder whose listing said hasMore, appended into the
// cached listing (deduped by path - an Egnyte that ignored the paging params
// answers page 2 with the same full listing, which lands here as nothing new
// and turns hasMore off). Resolves with the grown listing.
export function fetchMoreFolder(path) {
  const key = normPath(path);
  const hit = _folderCache.get(key);
  const base = hit?.data;
  if (!base?.hasMore) return Promise.resolve(base || null);
  return api.egnyteFolder(key, { count: FOLDER_PAGE, offset: base.nextOffset || 0 })
    .then(page => {
      const seen = new Set([...(base.folders || []), ...(base.files || [])].map(i => normPath(i.path)));
      const newFolders = (page.folders || []).filter(f => !seen.has(normPath(f.path)));
      const newFiles = (page.files || []).filter(f => !seen.has(normPath(f.path)));
      const grown = {
        ...base,
        folders: [...(base.folders || []), ...newFolders],
        files: [...(base.files || []), ...newFiles],
        hasMore: !!page.hasMore && (newFolders.length + newFiles.length > 0),
        nextOffset: page.nextOffset || 0,
      };
      _folderCache.set(key, { t: _folderCache.get(key)?.t ?? Date.now(), data: grown });
      _persistSoon();
      return grown;
    });
}

export function invalidateFolder(path) {
  _folderCache.delete(normPath(path));
  _persistSoon();
}

// Fire-and-forget warm-up - hovering a folder row or tree node fetches its
// listing so the click that follows lands on the cache.
export function prefetchFolder(path) {
  getFolderCached(path).catch(() => {});
}

// The "feels like Egnyte" trick: whenever a listing arrives, quietly fetch the
// listings of the folders it shows, so the next click is already cached.
// Concurrency-capped (Egnyte rate-limits per user) and skipping anything
// cached or in flight, so the queue costs at most one burst per new folder.
//
// 11/18 (Urmi: Browse "works well, then after three / four attempts it again
// works slow"): Egnyte allows a person's key only a few calls a second, and
// every folder opened queued up to 24 (+16 from the tree) warm-ups that were
// never dropped - by the third or fourth click the folder actually asked for
// waited behind dozens of warm-ups for folders already left, and Egnyte
// answered the burst with 429s. Now a new listing REPLACES the waiting
// warm-ups, fewer are warmed, and none starts while a folder the person
// asked for is loading.
const PREFETCH_CONCURRENCY = 2;
const _prefetchQueue = [];
let _prefetchActive = 0;
let _foreground = 0;

function _pumpPrefetch() {
  while (_foreground === 0 && _prefetchActive < PREFETCH_CONCURRENCY && _prefetchQueue.length) {
    const path = _prefetchQueue.shift();
    _prefetchActive += 1;
    getFolderCached(path, { background: true })
      .catch(() => {})
      .finally(() => { _prefetchActive -= 1; _pumpPrefetch(); });
  }
}

/** Test hook: the warm-ups still waiting. */
export function _pendingPrefetch() { return [..._prefetchQueue]; }

export function prefetchChildren(listing, cap = 8) {
  _prefetchQueue.length = 0;
  for (const f of (listing?.folders || []).slice(0, cap)) {
    const key = normPath(f.path);
    const hit = _folderCache.get(key);
    if (hit && Date.now() - hit.t < FOLDER_TTL_MS) continue;
    if (_folderInflight.has(key) || _prefetchQueue.includes(key)) continue;
    _prefetchQueue.push(key);
  }
  _pumpPrefetch();
}

export function parentOf(path) {
  const segs = normPath(path).split('/').filter(Boolean);
  segs.pop();
  return segs.length ? `/${segs.join('/')}` : '';
}

// ── formatting ───────────────────────────────────────────────────────────────

export function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

// Egnyte hands back RFC-1123 strings ("Tue, 21 Jul 2026 09:12:44 GMT") on some
// endpoints and ISO on others, so parse defensively and show nothing rather
// than "Invalid Date" when it is neither.
export function formatWhen(value) {
  // US MM/DD/YYYY, empty string on empty/invalid. Delegates to the canonical
  // formatter; its loose parser still handles the RFC-1123 strings Egnyte sends.
  return usFormatDate(value, '');
}

// ── errors ───────────────────────────────────────────────────────────────────

// One place that turns an api.js error into copy a person can act on. 503 means
// the API key does not exist yet, which is a configuration state and not a
// fault; 403 means the signed-in user may read but not write here.
export function egnyteErrorMessage(err, fallback = 'Something went wrong while talking to Egnyte.') {
  const status = err?.status;
  if (status === 503) return 'Egnyte is not connected yet. An administrator needs to add the Egnyte domain and API token.';
  if (status === 403) return 'You do not have permission for that. Uploading and creating folders needs supervisor access.';
  // A 401 out of /egnyte/* is Egnyte rejecting the stored SERVICE token, not the
  // viewer's Nexus session - api.js already retries a genuine Nexus 401 once
  // with a refreshed token before it ever reaches here. Telling the user to sign
  // in again would send them to fix the one thing that is not broken.
  if (status === 401) return 'Egnyte rejected the connection. The stored API token is invalid or has expired, so an administrator needs to refresh it.';
  if (status === 404) return 'That folder no longer exists in Egnyte.';
  if (status === 413) return 'That file is too large to upload through Nexus. Upload it in Egnyte directly.';
  return err?.message || fallback;
}

export const isNotConnected = (err) => err?.status === 503;

// ── clipboard ────────────────────────────────────────────────────────────────

// Ctrl+V support (CLAUDE.md: every upload widget takes a clipboard paste).
// Deliberately wider than imageFromPaste in InventoryManagement.jsx: this
// surface accepts any file type, because an Egnyte folder holds PDFs, plans and
// spreadsheets, not only photos. A pasted screenshot arrives with no filename,
// so give it one.
export function filesFromPaste(e) {
  const out = [];
  for (const item of e.clipboardData?.items || []) {
    if (item.kind !== 'file') continue;
    const blob = item.getAsFile();
    if (!blob) continue;
    out.push(blob.name
      ? blob
      : new File([blob], `paste-${Date.now()}.${(blob.type.split('/')[1] || 'png')}`, { type: blob.type || 'application/octet-stream' }));
  }
  return out;
}

// ── preview ──────────────────────────────────────────────────────────────────

// MIRRORS the server allowlist in routers/egnyte.py - it decides which viewer to
// offer, the server decides what it will actually serve inline. Keep the two in
// step, and note the client copy is a convenience, never the security boundary:
// a file the server will not serve inline simply falls back to downloading.
//
// HTML and SVG are absent deliberately. Previews render through a blob: URL,
// which inherits the APP's origin, so either one would run as first-party
// script - stored XSS by way of an Egnyte upload.
const PREVIEW_BY_EXT = {
  pdf: 'pdf',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  txt: 'text', log: 'text', csv: 'text', md: 'text', markdown: 'text',
  // Spreadsheets parse CLIENT-side (SheetJS, same dynamic import the item
  // importer uses) and render as a plain table - no server change, and the
  // server's inline allowlist stays untouched because the bytes arrive as a
  // download that the viewer reads programmatically.
  xlsx: 'sheet', xls: 'sheet',
};

// Text is read into memory to render, so cap it. Past this a file is a download,
// not something anyone is reading in a modal.
export const MAX_TEXT_PREVIEW_BYTES = 400 * 1024;

// Spreadsheets are parsed in memory too; a workbook past this is a download.
export const MAX_SHEET_PREVIEW_BYTES = 10 * 1024 * 1024;

export function previewKindFor(name = '') {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return PREVIEW_BY_EXT[ext] || null;
}

export const canPreview = (file) => !!previewKindFor(file?.name);

// Egnyte shortcuts are pointers, not documents - previewing one shows bytes that
// mean nothing. They open in Egnyte instead.
export const isShortcut = (name = '') => name.toLowerCase().endsWith('.egnyte_d');

// Office documents edit in Egnyte's own Office Online integration - the file's
// webUrl (navigate/file/<groupId>) opens straight into Egnyte's viewer with
// Edit one click away, honoring the person's Egnyte permissions.
const OFFICE_APP_BY_EXT = {
  xlsx: 'Excel', xls: 'Excel', xlsm: 'Excel',
  docx: 'Word', doc: 'Word',
  pptx: 'PowerPoint', ppt: 'PowerPoint',
};

export function officeAppFor(name = '') {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return OFFICE_APP_BY_EXT[ext] || null;
}

export async function fetchEgnytePreview(path) {
  const { blob } = await api.egnyteFilePreview(path);
  return blob;
}

// ── download ─────────────────────────────────────────────────────────────────

// Pull the bytes through the API (the browser cannot call Egnyte directly - the
// token lives on the server) and hand them to the browser as a normal download.
export async function downloadEgnyteFile(path, name) {
  const { blob, filename } = await api.egnyteFile(path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name || filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke on the next tick - revoking synchronously cancels the download in
  // Safari before it starts.
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
