// One open deal: its scenarios, the model on screen, what the engine makes
// of it, and the save. A change is saved by itself a moment after the typing
// stops, with the rev the scenario was read with - a save the server refuses
// because someone else got there first is offered as Keep Mine / Use Theirs,
// never written over. Undo and Redo walk the changes made since the scenario
// was opened.
//
// The market study (engine/market.js) is the DEAL's, not a scenario's: it is
// held and saved here by itself, with its own rev and the same Keep Mine /
// Use Theirs. It is not on the Undo trail - a survey typed in stays typed.
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { analyze, headline } from './engine/analyze';
import { normalizeModel } from './engine/defaults';
import { normalizeMarket } from './engine/market';
import { useMarketRates } from '../lib/marketRates';
import { clone, problemOf } from './lib';

const SAVE_AFTER_MS = 1200;
const HISTORY = 60;
const COALESCE_MS = 900;

export default function useDeal(dealId, { canEdit }) {
  const [deal, setDeal] = useState(null);
  const [scenarios, setScenarios] = useState([]);
  const [activity, setActivity] = useState([]);
  const [activeId, setActiveId] = useState('');
  const [model, setModel] = useState(null);
  const [error, setError] = useState('');
  const [save, setSave] = useState({ state: 'saved', message: '', theirs: null });
  const [stamp, setStamp] = useState(0);            // bumps on every undo-able change, for the buttons
  const [market, setMarketState] = useState(null);
  const [marketSave, setMarketSave] = useState({ state: 'saved', message: '', theirs: null });

  const modelRef = useRef(null);
  const revRef = useRef(0);
  const activeRef = useRef('');
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const timer = useRef(null);
  const past = useRef([]);
  const future = useRef([]);
  const lastPush = useRef(0);
  const alive = useRef(true);
  const scenariosRef = useRef([]);
  const saveRef = useRef(save);
  const marketRef = useRef(null);
  const marketRev = useRef(0);
  const marketDirty = useRef(false);
  const marketSaving = useRef(false);
  const marketTimer = useRef(null);
  const marketSaveRef = useRef(marketSave);
  useEffect(() => { marketSaveRef.current = marketSave; }, [marketSave]);
  useEffect(() => { scenariosRef.current = scenarios; }, [scenarios]);
  useEffect(() => { saveRef.current = save; }, [save]);

  const open = useCallback((sc) => {
    const m = normalizeModel(sc.model || {});
    activeRef.current = sc.id; revRef.current = sc.rev; modelRef.current = m; dirtyRef.current = false;
    past.current = []; future.current = []; lastPush.current = 0;
    setActiveId(sc.id); setModel(m); setSave({ state: 'saved', message: '', theirs: null }); setStamp((s) => s + 1);
  }, []);

  const load = useCallback(async (keepScenario = '') => {
    try {
      const d = await api.uwDeal(dealId);
      if (!alive.current) return;
      setDeal(d.deal); setScenarios(d.scenarios); setActivity(d.activity || []); setError('');
      if (!marketDirty.current) {
        const mk = normalizeMarket(d.market || {});
        marketRef.current = mk; marketRev.current = d.marketRev || 0;
        setMarketState(mk); setMarketSave({ state: 'saved', message: '', theirs: null });
      }
      const want = d.scenarios.find((s) => s.id === keepScenario) || d.scenarios.find((s) => s.id === d.deal.baseScenarioId) || d.scenarios[0];
      if (want) open(want);
    } catch (e) { if (alive.current) setError(problemOf(e, 'Could not open this deal.')); }
  }, [dealId, open]);

  // Today's rates for the rules that read them (one read a page, lib/marketRates.js).
  const rates = useMarketRates();
  const ratesRef = useRef(rates);
  ratesRef.current = rates;

  // What the engine makes of the model. Deferred, so typing never waits on it.
  const deferred = useDeferredValue(model);
  const deferredMarket = useDeferredValue(market);
  const result = useMemo(() => {
    if (!deferred) return null;
    try { return analyze(deferred, { market: deferredMarket, rates }); } catch (e) { return { failed: e?.message || 'The model could not be worked out.' }; }
  }, [deferred, deferredMarket, rates]);

  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    if (!canEdit || !dirtyRef.current || savingRef.current || !activeRef.current) return;
    const sid = activeRef.current;
    const m = modelRef.current;
    let results = {};
    try { results = headline(analyze(m, { market: marketRef.current, rates: ratesRef.current })); } catch { /* a model that cannot run still saves */ }
    savingRef.current = true; dirtyRef.current = false;
    if (alive.current) setSave((s) => ({ ...s, state: 'saving' }));
    try {
      const out = await api.uwSaveScenario(sid, { rev: revRef.current, model: m, results });
      if (activeRef.current === sid) revRef.current = out.scenario.rev;
      if (alive.current) {
        setScenarios((list) => list.map((s) => (s.id === sid ? { ...s, ...out.scenario, model: m } : s)));
        if (activeRef.current === sid) setSave({ state: dirtyRef.current ? 'unsaved' : 'saved', message: '', theirs: null });
      }
    } catch (e) {
      dirtyRef.current = true;
      if (!alive.current) return;
      if (e?.status === 409 && e.detail?.current) setSave({ state: 'conflict', message: problemOf(e), theirs: e.detail.current });
      else setSave({ state: 'error', message: problemOf(e, 'Could not save. Your changes are still here.'), theirs: null });
      return;
    } finally { savingRef.current = false; }
    if (dirtyRef.current && alive.current) timer.current = setTimeout(flush, 300);
  }, [canEdit]);

  const flushMarket = useCallback(async () => {
    clearTimeout(marketTimer.current);
    if (!canEdit || !marketDirty.current || marketSaving.current) return;
    const mk = marketRef.current;
    marketSaving.current = true; marketDirty.current = false;
    if (alive.current) setMarketSave((s) => ({ ...s, state: 'saving' }));
    try {
      const out = await api.uwSaveMarket(dealId, { rev: marketRev.current, market: mk });
      marketRev.current = out.marketRev;
      if (alive.current) setMarketSave({ state: marketDirty.current ? 'unsaved' : 'saved', message: '', theirs: null });
    } catch (e) {
      marketDirty.current = true;
      if (!alive.current) return;
      if (e?.status === 409 && e.detail?.current) setMarketSave({ state: 'conflict', message: problemOf(e), theirs: e.detail.current });
      else setMarketSave({ state: 'error', message: problemOf(e, 'Could not save the market study. Your changes are still here.'), theirs: null });
      return;
    } finally { marketSaving.current = false; }
    if (marketDirty.current && alive.current) marketTimer.current = setTimeout(flushMarket, 300);
  }, [canEdit, dealId]);

  /** Change the market study: `fn` is handed a copy to alter, or returns a whole new one. */
  const updateMarket = useCallback((fn) => {
    const prev = marketRef.current;
    if (!prev) return;
    const draft = clone(prev);
    const next = normalizeMarket(fn(draft) || draft);
    marketRef.current = next; marketDirty.current = true;
    setMarketState(next);
    if (!canEdit) { setMarketSave({ state: 'local', message: '', theirs: null }); return; }
    setMarketSave((s) => (s.state === 'conflict' ? s : { ...s, state: 'unsaved' }));
    clearTimeout(marketTimer.current);
    marketTimer.current = setTimeout(flushMarket, SAVE_AFTER_MS);
  }, [canEdit, flushMarket]);

  const keepMyMarket = useCallback(() => {
    const theirs = marketSaveRef.current.theirs;
    if (theirs) marketRev.current = theirs.marketRev;
    marketDirty.current = true;
    setMarketSave({ state: 'unsaved', message: '', theirs: null });
    setTimeout(flushMarket, 0);
  }, [flushMarket]);
  const takeTheirMarket = useCallback(() => {
    const theirs = marketSaveRef.current.theirs;
    if (theirs) {
      const mk = normalizeMarket(theirs.market || {});
      marketRef.current = mk; marketRev.current = theirs.marketRev || 0; marketDirty.current = false;
      setMarketState(mk);
    }
    setMarketSave({ state: 'saved', message: '', theirs: null });
  }, []);

  useEffect(() => {
    alive.current = true;
    load();
    return () => { alive.current = false; };
  }, [load]);
  // Leaving the deal sends what is unsaved.
  useEffect(() => () => { flush(); clearTimeout(timer.current); }, [flush]);
  useEffect(() => () => { flushMarket(); clearTimeout(marketTimer.current); }, [flushMarket]);

  const commit = useCallback((next) => {
    modelRef.current = next; dirtyRef.current = true;
    setModel(next); setStamp((s) => s + 1);
    if (!canEdit) { setSave({ state: 'local', message: '', theirs: null }); return; }
    setSave((s) => (s.state === 'conflict' ? s : { ...s, state: 'unsaved' }));
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_AFTER_MS);
  }, [canEdit, flush]);

  const remember = useCallback((prev, force = false) => {
    const now = Date.now();
    if (force || now - lastPush.current > COALESCE_MS) {
      past.current.push(prev);
      if (past.current.length > HISTORY) past.current.shift();
    }
    lastPush.current = now; future.current = [];
  }, []);

  /** Change the model: `fn` is handed a copy to alter. */
  const update = useCallback((fn) => {
    const prev = modelRef.current;
    if (!prev) return;
    const draft = clone(prev);
    fn(draft);
    remember(prev);
    commit(draft);
  }, [commit, remember]);

  /** Swap in a whole model (a library item, a strategy). */
  const replace = useCallback((next) => {
    const prev = modelRef.current;
    if (!prev) return;
    remember(prev, true);
    lastPush.current = 0;
    commit(normalizeModel(next));
  }, [commit, remember]);

  const undo = useCallback(() => {
    if (!past.current.length) return;
    future.current.push(modelRef.current);
    lastPush.current = 0;
    commit(past.current.pop());
  }, [commit]);
  const redo = useCallback(() => {
    if (!future.current.length) return;
    past.current.push(modelRef.current);
    lastPush.current = 0;
    commit(future.current.pop());
  }, [commit]);

  const keepMine = useCallback(() => {
    const theirs = saveRef.current.theirs;
    if (theirs) revRef.current = theirs.rev;
    dirtyRef.current = true;
    setSave({ state: 'unsaved', message: '', theirs: null });
    setTimeout(flush, 0);
  }, [flush]);
  const takeTheirs = useCallback(() => {
    const theirs = saveRef.current.theirs;
    if (theirs) {
      setScenarios((list) => list.map((x) => (x.id === theirs.id ? { ...x, ...theirs } : x)));
      open(theirs);
    } else setSave({ state: 'saved', message: '', theirs: null });
  }, [open]);

  const switchTo = useCallback(async (sid) => {
    if (sid === activeRef.current) return;
    await flush();
    const sc = scenariosRef.current.find((s) => s.id === sid);
    if (sc) open(sc);
  }, [flush, open]);

  const addScenario = useCallback(async (name, fromModel) => {
    await flush();
    const m = normalizeModel(fromModel || modelRef.current);
    let results = {};
    try { results = headline(analyze(m, { market: marketRef.current, rates: ratesRef.current })); } catch { /* saved without a headline */ }
    const out = await api.uwAddScenario(dealId, { name, model: m, results });
    const sc = { ...out.scenario, model: m };
    setScenarios((list) => [...list, sc]);
    open(sc);
    return sc;
  }, [dealId, flush, open]);

  const saveScenarioMeta = useCallback(async (sid, patch) => {
    if (sid === activeRef.current) await flush();
    const sc = scenariosRef.current.find((s) => s.id === sid);
    if (!sc) return;
    const rev = sid === activeRef.current ? revRef.current : sc.rev;
    const out = await api.uwSaveScenario(sid, { rev, ...patch });
    if (sid === activeRef.current) revRef.current = out.scenario.rev;
    setScenarios((list) => list.map((s) => (s.id === sid ? { ...s, ...out.scenario } : s)));
  }, [flush]);

  const makeBase = useCallback(async (sid) => {
    await flush();
    const out = await api.uwMakeBase(sid);
    setDeal((d) => ({ ...d, baseScenarioId: out.baseScenarioId, rev: out.dealRev }));
  }, [flush]);

  const removeScenario = useCallback(async (sid) => {
    if (sid === activeRef.current) { clearTimeout(timer.current); dirtyRef.current = false; }
    await api.uwDeleteScenario(sid);
    const rest = scenariosRef.current.filter((s) => s.id !== sid);
    setScenarios(rest);
    if (sid === activeRef.current) { const next = rest.find((s) => s.id === deal?.baseScenarioId) || rest[0]; if (next) open(next); }
  }, [deal, open]);

  const patchDeal = useCallback(async (patch) => {
    const out = await api.uwPatchDeal(dealId, { rev: deal.rev, ...patch });
    setDeal((d) => ({ ...d, ...out.deal, headline: d.headline, scenarioCount: d.scenarioCount }));
    return out.deal;
  }, [dealId, deal]);

  // The saved headline of every scenario, with the open one read live.
  const baseId = deal?.baseScenarioId;
  const scenarioRows = useMemo(() => {
    const live = result && !result.failed ? headline(result) : null;
    return scenarios.map((s) => ({
      ...s, results: s.id === activeId && live ? live : (s.results || {}), isBase: s.id === baseId, isOpen: s.id === activeId,
    }));
  }, [scenarios, activeId, result, baseId]);

  return {
    deal, scenarios: scenarioRows, activity, activeId, model, result, error, save, stamp,
    market, marketSave, updateMarket, flushMarket, keepMyMarket, takeTheirMarket,
    canUndo: past.current.length > 0, canRedo: future.current.length > 0,
    reload: () => load(activeRef.current), update, replace, undo, redo, flush, keepMine, takeTheirs,
    switchTo, addScenario, saveScenarioMeta, makeBase, removeScenario, patchDeal,
  };
}
