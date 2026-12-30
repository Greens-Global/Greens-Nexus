import { useSyncExternalStore } from 'react';
import { api } from '../api';
import { newerLedger } from './ledgerKeep';

// Refresh in Accounting reads Intacct, and waits for it (Neil, 12/29/2026: "not
// sure why it's not refreshing when we click sync"). The first press used to
// start a sync and show the old figures again without a word. ONE sync for the
// whole app: a press while it runs joins it. SyncButton turns until it is done
// and then reads its table again; LedgerSyncNote says how it went.
const POLL_MS = 3000;
const GIVE_UP_MS = 4 * 60_000;      // a sync takes about 35 seconds; the slowest seen was six minutes

const IDLE = { phase: '', at: '' };   // phase: '' | syncing | done | failed | slow | off; at: when the figures are from
let state = IDLE;
let run = null;
const listeners = new Set();
const set = (next) => { state = next; listeners.forEach((f) => f()); };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function go() {
  set({ phase: 'syncing', at: state.at });
  const began = Date.now();
  let at = state.at;
  try {
    let d = await api.startLedgerSync();
    at = d.lastSuccessAt;
    if (!d.auto) { set({ phase: 'off', at }); return false; }
    // One already under way may have read past a change made a moment ago:
    // when it is done, one more is asked for.
    let again = !d.started;
    let mark = d.lastSyncAt;
    while (Date.now() - began < GIVE_UP_MS) {
      await wait(POLL_MS);
      try { d = await api.getLedgerSync(); } catch { continue; }
      at = d.lastSuccessAt || at;
      if (d.lastSyncAt === mark) continue;
      if (again) {
        again = false;
        mark = (await api.startLedgerSync()).lastSyncAt;
        continue;
      }
      if (!d.ok) { set({ phase: 'failed', at }); return false; }
      newerLedger();
      set({ phase: 'done', at });
      return true;
    }
    set({ phase: 'slow', at });
  } catch {
    set({ phase: 'failed', at });
  }
  return false;
}

/** Read Intacct now. Resolves true once newer figures can be read. */
export function syncLedger() {
  run ??= go().finally(() => { run = null; });
  return run;
}

export function clearLedgerSync() { if (!run) set(IDLE); }

const subscribe = (f) => { listeners.add(f); return () => listeners.delete(f); };
export const useLedgerSync = () => useSyncExternalStore(subscribe, () => state);
