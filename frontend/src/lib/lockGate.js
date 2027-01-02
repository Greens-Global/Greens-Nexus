// What a locked browser's requests do: wait. (The screen lock, 01/01/2027,
// lib/screenLock.js; the server refuses them with a 423 meanwhile.)
//
// A screen left open keeps asking the server for things. Under the lock those
// requests are not sent: they wait, and go the moment it opens, so no screen
// behind it ends up saying "Could not load" and a save that was on its way is
// not lost. The same GET asked for again and again by a poll waits ONCE.
// Nothing waits until a lock screen is there to open it (arm): a public page
// gets the plain refusal.
let armed = false;
let held = null;                 // { promise, open } while locked
const asked = new Map();         // GET path -> the one answer everybody waiting gets

// The same list as backend/screen_lock.py OPEN_PATHS.
const OPEN = ['/screen-lock', '/auth/me', '/auth/logout', '/timeclock/screenshot', '/timeclock/location-trail/ping'];
const passes = (path) => OPEN.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`));

export function armGate() { armed = true; }
export function holdRequests() {
  if (held || !armed) return;
  let open;
  held = { promise: new Promise((r) => { open = r; }) };
  held.open = open;
}
export function releaseRequests() {
  const h = held;
  held = null;
  asked.clear();
  h?.open();
}
export const waits = (path) => !!held && !passes(path);

/** Runs `send` once the lock is open. `key` (a GET's path) shares one answer. */
export function afterOpen(key, send) {
  const go = () => held.promise.then(send);
  if (!key) return go();
  const first = asked.get(key);
  if (first) return first.then((v) => (v && typeof v === 'object' && typeof structuredClone === 'function' ? structuredClone(v) : v));
  const p = go();
  asked.set(key, p);
  return p;
}

/** A 423 from the lock itself (another tab locked, or the server did): the
 *  lock screen comes up and the request waits like the rest. */
export async function isLockAnswer(res) {
  if (res.status !== 423 || !armed) return false;
  try { return (await res.clone().json())?.detail?.code === 'screen_locked'; } catch { return false; }
}
export function lockedByServer() {
  holdRequests();
  window.dispatchEvent(new CustomEvent('nexus:screen-locked'));
}
export function _resetGate() { armed = false; held = null; asked.clear(); }
