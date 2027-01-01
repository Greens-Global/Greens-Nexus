// One shared read of /timeclock/status.
//
// The floating timer, the Workday screen, the dashboard's time tiles and the
// Home greeting each fetched it on their own timers - several calls a minute
// on one screen for the same answer. They now watch ONE TanStack query: one
// request per poll, however many of them are on screen, and every one of them
// repaints from the same answer at the same moment.
//
//   const { status, reload } = useTimeStatus({ pollMs: 25000 });
//
// status   the last answer, or null until the first one lands (a failed
//          refresh keeps the last good answer on screen).
// loaded   the server has answered at least once.
// failed   it has never answered and the last try failed.
// error / errorAt   the last failure and when - errorAt moves on every failed
//          try, so a screen that tells the person can key an effect on it.
// reload   ask again now. Joins a request already on its way out.
//
// Freshness after a punch: api.js invalidates every query after any successful
// write (and supersedes a read that was already in flight), and the
// `nexus:timeclock-changed` event asks again here, so the people who dispatch
// that event do not also have to call reload.
//
// No signal (01/01/2027): the last answer is kept on the phone, per person,
// through the offline store, and an app opened at a dead spot starts from it -
// it used to show a skeleton where Punch In belongs, so a crew member could not
// clock in at all. `status.savedAt` says it is that copy (savedLine has the
// words); asSaved brings it up to now. Never under Act As, never another
// person's. A punch pressed on it is saved by lib/punchQueue.js and judged by
// the server as always.
//
// Polling: each caller names the pace it needs; one visibility-aware timer
// (lib/pollWhileVisible) runs at the fastest pace asked for by whatever is
// mounted. TanStack's own refetchInterval is deliberately not used - it runs
// one timer PER observer, so two screens would again be two requests.
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { queryClient } from './queryClient';
import { pollWhileVisible } from './pollWhileVisible';
import { currentIdentity } from './offline/identity';
import { offlineRead } from './offline/read';
import { formatDateTime } from './datetime';

export const TIME_STATUS_KEY = ['time-status'];

// cancelRefetch: false = join the request already in flight instead of
// starting a second one (three listeners to one event used to be three calls).
export function reloadTimeStatus() {
  return queryClient.invalidateQueries({ queryKey: TIME_STATUS_KEY }, { cancelRefetch: false });
}

// After a punch: a FRESH read, cancelling one already on its way (Oct 14).
// Joining a poll that left before the punch landed would hand back the
// pre-punch answer, overwrite the punch just applied, and offer the same
// punch again (a second tap got "Duplicate punch").
export function refetchTimeStatusFresh() {
  return queryClient.refetchQueries({ queryKey: TIME_STATUS_KEY }, { cancelRefetch: true });
}

// Optimistic touch-up of the shared answer (the next read replaces it).
export function patchTimeStatus(updater) {
  queryClient.setQueryData(TIME_STATUS_KEY, updater);
}

// What the clock accepts after each punch - the server's state machine.
export const NEXT_ALLOWED = { in: ['out', 'break_start'], break_start: ['break_end', 'out'], break_end: ['out', 'break_start'], out: ['in'] };

/** The answer with a punch the server just accepted folded in: the last
 *  punch, the next allowed ones, and the punch on its day so the live hours
 *  derive from it. A chip flips the moment the punch lands instead of after
 *  the re-read that follows (Neil, Oct 14 2026: the lag after Play / Pause). */
export function withPunch(status, punch) {
  if (!status || !punch?.kind || !punch.at) return status;
  const key = punch.localDate || '';
  const day = status.days?.[key] || { workedMin: 0, flags: [], punches: [] };
  // Already there when a poll landed between the POST and this fold.
  const had = (day.punches || []).some((p) => p.id && p.id === punch.id);
  const days = key ? { ...(status.days || {}), [key]: { ...day, punches: had ? day.punches : [...(day.punches || []), punch] } } : status.days;
  return {
    ...status, lastPunch: punch, allowed: NEXT_ALLOWED[punch.kind] || status.allowed, staleOpenShift: false, days,
    bodRequired: punch.kind === 'in' ? false : status.bodRequired,
  };
}
export function applyPunch(punch) {
  patchTimeStatus((s) => withPunch(s, punch));
  // The phone's copy too: an app closed before the re-read would open on the
  // answer from before the punch, and offer it again.
  const s = queryClient.getQueryData(TIME_STATUS_KEY);
  if (s) keepStatus({ ...s, savedAt: undefined }, savingAs());
}

// ── The copy on the phone ────────────────────────────────────────────────────
const SAVED = 'timeclock:status';
const MAX_SHIFT_MS = 16 * 3600 * 1000;   // the server's 16-hour pairing guard (staleOpenShift)
const ms = (at) => Date.parse(/Z|[+-]\d\d:\d\d$/.test(at || '') ? at : `${at || ''}Z`);
const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

// Whose copy it would be: '' under Act As and with nobody signed in.
const savingAs = () => { const who = currentIdentity(); return who && !who.actAs ? who.key : ''; };

function keepStatus(status, who) {
  if (!status || status.savedAt || !who) return;
  import('./offline/store').then((m) => { if (savingAs() === who) return m.putCached(SAVED, status); return null; }).catch(() => {});
}

/** The saved answer as it stands now: what the clock accepts next worked out
 *  again (a shift past the 16-hour guard, a held punch out whose time came),
 *  and a new day's message and shift - the server has the last word. */
export function asSaved(s, savedAt, now = Date.now()) {
  if (!s) return s;
  let last = s.lastPunch || null;
  const heldOut = s.scheduledOut?.at;
  const heldDone = !!heldOut && ms(heldOut) <= now;
  if (heldDone && last && last.kind !== 'out') last = { ...last, id: '', kind: 'out', at: new Date(ms(heldOut)).toISOString().slice(0, 19) };
  const staleOpenShift = !!last && last.kind !== 'out' && now - ms(last.at) > MAX_SHIFT_MS;
  const open = !!last && last.kind !== 'out' && !staleOpenShift;
  const newDay = dayOf(ms(savedAt)) !== dayOf(now);
  return {
    ...s, savedAt, lastPunch: last, staleOpenShift, staleOpenSince: staleOpenShift ? last.at : null,
    allowed: open ? NEXT_ALLOWED[last.kind] : ['in'],
    bodRequired: !open && !s.bodExempt && (newDay || !!s.bodRequired),
    eodRequired: open && !!s.eodRequired,
    scheduledOut: heldDone ? null : s.scheduledOut ?? null,
    ...(newDay ? { earlyWarning: null, todayShift: null, todayShifts: [] } : {}),
  };
}

/** "Opened from this phone (saved 01/01/2027, 7:02 AM)." while the clock is the saved copy, else ''. */
export const savedLine = (status) => (status?.savedAt ? `Opened from this phone (saved ${formatDateTime(status.savedAt)}).` : '');

async function readStatus() {
  const who = savingAs();
  const cur = queryClient.getQueryData(TIME_STATUS_KEY);
  // Something is on screen already: it is at least as new as the phone's copy.
  if (cur || !who) {
    try {
      const s = await api.timeStatus() ?? null;
      keepStatus(s, who);
      return s;
    } catch (e) {
      if (!e?.status && cur?.savedAt) return asSaved(cur, cur.savedAt);
      throw e;
    }
  }
  let savedAt = '';
  const s = await offlineRead(SAVED, () => api.timeStatus(), { onCache: (at) => { savedAt = at; } });
  return (savedAt ? asSaved(s, savedAt) : s) ?? null;
}

if (typeof window !== 'undefined') {
  window.addEventListener('nexus:timeclock-changed', reloadTimeStatus);
}

// ── The one poll ─────────────────────────────────────────────────────────────
const _paces = new Set();   // one { ms } per mounted caller that asked to poll
let _stopPoll = null;
let _pollMs = 0;
function _syncPoll() {
  let fastest = 0;
  for (const p of _paces) if (!fastest || p.ms < fastest) fastest = p.ms;
  if (fastest === _pollMs) return;
  _stopPoll?.();
  _stopPoll = null;
  _pollMs = fastest;
  if (fastest) _stopPoll = pollWhileVisible(reloadTimeStatus, fastest);
}

export function useTimeStatus({ pollMs = 0 } = {}) {
  // The client is passed explicitly (it is the same one main.jsx provides) so
  // a component using this renders in a test without a QueryClientProvider.
  const q = useQuery({
    queryKey: TIME_STATUS_KEY,
    queryFn: readStatus,
    // Every screen that mounts asks for a fresh answer, as each did before;
    // screens mounting together share the one request.
    staleTime: 0,
    // api.js owns failure handling (retry, the reconnecting banner). Paused
    // "offline" queries would leave these screens waiting with no error.
    networkMode: 'always',
  }, queryClient);

  useEffect(() => {
    if (!pollMs) return undefined;
    const pace = { ms: pollMs };
    _paces.add(pace);
    _syncPoll();
    return () => { _paces.delete(pace); _syncPoll(); };
  }, [pollMs]);

  return {
    status: q.data ?? null,
    loaded: q.data !== undefined,
    // errorUpdateCount survives the retry that follows a failure, so `failed`
    // holds until an answer actually lands (no flicker back to "loading").
    failed: q.data === undefined && q.errorUpdateCount > 0,
    error: q.error,
    errorAt: q.errorUpdatedAt,
    reload: reloadTimeStatus,
  };
}
