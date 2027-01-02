// What a locked browser's requests do: wait. (The screen lock, 01/01/2027,
// lib/screenLock.js; the server refuses them with a 423 meanwhile.)
//
// A screen left open keeps asking the server for things. Under the lock those
// requests are not sent: they wait, and go the moment it opens, so no screen
// behind it ends up saying "Could not load" and a save that was on its way is
// not lost. The same GET asked for again and again by a poll waits ONCE.
// Nothing waits until a lock screen is there to open it (arm): a public page
// gets the plain refusal.
//
// A night of waiting must not become a flood: a beat a screen repeats (who is
// looking at this note, "still editing") keeps only its latest, and what is left
// goes a few at a time - what a person saved first, then what the screens read.
let armed = false;
let held = null;                 // { promise, open } while locked
const asked = new Map();         // GET path -> the one answer everybody waiting gets
const beats = new Map();         // a beat's path -> its one place in the line
const BEAT = /\/(presence|ping|heartbeat|beat|typing|seen|read)(\?|$)/;
const AT_ONCE = 6;
const GAP_MS = 120;

// The same list as backend/screen_lock.py OPEN_PATHS.
const OPEN = ['/screen-lock', '/auth/me', '/auth/logout', '/timeclock/screenshot', '/timeclock/location-trail/ping'];
const passes = (path) => OPEN.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`));

export function armGate() { armed = true; }
export function disarmGate() { releaseRequests(); armed = false; }
export function holdRequests() { if (!held && armed) held = []; }
export function releaseRequests() {
  const line = held;
  held = null;
  asked.clear(); beats.clear();
  if (!line?.length) return;
  line.sort((a, b) => a.read - b.read);           // saves before reads; otherwise as they came
  // Two saves to one record go one after the other: the later one must land last.
  const before = new Map();
  const go = (w) => {
    if (w.read) { w.go(); return; }
    const first = before.get(w.path);
    before.set(w.path, w.answer.catch(() => {}));
    if (first) first.then(w.go); else w.go();
  };
  const next = () => { line.splice(0, AT_ONCE).forEach(go); if (line.length) setTimeout(next, GAP_MS); };
  next();
}
export const waits = (path) => !!held && !passes(path);

/** Runs `send` once the lock is open. A read shares its answer with every other
 *  read of the same path; a beat takes the place of the one before it. */
export function afterOpen(path, send, { read = true } = {}) {
  const first = read && asked.get(path);
  if (first) return first.then((v) => (v && typeof v === 'object' && typeof structuredClone === 'function' ? structuredClone(v) : v));
  const beat = !read && BEAT.test(path) ? path : null;
  const old = beat && beats.get(beat);
  if (old) { old.send = send; return old.answer; }
  const w = { path, read: read ? 1 : 0, send };
  w.answer = new Promise((resolve, reject) => { w.go = () => { Promise.resolve().then(() => w.send()).then(resolve, reject); }; });
  held.push(w);
  if (read) asked.set(path, w.answer);
  if (beat) beats.set(beat, w);
  return w.answer;
}

/** A 423 from the lock itself (another tab locked, or the server did): the
 *  lock screen comes up and the request waits like the rest. */
export async function isLockAnswer(res, path) {
  if (res.status !== 423 || !armed || passes(path)) return false;      // a refusal of the lock's own routes is an answer
  try { return (await res.clone().json())?.detail?.code === 'screen_locked'; } catch { return false; }
}
export function lockedByServer() {
  holdRequests();
  window.dispatchEvent(new CustomEvent('nexus:screen-locked'));
}
export function _resetGate() { armed = false; held = null; asked.clear(); beats.clear(); }
