// The screen lock on a shared computer (Neil, 01/01/2027; the rules are in
// backend/screen_lock.py, the design https://claude.ai/artifact/KAo8RqVmphMZrRooUw5uB5).
//
// This file decides WHEN and keeps every tab of the browser together; the
// screen itself is components/lock/ScreenLock.jsx. The server holds the lock:
// what is here only covers the page, asks the server to lock, and opens when
// the server said the PIN was right.
//
// - A COMPUTER only (lib/computer.js), signed in through the session cookie,
//   with a PIN set. Anywhere else nothing here listens, times or draws.
// - Away = no mouse, key, scroll or touch in ANY Nexus tab of this browser for
//   the time in Settings. A video playing and a meeting being recorded count as
//   being here. The first move after a long gap is what locks a laptop that
//   slept: it must not read as "here".
// - Two things are kept in this browser: when somebody was last here, and that
//   it is locked (so a reload, and one with no signal, opens on the lock).
import { useSyncExternalStore } from 'react';
import { api } from '../api';
import { isComputer } from './computer';
import { armGate, holdRequests, releaseRequests } from './lockGate';
import { PREVIEW_HOST } from './previewSignIn';

const LAST = 'nexus:last-here';
const FLAG = 'nexus:locked';
const ASKED = 'nexus:pin-asked';
const TICK_MS = 15_000;
const STAMP_MS = 5_000;          // how often "still here" is written for the other tabs
const SAVE_MS = 1_200;           // Lock Now: a save being typed gets out first
const RETRY_MS = 5_000;
const POLL_MS = 60_000;

let state = { usable: false, server: null, me: null, covered: false, why: '', setup: null };
const subs = new Set();
const set = (patch) => { state = { ...state, ...patch }; subs.forEach((f) => f()); };
export const lockState = () => state;
export const useScreenLock = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, lockState, lockState);

const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* storage blocked */ } };
const mine = () => (state.me?.email || '').toLowerCase();
const flagged = () => { try { return !!mine() && JSON.parse(read(FLAG) || 'null')?.email === mine(); } catch { return false; } };

// ── being here ──────────────────────────────────────────────────────────────
let last = Date.now();
let stamped = 0;
const holds = new Set();
/** Something that means the person is here without touching anything (a meeting
 *  being recorded). Returns the way to let go. */
export function keepOpen() {
  const k = {};
  holds.add(k);
  return () => { if (holds.delete(k)) here(); };
}
const lastHere = () => Math.max(last, Number(read(LAST)) || 0);
const limitMs = () => (state.server?.minutes || 60) * 60_000;
const canLock = () => state.usable && !!state.server?.pinSet && !state.covered;
const watching = () => holds.size > 0 || [...document.querySelectorAll('video, audio')].some((m) => !m.paused && !m.ended && !m.loop && !m.srcObject);

function stamp(now = Date.now()) {
  last = now;
  if (now - stamped > STAMP_MS) { stamped = now; write(LAST, String(now)); }
}
function here() {
  if (state.covered) return;
  if (canLock() && Date.now() - lastHere() >= limitMs()) { lockNow('away'); return; }
  stamp();
}
function check() {
  if (!canLock()) return;
  if (watching()) { stamp(); return; }
  if (Date.now() - lastHere() >= limitMs()) lockNow('away');
}

// ── locking ─────────────────────────────────────────────────────────────────
let shut = Promise.resolve();    // settles once the server holds the lock
let poll = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cover(why) {
  if (state.covered) return false;
  set({ covered: true, why, setup: null });
  write(FLAG, JSON.stringify({ email: mine() }));
  clearInterval(poll);
  poll = setInterval(refresh, POLL_MS);
  return true;
}
async function refresh() {
  if (!state.covered || document.visibilityState === 'hidden') return;
  try { const s = await api.screenLock(); if (state.covered && s?.locked) set({ server: s }); } catch { /* the next one says */ }
}
function uncover() {
  write(FLAG, null);
  clearInterval(poll);
  stamped = 0;
  stamp();
  releaseRequests();
  if (state.covered) set({ covered: false, why: '', server: { ...state.server, locked: false } });
}
async function askServer(wait) {
  if (wait) await sleep(wait);
  holdRequests();
  while (state.covered) {
    try { set({ server: await api.screenLockNow() }); return; } catch (e) {
      // The server will not lock this browser (turned off, no PIN any more): open again.
      if (e?.status === 409) { uncover(); api.screenLock().then((s) => set({ server: s })).catch(() => {}); return; }
      await sleep(RETRY_MS);      // no signal: covered here, and told as soon as there is one
    }
  }
}
/** why: 'away' | 'now' (Lock Now). */
export function lockNow(why = 'now') {
  if (!canLock()) return;
  if (cover(why)) shut = askServer(why === 'now' ? SAVE_MS : 0);
}

/** Resolves when the PIN was right; throws the server's refusal. */
export async function tryPin(pin) {
  if (!state.server?.locked) await Promise.race([shut, sleep(8_000)]);
  try { await api.screenUnlock(pin); } catch (e) {
    if (e?.detail?.code !== 'not_locked' || !state.covered) throw e;
    await askServer(0);           // covered here, open there: lock it, then ask again
    if (state.covered) await api.screenUnlock(pin);
  }
}
/** The screen has played its part: the page comes back. */
export const openUp = () => { uncover(); waiters.splice(0).forEach((f) => f()); };
const waiters = [];
/** For the boot: resolves at once, or when the lock is opened. */
export const whenOpen = () => (state.covered ? new Promise((r) => { waiters.push(r); }) : Promise.resolve());

// ── the PIN ─────────────────────────────────────────────────────────────────
/** why: 'ask' (offered), 'first', 'change', 'reset' (signed in because it was lost). */
export function openPinSetup(why) { if (state.usable && !state.covered) set({ setup: why }); }
export function closePinSetup(server) { set({ setup: null, ...(server ? { server } : {}) }); }
export const setLockServer = (server) => set({ server });
const today = () => new Date().toDateString();
/** Once the app's shell is up: a lost PIN is replaced now, a missing one is
 *  offered once a day, and never over something the person is doing. */
export function offerPin() {
  if (!state.usable || state.covered || state.setup) return;
  if (state.server?.resetPin) { set({ setup: 'reset', server: { ...state.server, resetPin: null, wrongTries: state.server.resetPin.wrongTries } }); return; }
  if (state.server?.pinSet || read(ASKED) === today()) return;
  const busy = document.querySelector('.modal-overlay, .nx-overlay, [role="dialog"], [aria-modal="true"]')
    || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable
    || document.visibilityState === 'hidden';
  if (busy) return;
  write(ASKED, today());
  set({ setup: 'ask' });
}

// ── starting ────────────────────────────────────────────────────────────────
const MOVES = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'scroll', 'touchstart'];
let ears = null;                 // everything listened to, let go together
function listen() {
  if (ears) return;
  ears = new AbortController();
  const { signal } = ears;
  MOVES.forEach((m) => window.addEventListener(m, here, { capture: true, passive: true, signal }));
  document.addEventListener('visibilitychange', check, { signal });
  window.addEventListener('focus', check, { signal });
  window.addEventListener('pageshow', check, { signal });
  const tick = setInterval(() => { check(); hearFrames(); }, TICK_MS);
  signal.addEventListener('abort', () => clearInterval(tick));
  window.addEventListener('storage', (e) => {
    if (e.key !== FLAG) return;
    if (e.newValue && flagged()) { if (cover('other')) shut = askServer(0); } else if (!e.newValue && state.covered) openUp();
  }, { signal });
}
// Typing inside one of our own frames (the PDF editor) never reaches this
// window: the frame is listened to as well. Another site's frame cannot be.
const heard = new WeakSet();
function hearFrames() {
  const f = document.activeElement;
  if (f?.tagName !== 'IFRAME' || !document.hasFocus()) return;
  try {
    const w = f.contentWindow;
    if (!w?.document || heard.has(w)) return;
    heard.add(w);
    MOVES.forEach((m) => w.addEventListener(m, here, { capture: true, passive: true }));
    stamp();
  } catch { /* another site's page */ }
}

/** Once per page, from main.jsx, before the app is drawn. `me` = /auth/me. */
export function startScreenLock(me) {
  const server = me?.screenLock || null;
  state = { ...state, me: { email: me?.email || '', name: me?.name || '' }, server };
  const computer = isComputer() && !PREVIEW_HOST;
  // No signal: nobody can check a PIN, and a locked browser stays locked.
  if (me?.offline) { if (computer && flagged()) { armGate(); state = { ...state, usable: true }; cover('other'); shut = askServer(0); listen(); } return state; }
  if (!server) return state;
  state = { ...state, usable: computer && !!server.on };
  window.addEventListener('nexus:screen-locked', () => { if (cover('other')) { shut = Promise.resolve(); refresh(); } });
  if (server.locked) { armGate(); holdRequests(); cover('other'); listen(); return state; }
  if (!state.usable) { write(FLAG, null); return state; }
  armGate();
  listen();
  const before = Number(read(LAST)) || 0;
  const gone = before && Date.now() - before >= limitMs() && !server.justSignedIn;
  if (server.pinSet && (gone || flagged()) && !server.resetPin) { cover('away'); shut = askServer(0); } else { write(FLAG, null); stamp(); }
  return state;
}
export function _resetScreenLock() { state = { usable: false, server: null, me: null, covered: false, why: '', setup: null }; last = Date.now(); stamped = 0; holds.clear(); clearInterval(poll); waiters.length = 0; shut = Promise.resolve(); ears?.abort(); ears = null; }
