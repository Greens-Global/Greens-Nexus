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
import { armGate, disarmGate, holdRequests, releaseRequests } from './lockGate';
import { PREVIEW_HOST } from './previewSignIn';

const LAST = 'nexus:last-here';
const FLAG = 'nexus:locked';
const ASKED = 'nexus:pin-asked';
const TICK_MS = 15_000;
const STAMP_MS = 5_000;          // how often "still here" is written for the other tabs
const SAVE_MS = 1_200;           // Lock Now: a save being typed gets out first
const RETRY_MS = 5_000;
const POLL_MS = 60_000;

const CHANGED = 'nexus:lock-changed';   // a PIN set or a time picked in one tab: the others read it again
let computer = false;
let state = { usable: false, server: null, me: null, covered: false, why: '', setup: null };
const subs = new Set();
const set = (patch) => {
  state = { ...state, ...patch };
  state.usable = computer && !!state.server?.on;
  subs.forEach((f) => f());
};
export const lockState = () => state;
export const onLockComputer = () => computer;
export const useScreenLock = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, lockState, lockState);

const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* storage blocked */ } };
const mine = () => (state.me?.email || '').toLowerCase();
// Is the session still this page's person's? Somebody else may have signed in
// from the lock in another tab: their PIN must never open this page.
const theirs = (s) => !!s?.who && !!mine() && s.who.toLowerCase() !== mine();
const startOver = () => { window.location.replace('/'); return new Promise(() => {}); };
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

let chan = null;                 // the same word to the other tabs where storage is blocked
function stamp(now = Date.now()) {
  last = now;
  if (now - stamped > STAMP_MS) { stamped = now; write(LAST, String(now)); chan?.postMessage(now); }
}
function here() {
  if (state.covered) return;
  if (canLock() && Date.now() - lastHere() >= limitMs()) { lockNow('away'); return; }
  stamp();
}
let beat = 0;
function check() {
  if (!canLock()) return;
  if (watching()) {
    stamp();
    // The server keeps the hour too, and a hidden tab asks it for nothing.
    if (Date.now() - beat > 4 * 60_000) { beat = Date.now(); api.screenLockReady().catch(() => {}); }
    return;
  }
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
  // The browser draws these above everything, the lock included.
  try { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); } catch { /* not offered */ }
  try { if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {}); } catch { /* not offered */ }
  window.dispatchEvent(new CustomEvent('nexus:covered'));        // a window of its own (Live View) closes
  clearInterval(poll);
  poll = setInterval(() => refresh(), POLL_MS);
  return true;
}
/** Ask again who is signed in and whether it is still locked. `told`: the cover
 *  came from the server's own refusal, so its "open" is the answer too. */
async function refresh(always = false, told = false) {
  if (!state.covered || (!always && document.visibilityState === 'hidden')) return;
  let s;
  try { s = await api.screenLock(); } catch { return; }          // the next one says
  if (!state.covered) return;
  if (theirs(s)) { startOver(); return; }
  if (s?.locked) set({ server: s });
  else if (s && (told || !flagged())) openUp();                            // opened in another tab, and the word was missed
}
function uncover() {
  write(FLAG, null);
  clearInterval(poll);
  stamped = 0;
  stamp();
  releaseRequests();
  if (state.covered) set({ covered: false, why: '', server: { ...state.server, locked: false } });
  waiters.splice(0).forEach((f) => f());                         // the boot, waiting to draw the app
}
async function askServer(wait) {
  if (wait) await sleep(wait);
  holdRequests();
  while (state.covered) {
    try {
      const s = await api.screenLockNow();
      if (theirs(s)) { await startOver(); return; }
      set({ server: s });
      return;
    } catch (e) {
      // The server will not lock this browser (turned off, no PIN any more): open again - for the same person.
      if (e?.status === 409) {
        const s = await api.screenLock().catch(() => null);
        if (!s) { await sleep(RETRY_MS); continue; }
        if (theirs(s)) { await startOver(); return; }
        uncover();
        set({ server: s });
        return;
      }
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
  const ask = async () => { if (theirs(await api.screenUnlock(pin))) await startOver(); };
  try { await ask(); } catch (e) {
    if (e?.detail?.code !== 'not_locked' || !state.covered) throw e;
    await askServer(0);           // covered here, open there: lock it, then ask again
    if (state.covered) await ask();
  }
}
/** The screen has played its part: the page comes back. */
export const openUp = () => uncover();
/** The lock could not be drawn: the app opens, and the server's own lock holds. */
export function giveUpScreen() { ears?.abort(); ears = null; computer = false; uncover(); set({ setup: null }); disarmGate(); }
const waiters = [];
/** For the boot: resolves at once, or when the lock is opened. */
export const whenOpen = () => (state.covered ? new Promise((r) => { waiters.push(r); }) : Promise.resolve());

// ── the PIN ─────────────────────────────────────────────────────────────────
/** why: 'ask' (offered), 'first', 'change', 'reset' (signed in because it was lost). */
export function openPinSetup(why) { if (state.usable && !state.covered) set({ setup: why }); }
export function closePinSetup() { set({ setup: null }); }
export function setLockServer(server) { set({ server }); write(CHANGED, String(Date.now())); sayComputer(); }
/** Once per session, and only for someone with a PIN: this browser is a
 *  computer, so the server keeps the hour when no page is open. */
function sayComputer() {
  if (!state.usable || !state.server?.pinSet || state.server.ready) return;
  state.server = { ...state.server, ready: true };
  api.screenLockReady().catch(() => {});
}
const today = () => new Date().toDateString();
/** Once the app's shell is up: a lost PIN is replaced now, a missing one is
 *  offered once a day, and never over something the person is doing. */
export function offerPin() {
  if (!state.usable || state.covered || state.setup) return;
  if (state.server?.resetPin) { set({ setup: 'reset', server: { ...state.server, resetPin: null, wrongTries: state.server.resetPin.wrongTries } }); return; }
  if (state.server?.pinSet || read(ASKED) === today()) return;
  const busy = document.querySelector('.modal-overlay, .nx-overlay, [role="dialog"], [aria-modal="true"]')
    || /^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable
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
  document.addEventListener('visibilitychange', () => { check(); refresh(); }, { signal });
  window.addEventListener('focus', check, { signal });
  window.addEventListener('pageshow', (e) => { check(); if (e.persisted) refresh(); }, { signal });
  const tick = setInterval(() => { check(); hearFrames(); }, TICK_MS);
  try { chan = new BroadcastChannel('nexus-lock'); chan.onmessage = (e) => { last = Math.max(last, Number(e.data) || 0); }; } catch { chan = null; }
  signal.addEventListener('abort', () => { clearInterval(tick); chan?.close(); chan = null; });
  window.addEventListener('storage', (e) => {
    if (e.key === CHANGED) { reread(); return; }
    if (e.key === null) { refresh(true); return; }                   // everything wiped: somebody signed out, or in
    if (e.key !== FLAG) return;
    if (e.newValue && flagged()) { if (canLock() && cover('other')) shut = askServer(0); } else if (!e.newValue) refresh(true);
  }, { signal });
  window.addEventListener('online', () => { if (!state.server) reread(); }, { signal });   // opened with no signal
}
async function reread() {
  try { const s = await api.screenLock(); if (theirs(s)) startOver(); else if (!state.covered) { set({ server: s }); sayComputer(); } } catch { /* as it was */ }
}
// Typing inside one of our own frames (the PDF editor) never reaches this
// window: the frame is listened to as well. Another site's frame cannot be.
const heard = new WeakSet();
function hearFrames() {
  const f = document.activeElement;
  if (f?.tagName !== 'IFRAME' || !document.hasFocus()) return;
  try {
    const d = f.contentWindow?.document;             // a new one each time the frame loads
    if (!d || heard.has(d)) return;
    heard.add(d);
    MOVES.forEach((m) => d.addEventListener(m, here, { capture: true, passive: true }));
    stamp();
  } catch { /* another site's page */ }
}

/** Once per page, from main.jsx, before the app is drawn. `me` = /auth/me. */
export function startScreenLock(me) {
  const server = me?.screenLock || null;
  computer = isComputer() && !PREVIEW_HOST && (!!server || !!me?.offline || me?.mode === 'session');
  state = { ...state, me: { email: me?.email || '', name: me?.name || '' }, server, usable: computer && !!server?.on };
  if (!computer && !server?.locked) { write(FLAG, null); return state; }        // a phone, a tablet, no session: nothing starts
  // Every tab on a computer listens, lock on or not: another tab of this
  // browser may be the one that locks, and must know somebody is here.
  armGate();
  listen();
  window.addEventListener('nexus:screen-locked', () => { if (cover('other')) { shut = Promise.resolve(); refresh(true, true); } }, { signal: ears.signal });
  // No signal: nobody can check a PIN, and a locked browser stays locked.
  // The same when the server could not read the lock just now: it is asked again.
  if (!server) { if (flagged()) { cover('other'); shut = askServer(0); } else if (!me.offline) reread(); return state; }
  if (server.locked) { holdRequests(); cover('other'); return state; }
  if (!state.usable) { write(FLAG, null); return state; }
  const before = Number(read(LAST)) || 0;
  const gone = before && Date.now() - before >= limitMs() && !server.justSignedIn;
  if (server.pinSet && (gone || flagged()) && !server.resetPin) { cover('away'); shut = askServer(0); } else { write(FLAG, null); stamp(); sayComputer(); }
  return state;
}
export function _resetScreenLock() { computer = false; state = { usable: false, server: null, me: null, covered: false, why: '', setup: null }; last = Date.now(); stamped = 0; holds.clear(); clearInterval(poll); waiters.length = 0; shut = Promise.resolve(); ears?.abort(); ears = null; }
