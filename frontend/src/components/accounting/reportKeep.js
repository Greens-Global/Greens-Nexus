import { identityKey } from '../../lib/offline/identity';

// The reports this person opened a moment ago (Visesh, 12/28/2026: "super
// snappy"): coming back to one shows it at once while it is read again. In
// this tab's memory only - never saved in the browser - and only ever for the
// person, and the Act As session, it was read for.
const MAX = 20;
const MAX_AGE_MS = 30 * 60 * 1000;      // one Intacct sync
let owner = '';
const kept = new Map();

function mine() {
  const who = identityKey();
  if (who !== owner) { kept.clear(); owner = who; }
  return !!who;
}

export function keptReport(key) {
  if (!mine()) return null;
  const hit = kept.get(key);
  if (!hit || Date.now() - hit.at > MAX_AGE_MS) { kept.delete(key); return null; }
  return hit.result;
}

/** `who` is identityKey() from when the read started: an answer that lands after a switch is not kept. */
export function keepReport(key, result, who) {
  if (!mine() || who !== owner || !result) return;
  kept.delete(key);
  kept.set(key, { at: Date.now(), result });
  while (kept.size > MAX) kept.delete(kept.keys().next().value);
}
