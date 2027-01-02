import { api } from '../api';
import { replayPendingBods } from './bodQueue';
import { punchCostCodeFields } from './punchCostCode';
import { formatDate, formatTime } from './datetime';
import { NEXT_ALLOWED } from './useTimeStatus';
import { identityKey } from './offline/identity';

// ── A punch must never be lost ────────────────────────────────────────────────
// The day-message gate posts to Teams BEFORE the punch (BodModal.send() ->
// onSent -> actualPunch), and that Teams post is delivered SERVER-side with its
// own retry queue - so the durable half ran first and the fragile half second.
// api.js deliberately never retries a mutation, so a single blip on a phone left
// the employee looking at a Teams message saying they were back from lunch while
// Nexus had no punch at all (Beth, Aug 29: `time_bod` break_end recorded and
// sent at 20:31:53, no punch until she redid it from her desktop at 20:37).
//
// This module closes that gap in three steps:
//   1. RETRY the punch POST. Safe for this endpoint specifically - the server's
//      state machine only accepts a kind that is currently allowed and rejects an
//      identical punch within 60s, so a re-send can land at most once. A 409 is
//      therefore evidence our earlier attempt DID commit; we confirm against
//      /status before calling it a success.
//   2. If it still fails, PARK it along with the time it was meant for.
//   3. REPLAY it on the next load, at the RIGHT time either way: inside the
//      server's 15-minute clicked_at window as a normal punch, and after that as
//      a flagged offline backfill (within 24 hours - older needs a punch fix request).
//
// A punch the server REFUSED is never parked. That one is not lost, it is wrong,
// and replaying it later would only make it wrong later.
//
// A 401 is not a refusal (Miranda, Oct 19 and 26: no punch, no BOD). The
// sign-in expired while the tab sat open, so api.js sends the whole page to
// sign in - and the punch went with it. Now the punch is HELD on the device
// from the moment it is committed (holdPunch, before the location wait), a
// 401 keeps it parked, and the replay after sign-in lands it at the pressed time.
//
// A phone locked right after the press freezes this page mid-flight and carries
// on hours later (01/01/2027: out at 3:30 PM, recorded at 8:00 PM when the app
// was next opened). Every punch now sends the moment it was pressed, and its
// age is checked before each try: past the server's window it is never sent as
// an ordinary punch - which would be stamped with the time it arrives - but
// goes the way a parked one does, at its own time.

const KEY = 'nexus:pendingPunch';
// A parked punch is its owner's (the account, and the Act As session when one
// is on): on a shared tablet the next person never sends it as their own.
const slot = () => { const who = identityKey(); return who ? `${KEY}:${who}` : KEY; };
const ATTEMPTS = 3;
// The server honors clicked_at up to 15 minutes back; stay comfortably inside it.
const CLICKED_AT_WINDOW_SEC = 14 * 60;

// The punch endpoint's own wire format: 'YYYY-MM-DDTHH:MM:SS', UTC, no suffix.
export const utcStamp = (d = new Date()) => d.toISOString().slice(0, 19);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// One slot, not a queue: while a punch is parked the server's state is still the
// one BEFORE it, so the only punch the employee can make next is that same one -
// which is the retry. A second parked punch can't arise. (The plain key is where
// an older build kept it.)
export function readPending() {
  try {
    const raw = localStorage.getItem(slot()) || localStorage.getItem(KEY);
    const p = raw ? JSON.parse(raw) : null;
    return p && p.kind && p.at ? p : null;
  } catch { return null; }
}
export function clearPending() {
  try { localStorage.removeItem(slot()); localStorage.removeItem(KEY); } catch { /* private mode - nothing to clear */ }
  changed();
}
function writePending(entry) {
  try { localStorage.setItem(slot(), JSON.stringify(entry)); } catch { return false; }   // storage full/blocked: the caller still surfaces the failure
  changed();
  return true;
}
// Whoever draws or retries a saved punch (lib/useParkedPunch.js) hears when one
// is kept, sent or given up.
const watchers = new Set();
export function subscribeParked(fn) { watchers.add(fn); return () => watchers.delete(fn); }
function changed() { watchers.forEach((fn) => { try { fn(); } catch { /* a surface that went away */ } }); }

// A network error carries no status; a 5xx may or may not have committed. Both
// are "unknown", which is what makes a retry worth attempting. A 4xx is a real
// answer from the server and must be shown to the person as-is.
// A 401 (signed out) is unknown too: the server never looked at the punch.
const isUnknownOutcome = (e) => !e?.status || e.status === 401 || e.status >= 500;

const msOf = (at) => Date.parse(`${String(at || '').slice(0, 19)}Z`);
// The server stamps a punch with its own clock when it cannot credit ours, so
// the same punch may read a little earlier than the press.
const SAME_PUNCH_MS = 2 * 60 * 1000;
// Pressed too long ago for the server to credit it as an ordinary punch.
const tooOld = (at) => Date.now() - msOf(at) > CLICKED_AT_WINDOW_SEC * 1000;
const MAX_SHIFT_MS = 16 * 3600 * 1000;   // the server's 16-hour pairing guard (staleOpenShift)

// How far this device's clock runs ahead of the server's (0 when it does not, or
// the server did not say): a press from "the future" is stamped with the server's time.
const aheadMs = (status) => Math.max(0, Date.now() - (msOf(status?.nowUtc) || Date.now()));

// Did the punch actually land? Asked whenever the outcome is ambiguous, so we
// never park (and later replay) a punch that already committed. Only THIS
// punch counts: yesterday's clock-in that was never closed is an `in` too.
async function landedPunch(kind, pressedAt) {
  try {
    const s = await api.timeStatus();
    return s?.lastPunch?.kind === kind && msOf(s.lastPunch.at) >= msOf(pressedAt) - aheadMs(s) - SAME_PUNCH_MS ? s : null;
  } catch { return null; }
}

// Where a parked punch stands against the punches on record. `recorded`: it is
// there, or was redone after it (on another device). `fits`: it follows the
// punch before it, so it can still go in at its own time. `late`: something was
// punched after it, so it is not simply the next punch.
function placeOf(p, status) {
  const all = [...Object.values(status.days || {}).flatMap((d) => d?.punches || []), ...(status.lastPunch ? [status.lastPunch] : [])]
    .filter((x) => x.at).sort((a, b) => msOf(a.at) - msOf(b.at));
  const at = msOf(p.at);
  const onServer = at - aheadMs(status);
  const after = all.find((x) => msOf(x.at) > at);
  const before = all.filter((x) => msOf(x.at) <= at).pop();
  return {
    recorded: after?.kind === p.kind || all.some((x) => x.kind === p.kind && [at, onServer].some((t) => Math.abs(msOf(x.at) - t) <= SAME_PUNCH_MS)),
    // A break start with something after it has nobody left to end it.
    fits: !!before && !(after && p.kind === 'break_start') && (NEXT_ALLOWED[before.kind] || []).includes(p.kind) && (p.kind === 'in' || at - msOf(before.at) <= MAX_SHIFT_MS),
    late: !!after,
  };
}

/**
 * Record a punch, durably.
 * Returns { ok: true, punch, allowed, recovered? }
 *      or { ok: false, error, unreachable?, queued? } - unreachable means the
 *      server never gave an answer, queued means it is parked for replay.
 * `clickedAt` is the moment the button was pressed (holdPunch hands it over);
 * it always goes along, so a slow send is still stamped with the press.
 */
export async function punchDurable({ kind, tzOffsetMin, clickedAt = '', pos = null, extra = null, locationOff = false }) {
  const pressedAt = clickedAt || utcStamp();
  const body = {
    kind, ...(pos || {}), tz_offset_min: tzOffsetMin,
    ...(!pos && locationOff ? { location_off: true } : {}),   // shows Location Off, not No Location
    clicked_at: pressedAt,
    // Round Three (11/11/2026): the cost code picked on the Time Clock page, IN punches only.
    ...punchCostCodeFields(kind),
    ...(extra || {}),
  };
  // When it was first kept on the phone: the hold's own stamp, never a later
  // one - the server takes a saved punch only if it was saved when pressed.
  const held = readPending();
  const entry = {
    kind, at: pressedAt, tz_offset_min: tzOffsetMin, ...(pos || {}), ...punchCostCodeFields(kind),
    queued_at: (held?.kind === kind && held.at === pressedAt && held.queued_at) || utcStamp(),
  };
  let lastErr = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    // Before EVERY try: the location wait or a pause between tries may have
    // been a phone asleep in a pocket.
    if (tooOld(pressedAt)) return landLate(entry, lastErr);
    try {
      const r = await api.timePunch(body);
      clearPending();
      // A clock-in with no location: the red Turn On / Skip bar (LocationNoticeBar).
      if (r?.locationAsk) window.dispatchEvent(new CustomEvent('nexus:location-ask'));
      return { ok: true, punch: r.punch, allowed: r.allowed, result: r };
    } catch (e) {
      lastErr = e;
      // 409 = the server refused the transition. Either our own earlier attempt
      // already made it (retry), or their state genuinely doesn't allow it.
      if (e?.status === 409) {
        const s = await landedPunch(kind, pressedAt);
        if (s) { clearPending(); return { ok: true, punch: s.lastPunch, allowed: s.allowed, recovered: true }; }
        return { ok: false, error: e };
      }
      if (!isUnknownOutcome(e)) return { ok: false, error: e };   // 400/403 - a real refusal
      if (e?.status === 401) break;   // signed out: the page is off to sign in - park NOW
      if (attempt < ATTEMPTS) await sleep(700 * attempt);
    }
  }
  // Every attempt ended unknown. Confirm once more before parking - a 5xx can
  // arrive after the write committed, and a duplicate is worse than a retry.
  // Not after a 401: the page is leaving, and nothing committed.
  if (lastErr?.status !== 401) {
    const s = await landedPunch(kind, pressedAt);
    if (s) { clearPending(); return { ok: true, punch: s.lastPunch, allowed: s.allowed, recovered: true }; }
  }
  const queued = !otherParked(entry) && writePending(entry);
  // `extra` (the shared-PC pair nonce) is deliberately NOT parked: it belongs to
  // this browser's live pairing challenge and is meaningless on a later replay.
  return { ok: false, error: lastErr, unreachable: true, queued };
}

const otherParked = (entry) => { const p = readPending(); return !!p && (p.kind !== entry.kind || p.at !== entry.at); };

// A punch whose press is past the window goes the way a parked one does: kept
// with the time it was pressed, then replayed (the offline backfill, marked as
// such) - in punchDurable's words, so every surface says what became of it.
async function landLate(entry, lastErr) {
  // Never over an earlier one that is still owed: that one goes first.
  if (otherParked(entry) || !writePending(entry)) return { ok: false, error: lastErr || new Error('This punch could not be saved on this device. Add it from your Time Sheet.') };
  if (replayInFlight) await replayInFlight.catch(() => {});
  const r = await replayPending();
  if (!r) {
    return { ok: false, error: lastErr || new Error('Nexus could not be reached.'), unreachable: true, queued: !!readPending() };
  }
  r.told = true;   // the surface that pressed it says it
  if (r.restored || r.stale) {
    return { ok: true, punch: r.punch || { kind: entry.kind, at: entry.at }, allowed: NEXT_ALLOWED[entry.kind], recovered: true, late: true };
  }
  return { ok: false, error: new Error(replayNotice(r)), requested: !!r.requested };
}

// Holds still being worked on by THIS page (see holdPunch); the replay leaves
// them alone. A hold left by a page that went away is not in here, so the next
// page load replays it.
const liveHolds = new Set();

/**
 * Keep a committed punch on the device while `run` gets its location and sends
 * it, so nothing that happens meanwhile - a sign-in redirect, a closed tab -
 * can lose it. `run(at)` gets the moment the punch counts from and hands it to
 * punchDurable: the press, or - when the day-message prompt stood open longer
 * than the server credits - now, as the server itself would have it. It returns
 * punchDurable's result: a success clears the hold,
 * an unknown outcome or a 401 re-parks it (with the location), and a refusal
 * or a throw leaves it to be cleared here. A punch already parked is never
 * overwritten: the hold is skipped and `run` goes as before.
 */
export async function holdPunch({ kind, clickedAt = '', tzOffsetMin }, run) {
  const at = clickedAt && !tooOld(clickedAt) ? clickedAt : utcStamp();
  if (readPending()) return run(at);
  const hold = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  liveHolds.add(hold);
  writePending({ kind, at, tz_offset_min: tzOffsetMin, ...punchCostCodeFields(kind), queued_at: utcStamp(), hold });
  try {
    return await run(at);
  } finally {
    liveHolds.delete(hold);
    if (readPending()?.hold === hold) clearPending();
  }
}

/**
 * Before a day-message prompt opens: a sign-in that expired while the tab sat
 * open is found now, while nothing is typed yet - api.js sends the page to
 * sign in, and the person taps again after. Returns false only then; offline
 * is not signed out (the punch still goes, and parks). Nor is a signal too weak
 * to answer in a moment: the prompt opens rather than leave the button looking
 * dead for the best part of a minute (01/01/2027) - the message and the punch
 * are both kept on the phone.
 */
export const SIGNED_IN_WAIT_MS = 2500;
export function signedIn() {
  return Promise.race([
    api.timeStatus().then(() => true, (e) => e?.status !== 401),
    sleep(SIGNED_IN_WAIT_MS).then(() => true),
  ]);
}

/** The punch saved on this phone and not sent yet, or null (one this page is
 *  sending right now is not waiting on anybody). */
export function parkedPunch() {
  const p = readPending();
  return p && !(p.hold && liveHolds.has(p.hold)) ? p : null;
}

const NAME = { in: 'clock-in', out: 'clock-out', break_start: 'break start', break_end: 'break end' };
const RETRY = { in: 'Retry Punch In', out: 'Retry Punch Out', break_start: 'Retry Start Break', break_end: 'Retry End Break' };
/** The button that sends a parked punch again names it. */
export const retryLabel = (kind) => RETRY[kind] || 'Retry Punch';
/** "Your clock-in at 7:02 AM is saved on this phone and goes in when there is signal." */
export const parkedText = (p) => (p?.needs ? `Your ${NAME[p.kind] || 'punch'} at ${formatTime(`${p.at}Z`)} is saved on this phone. It needs your ${p.needs === 'bod' ? 'Beginning' : 'End'} of Day message before it can go in.` : p ? `Your ${NAME[p.kind] || 'punch'} at ${formatTime(`${p.at}Z`)} is saved on this phone and goes in at that time when there is signal.` : '');

/** What a finished replay means for the person who made the punch; '' = nothing to say. */
export function replayNotice(r) {
  if (!r?.entry) return '';
  const pressed = `${r.entry.at}Z`;
  const what = `${NAME[r.entry.kind] || 'punch'} at ${formatTime(pressed)} on ${formatDate(pressed)}`;
  if (r.restored) return `Your saved ${what} is on your time sheet now${r.backfilled ? ' - marked as recorded offline, and your manager was told' : ''}.`;
  if (r.requested) return `Your saved ${what} was sent to your manager to approve. Your time sheet could not be changed directly.`;
  if (r.stale) return `Your ${what} is already on your time sheet - nothing left to record.`;
  return `Your saved ${what} is not on your time sheet. ${r.error?.message || 'Request it from your Time Sheet.'}`;
}

/**
 * Replay a parked punch. Called on load, so a punch lost to a dead connection
 * lands as soon as anything reaches the server again.
 * Returns null when there was nothing to do (or it is still unreachable),
 * { restored: true, punch, backfilled } on success, { requested: true } when it
 * went to the manager as a punch request instead, { dropped: true, stale: true }
 * when it is already on the time sheet, or { dropped: true, error } when it
 * could not be added - `replayNotice` has the words for each.
 */
let replayInFlight = null;
export function replayPending() {
  // Both this page and the global mini-timer replay on load. Share one attempt
  // so they can't each send the same parked punch.
  if (!replayInFlight) replayInFlight = _replayPending().finally(() => { replayInFlight = null; });
  return replayInFlight;
}

async function _replayPending() {
  const p = readPending();
  if (!p || (p.hold && liveHolds.has(p.hold))) return null;   // nothing, or this page is still sending it
  let status;
  try { status = await api.timeStatus(); } catch { return null; }   // still offline - keep it parked
  // Another tab may have sent it while this one asked.
  const now = readPending();
  if (!now || now.at !== p.at || now.kind !== p.kind) return null;
  const place = placeOf(p, status);
  if (place.recorded) { clearPending(); return { dropped: true, entry: p, stale: true }; }
  const isNext = Array.isArray(status?.allowed) && status.allowed.includes(p.kind) && !place.late;
  // Not the next punch any more - a shift past the 16-hour guard allows only a
  // clock-in - but it may still belong where it was pressed. One that does not
  // is not on the time sheet, and the person is told so.
  if (!isNext && !place.fits) {
    clearPending();
    return { dropped: true, entry: p, error: new Error('It does not fit the punches around it. Check that day on your Time Sheet and send a punch fix request.') };
  }
  // The day message parked with it goes FIRST: the server refuses a clock-in /
  // clock-out whose Beginning / End-of-day message is not on record (Oct 16).
  await replayPendingBods().catch(() => {});
  // CLAIM it before sending, and write it back only if the send ends unknown.
  // Another TAB could otherwise replay the same punch. The self_manual backfill
  // below now answers 409 for a punch already on the card at that minute
  // (11/17/2026: one that committed while its answer was lost came back the
  // next day as a second copy), and a 409 drops it as stale.
  clearPending();
  const ageSec = (Date.now() - Date.parse(`${p.at}Z`)) / 1000;
  try {
    if (isNext && ageSec <= CLICKED_AT_WINDOW_SEC) {
      // Still inside the window the server credits, so it lands as an ordinary
      // punch stamped at the moment the button was actually pressed.
      const r = await api.timePunch({
        kind: p.kind, lat: p.lat, lng: p.lng, accuracy_m: p.accuracy_m,
        tz_offset_min: p.tz_offset_min, clicked_at: p.at,
        ...(p.cost_code ? { cost_code: p.cost_code, cost_code_job: p.cost_code_job } : {}),
      });
      return { restored: true, punch: r.punch, entry: p };
    }
    // Past the window: the only way to keep the REAL time is the offline
    // backfill path, which records source=offline and tells the manager -
    // correct, and visibly not a silent edit. The server takes it only from
    // this queue (offline_queue + queued_at) and only within 24 hours; an
    // older one comes back as a refusal telling them to send a punch fix
    // request (Oct 19).
    const punch = await api.timeSelfPunch({
      kind: p.kind, at: p.at, tz_offset_min: p.tz_offset_min,
      offline_queue: true, queued_at: p.queued_at || p.at,
      note: 'Recorded offline - Nexus could not reach the server when this punch was made.',
    });
    return { restored: true, backfilled: true, punch, entry: p };
  } catch (e) {
    if (isUnknownOutcome(e)) { writePending(p); return null; }   // unreachable again - next load
    // The server wants the day message first (Oct 16: BOD / EOD are policy,
    // checked server-side). The punch did NOT land - keep it parked, saying
    // which message it waits for (`needs`: 'bod' | 'eod'): the button asks for
    // that one, and the punch then goes in at its own time.
    if (e.status === 409 && ['bod_required', 'eod_required'].includes(e.detail?.code)) { writePending({ ...p, needs: e.detail.code.slice(0, 3) }); return null; }
    // A 409 here means it landed after all (the retry raced its own first send),
    // or the sequence moved on: either way it is no longer ours to carry.
    // One with a code is a reason (a shift left open, a clock-out scheduled), not a match.
    if (e.status === 409 && !e.detail?.code) return { dropped: true, entry: p, stale: true };
    // The Time Sheet was locked or with the manager: the server filed it as a
    // request for the manager to approve instead of recording it.
    if (e.detail?.code === 'sent_as_request') return { requested: true, entry: p };
    // The server answered and said no (too old to backfill, bad request): it can
    // never succeed on a later try, so stop carrying it and tell the caller.
    return { dropped: true, entry: p, error: e };
  }
}
