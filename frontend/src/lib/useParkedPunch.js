// The punch saved on this phone and not sent yet, for whoever draws it (the
// Home tile, the clock chip, the Time Clock page) and for the one place that
// keeps trying (useParkedRetry, mounted app-wide by TimeclockWidget).
//
// Retrying used to live on the Time Clock page alone (01/01/2027): a punch saved
// from Home sat on the phone until the app was restarted, while the person was
// told it would record when the connection returned. Now one retry runs on
// every screen, for the punch and for the day messages beside it
// (lib/bodQueue.js): at once, when the phone is back online, when the app
// comes back to the front, and every 4 s to a minute in between.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { parkedPunch, replayPending, subscribeParked } from './punchQueue';
import { bodsWaiting, replayPendingBods, BOD_PARKED_EVENT } from './bodQueue';

let shown = null, shownKey = '';
function snapshot() {
  const p = parkedPunch();
  const key = p ? JSON.stringify(p) : '';
  if (key !== shownKey) { shownKey = key; shown = p; }
  return shown;
}
function subscribe(fn) {
  const off = subscribeParked(fn);
  window.addEventListener('storage', fn);      // another tab kept or sent it
  return () => { off(); window.removeEventListener('storage', fn); };
}

/** { kind, at, ... } of the saved punch, or null. */
export const useParkedPunch = () => useSyncExternalStore(subscribe, snapshot, () => null);

// What became of a saved punch: a screen that says it in its own words (the
// Time Clock page) listens and marks it `told`; otherwise the app-wide clock does.
export const SETTLED_EVENT = 'nexus:parked-punch-settled';
/** Say what became of a saved punch, once, whoever landed it. */
export function settleParked(r, tell) {
  if (!r.told) window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: r }));
  const told = r.told;
  r.told = true;
  window.dispatchEvent(new CustomEvent('nexus:timeclock-changed'));
  if (!told) tell?.(r);
}
const FIRST_MS = 4000;
const MAX_MS = 60000;

/** Keep trying while anything is saved. `onSettled(result)` gets each finished
 *  replay nobody has told the person about yet. */
export function useParkedRetry(onSettled) {
  const cb = useRef(onSettled);
  useEffect(() => { cb.current = onSettled; });
  useEffect(() => {
    let stop = false, delay = FIRST_MS, timer = 0, running = false;
    const owed = () => !!parkedPunch() || bodsWaiting();
    const plan = (ms) => { clearTimeout(timer); if (!stop) timer = setTimeout(attempt, ms); };
    async function attempt() {
      if (stop || running || !owed()) return;
      running = true;
      try {
        // The punch takes its day message along (replayPending); the messages
        // go by themselves when no punch is waiting.
        if (parkedPunch()) {
          const r = await replayPending();
          if (r) settleParked(r, cb.current);
        } else await replayPendingBods();
      } catch { /* the next try */ } finally { running = false; }
      if (!owed()) { delay = FIRST_MS; return; }
      plan(delay);
      delay = Math.min(delay * 2, MAX_MS);
    }
    const soon = () => { delay = FIRST_MS; if (owed()) plan(300); };
    const shownAgain = () => { if (document.visibilityState === 'visible') soon(); };
    // Kept just now (a send that found no signal): start counting, not at once.
    const kept = () => { if (!running && owed()) { delay = FIRST_MS; plan(FIRST_MS); } };
    const off = subscribeParked(kept);
    window.addEventListener(BOD_PARKED_EVENT, kept);
    attempt();
    window.addEventListener('online', soon);
    window.addEventListener('pageshow', soon);
    window.addEventListener('focus', shownAgain);
    document.addEventListener('visibilitychange', shownAgain);
    return () => {
      stop = true; clearTimeout(timer); off();
      window.removeEventListener(BOD_PARKED_EVENT, kept);
      window.removeEventListener('online', soon);
      window.removeEventListener('pageshow', soon);
      window.removeEventListener('focus', shownAgain);
      document.removeEventListener('visibilitychange', shownAgain);
    };
  }, []);
}
