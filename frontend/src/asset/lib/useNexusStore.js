import { useState, useEffect, useRef, useCallback } from 'react';
import { idbGet, idbSet } from './idb.js';
import { storageKey, serverGet, pickBest, markHydrated, isHydrated, setLastKnown, queueOps, wireBackgroundSync, setRevHandler, getLastTs, hasPending, pullWhenIdle } from './sync.js';
import { diffStore, ROW_COLLECTIONS } from './diff.js';
import { VNORM } from './dataNormalization.js';

/** Empty store shape. The original app booted from a large hardcoded seed array of starter
 *  assets; this reconstruction skips that (it has no value once real data exists - see
 *  nexus-data.json) and instead boots empty, relying on the same local/IndexedDB/server
 *  reconcile-on-load this hook implements below to pull in whatever data is actually there. */
const EMPTY_STORE = {
  properties: [], warranties: [], inspections: [], documents: [], ahj: [], utilities: [],
  vendors: [], logs: [], vservice: [], odometer: [], vdocs: [], maintenance: [],
};

/**
 * Owns the Nexus store's entire lifecycle: local-first boot, three-way reconcile against
 * IndexedDB + the server on mount, debounced push-on-change, and background pull/flush via
 * sync.js's wireBackgroundSync. Mirrors the original app's three root-level useEffects
 * (see main.js's Pt()) but delegates the actual HTTP/queue/backoff mechanics to sync.js.
 *
 * Returns [store, setStore] - setStore accepts either a value or an updater function, same as
 * useState, and every other component in the app should treat this exactly like useState.
 */
export function useNexusStore() {
  const [store, setStore] = useState(EMPTY_STORE);
  // `loading` is true until the first mount reconcile finishes, so the UI can show a spinner
  // instead of the "no properties yet" empty state during the initial async hydration.
  const [loading, setLoading] = useState(true);
  // `serverOk` is false until a SERVER copy has been applied (hydrate or background pull).
  // While false, an empty store means "couldn't load", NOT "portfolio is empty" - the UI must
  // show a reconnecting state instead of the add-your-first-asset empty state.
  const [serverOk, setServerOk] = useState(false);
  // The store as last seen: a copy that was LOADED (cache or server), or the one after the last
  // queued change. The push-on-change effect compares against it, so the very object that was
  // loaded is never an edit, and an edit made on top of it always is. (A "the next change is the
  // server's" flag did this until 01/01/2027. It was used up by the wrong render: coming back to
  // the module re-sent every asset as edited, and an edit made before the first answer was lost.)
  const prevStore = useRef(EMPTY_STORE);
  const load = useCallback((copy) => { prevStore.current = copy; setStore(copy); }, []);

  // 1. On mount: hydrate. The server is the source of truth - the workspace lives in a shared
  //    DB that other people edit, so whenever the server answers, its copy wins outright. The
  //    localStorage/IndexedDB copies are only a fallback for an offline/failed load (and even
  //    then they are NOT pushed back to the server - the background pull reconciles once the
  //    server is reachable again). The old behavior ("most logs wins" across local/idb/server,
  //    winner pushed back) meant a stale local copy could both mask newer server data forever
  //    AND overwrite it with a whole-blob PUT on the next visit.
  useEffect(() => {
    let alive = true;
    // Instant first paint (stale-while-revalidate): the server round-trip for the
    // whole workspace blob takes seconds on far-from-region connections, and a
    // spinner for that long reads as "the app is slow". Show the cached local
    // copy IMMEDIATELY as a provisional view - never pushed itself, and replaced
    // by the server response below. An edit made on it is saved like any other:
    // it carries the `_rev` it was read with, so an old copy is a conflict the
    // person is told about, never an overwrite.
    try {
      const cached = VNORM(JSON.parse(localStorage.getItem(storageKey()) || 'null'));
      if (cached && Array.isArray(cached.properties) && cached.properties.length) {
        load(cached);
        setLoading(false);
      }
    } catch { /* ignore */ }
    Promise.all([idbGet(storageKey()), serverGet()])
      .then(async ([idbJson, first]) => {
        // Answered before an edit made meanwhile was saved: ask again, or the
        // person would watch their saved change disappear.
        const serverState = first && !hasPending() && (first._ts || 0) < getLastTs() ? (await serverGet()) || first : first;
        if (!alive) return;
        if (serverState) {
          setLastKnown(serverState._ts || 0, (serverState.logs && serverState.logs.length) || 0);
          setServerOk(true);
          // An edit made on the cached copy while the server answered is queued
          // already; replacing the store now would show the pre-edit server copy.
          // Keep the local copy and pull once the save has landed.
          if (hasPending()) { pullWhenIdle(); return; }
          load(VNORM(serverState));
          return;
        }
        if (hasPending()) return;    // offline with an edit waiting: keep what is on screen
        let local = null;
        try { local = JSON.parse(localStorage.getItem(storageKey()) || 'null'); } catch { /* ignore */ }
        let idb = null;
        try { idb = idbJson ? JSON.parse(idbJson) : null; } catch { /* ignore */ }
        const best = VNORM(pickBest([local, idb]));
        if (best) {
          setLastKnown(0, 0);        // so the first successful pull always wins
          load(best);                // display-only fallback - never pushed as a whole
        }
      })
      .catch(() => {})
      .finally(() => { markHydrated(); if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 2. On every store change: an edit is diffed against the last snapshot and the rows that
  //    changed are queued (lib/diff.js -> sync.js queueOps), before the first answer too; a
  //    loaded copy IS the last snapshot and queues nothing. Once hydrated, the store is
  //    mirrored to localStorage + IndexedDB.
  useEffect(() => {
    if (store === EMPTY_STORE) return;      // nothing loaded or typed yet: neither an edit nor a copy to keep
    const prev = prevStore.current;
    prevStore.current = store;
    if (store !== prev) {
      const ops = diffStore(prev, store);
      if (ops) queueOps(ops);
    }
    if (!isHydrated()) return;
    const ts = Date.now();
    let json;
    try { json = JSON.stringify({ ...store, _ts: ts }); } catch (e) { return; }
    try { localStorage.setItem(storageKey(), json); } catch { /* ignore */ }
    idbSet(storageKey(), json);
  }, [store]); // eslint-disable-line react-hooks/exhaustive-deps

  // 3. Once on mount: wire the background poll/flush/visibility/focus/pagehide/online lifecycle.
  //    A newer server copy is normalized and applied directly (bypassing the setState-updater
  //    form since it doesn't depend on prior state).
  useEffect(() => {
    // A save's response carries each written row's new `_rev`; patch it in
    // without queuing anything (only `_rev` changes, which no diff sends alone).
    setRevHandler((revs) => {
      // A rev-only change is not an edit: lib/diff.js strips _rev.
      setStore((s) => {
        const next = { ...s };
        for (const coll of ROW_COLLECTIONS) {
          next[coll] = (s[coll] || []).map((r) => (r && revs[r.id] ? { ...r, _rev: revs[r.id] } : r));
        }
        return next;
      });
    });
    const stop = wireBackgroundSync((serverState) => {
      load(VNORM(serverState));
      setServerOk(true);
    });
    return () => { setRevHandler(null); stop(); };
  }, []);

  return [store, setStore, loading, serverOk];
}
