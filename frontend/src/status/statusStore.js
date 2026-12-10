// Nexus Status: ONE read of GET /status shared by the notice line, the
// Status tab, the Help panel and the ticket form (it took over from Known
// Issues' store). Fresh for a minute; a tab left open checks again every two
// minutes while it is on screen. An outside guest never asks (the route
// refuses them) - the caller passes `enabled: false`.
import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../api';

const FRESH_MS = 60_000;
const EVERY_MS = 120_000;
const EMPTY = { open: [], planned: [], recent: [], history: {}, historyDays: 90, today: '', now: '', canPost: false, canRemove: false };
let state = { status: 'idle', snap: EMPTY };
let loadedAt = 0;
let inflight = null;
const listeners = new Set();

function set(next) {
  state = next;
  listeners.forEach((fn) => fn());
}

/** A whole snapshot from any write route (they all answer with one). */
export function applyStatus(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.open)) return;
  loadedAt = Date.now();
  set({ status: 'ready', snap: { ...EMPTY, ...r } });
}

export function loadStatus(force = false) {
  if (!force && state.status === 'ready' && Date.now() - loadedAt < FRESH_MS) return Promise.resolve(state);
  if (inflight) return inflight;
  inflight = Promise.resolve()
    .then(() => api.status())
    .then((r) => applyStatus(r))
    // A failed read keeps what was shown; the very first one says so.
    .catch(() => { if (state.status !== 'ready') set({ ...state, status: 'error' }); })
    .finally(() => { inflight = null; });
  return inflight;
}

/** Me Too pressed or taken back: only that post's count changes. */
export function applyMeToo(r) {
  if (!r?.id) return;
  const fix = (list) => list.map((i) => (i.id === r.id ? { ...i, meToo: r.meToo, mine: r.mine } : i));
  const s = state.snap;
  set({ ...state, snap: { ...s, open: fix(s.open), planned: fix(s.planned), recent: fix(s.recent) } });
}

/** { status: idle|ready|error, snap } */
export function useStatus(enabled = true) {
  const snap = useSyncExternalStore(subscribe, getState, getState);
  useEffect(() => {
    if (!enabled) return undefined;
    loadStatus();
    const t = setInterval(() => { if (!document.hidden) loadStatus(); }, EVERY_MS);
    const onShow = () => { if (!document.hidden) loadStatus(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onShow); };
  }, [enabled]);
  return snap;
}
function subscribe(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; }
function getState() { return state; }

/** Test seam. */
export function __resetStatus() {
  state = { status: 'idle', snap: EMPTY };
  loadedAt = 0;
  inflight = null;
}
