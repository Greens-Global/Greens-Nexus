import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api';
import { isUnusual, summary } from './entryModel';

// One Intacct entry being changed (Neil, 12/23/2026): opened from Intacct and
// taken by this person, kept as it is typed, posted once. The server holds the
// draft (routers/accounting_entry_edit.py), so there is no Save button and a
// closed laptop loses nothing.

export const SAVE_AFTER_MS = 700;
const PING_MS = 60_000;
const UNDO_KEEP = 100;
const HABITS_AT_ONCE = 4;
const isLost = (e) => e?.status === 409 || e?.status === 404 || e?.status === 403;
const habitKey = (l) => `${l.vendor}|${l.location}|${l.side}`;

export function useEntryEditor({ entryId, entryNo = '', chargeLine = '', seed = null, fresh: start = null, onLeft = null }) {
  const [opened, setOpened] = useState(null);       // the server's answer to open
  const [choose, setChoose] = useState(null);
  const [error, setError] = useState('');
  const [doc, setDoc] = useState(null);             // {draft, reason, files}
  const [past, setPast] = useState([]);
  const [saving, setSaving] = useState('');         // '' | saving | failed | lost
  const [saveError, setSaveError] = useState('');
  const [names, setNames] = useState({});
  const [habits, setHabits] = useState({});
  const s = useRef({ id: '', rev: 0, doc: null, kept: null, run: null, timer: 0, alive: true, seeded: false, asked: new Set(), charge: '', made: null });

  useEffect(() => { s.current.onLeft = onLeft; });

  const learn = useCallback((kind, id, name) => { if (id && name) setNames((n) => (n[kind]?.[id] ? n : { ...n, [kind]: { ...(n[kind] || {}), [id]: name } })); }, []);

  const take = useCallback((d) => {
    const next = { draft: d.draft, reason: d.reason || '', files: d.files || [] };
    Object.assign(s.current, { id: d.id, rev: d.rev, hold: d.hold, doc: next, kept: next, mine: d.mine && d.state === 'editing' });
    setOpened(d); setDoc(next); setPast([]); setSaving(''); setSaveError(''); setHabits({});
    s.current.asked = new Set();
    setNames((n) => { const out = { ...n }; for (const [k, m] of Object.entries(d.names || {})) out[k] = { ...m, ...(out[k] || {}) }; return out; });
  }, []);

  const open = useCallback(({ charge = '', fresh = false } = {}) => {
    if (charge) s.current.charge = charge;
    setError('');
    // A new entry (`start`) is its draft until Intacct has made it; from then on it is the entry with that number.
    const { made } = s.current;
    // What it starts from (Copy, Reverse, a template) is asked once: after that it is its own draft.
    const from = Object.fromEntries(['copyOf', 'reverseOf', 'entryNo', 'templateId'].filter((k) => start?.[k]).map((k) => [k, start[k]]));
    const ask = start && !made ? api.newEntryEdit({ draftId: s.current.id || start.draftId || '', journal: start.journal || '', ...(s.current.id ? {} : from) })
      : api.openEntryEdit({ entryId: made?.entryId || entryId, entryNo: made?.entryNo || entryNo, chargeLine, charge: s.current.charge, fresh });
    return ask.then((d) => {
      if (!s.current.alive) return null;
      if (d.choose) { setChoose(d); return null; }
      setChoose(null); take(d);
      return d;
    }).catch((e) => { if (s.current.alive) setError(e?.message || 'Could not open the entry.'); return null; });
  }, [entryId, entryNo, chargeLine, take, start]);

  // ── Keeping it ──
  const push = useCallback(() => {
    const c = s.current;
    clearTimeout(c.timer); c.timer = 0;
    if (c.run) return c.run.then(() => push());
    if (!c.id || !c.mine || c.doc === c.kept) { if (c.alive && c.doc === c.kept) setSaving((v) => (v === 'saving' ? '' : v)); return Promise.resolve(c.doc === c.kept); }
    const sent = c.doc;
    setSaving('saving');
    const run = api.saveEntryEdit(c.id, { rev: c.rev, draft: sent.draft, reason: sent.reason, files: sent.files })
      .then((r) => { c.rev = r.rev; c.kept = sent; if (c.alive) { setSaving(c.doc === sent ? '' : 'saving'); setSaveError(''); } return true; })
      .catch((e) => {
        if (isLost(e)) c.mine = false;
        if (c.alive) { setSaving(isLost(e) ? 'lost' : 'failed'); setSaveError(e?.message || 'Could not keep the draft.'); }
        return false;
      })
      .finally(() => { c.run = null; });
    c.run = run;
    return run.then((ok) => (ok && c.doc !== c.kept ? push() : ok));
  }, []);

  const change = useCallback((make, { undo = true } = {}) => {
    const c = s.current;
    if (!c.doc || !c.mine) return;
    const next = typeof make === 'function' ? make(c.doc) : { ...c.doc, ...make };
    if (!next || next === c.doc) return;
    const before = c.doc;
    c.doc = next;
    setDoc(next);
    setSaving((v) => (v === 'lost' ? v : 'saving'));      // "Draft saved" is only ever said of what is
    if (undo) setPast((p) => [...p.slice(-UNDO_KEEP + 1), before]);
    clearTimeout(c.timer);
    c.timer = setTimeout(push, SAVE_AFTER_MS);
  }, [push]);
  const edit = useCallback((fn) => change((d) => { const draft = fn(d.draft); return draft === d.draft ? d : { ...d, draft }; }), [change]);
  const undo = useCallback(() => setPast((p) => {
    if (!p.length) return p;
    const back = p[p.length - 1];
    // Outside this updater, so React may run it twice without undoing twice.
    // The entry goes back; a support file added or a reason typed since stays.
    queueMicrotask(() => change((d) => ({ ...d, draft: back.draft }), { undo: false }));
    return p.slice(0, -1);
  }), [change]);

  useEffect(() => {
    const c = s.current;
    c.alive = true;
    open().then((d) => {
      // What was picked on the line before the whole entry was opened comes along.
      if (!d || !seed || c.seeded || !d.mine || d.state !== 'editing' || summary(d.base, d.draft).any) return;
      c.seeded = true;
      const id = `r${d.kind === 'card' ? chargeLine || (d.draft.lines.length === 1 ? d.draft.lines[0].record : '') : d.ledger?.[seed.ledgerId] || ''}`;
      if (d.locks?.[id]) return;
      for (const [k, v] of Object.entries(seed.fields)) if (v?.name) learn(k, v.id, v.name);
      edit((dr) => (dr.lines.some((l) => l.id === id) ? { ...dr, lines: dr.lines.map((l) => (l.id === id ? { ...l, ...Object.fromEntries(Object.entries(seed.fields).map(([k, v]) => [k, typeof v === 'string' ? v : v.id])) } : l)) } : dr));
    });
    const ping = setInterval(() => { if (c.id && c.mine && document.visibilityState !== 'hidden') api.pingEntryEdit(c.id, c.hold).catch((e) => { if (isLost(e) && c.alive) { c.mine = false; setSaving('lost'); setSaveError(e.message); } }); }, PING_MS);
    const hide = () => { if (document.visibilityState === 'hidden') push(); };      // a tab closed right after typing
    document.addEventListener('visibilitychange', hide);
    return () => {
      c.alive = false;
      clearInterval(ping);
      document.removeEventListener('visibilitychange', hide);
      // Leaving keeps the draft and lets the entry go to whoever needs it next.
      push().finally(() => { return c.id && c.mine ? api.closeEntryEdit(c.id, c.hold).catch(() => { /* its hold runs out by itself */ }) : null; }).finally(() => c.onLeft?.());
    };
    // One opening per entry: the caller keys this by the entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Where each vendor's lines went before ──
  const wanted = useMemo(() => {
    if (!opened || !doc) return [];
    return [...new Set(doc.draft.lines.filter((l) => !l.removed && l.vendor && l.location).map(habitKey))].slice(0, 40);
  }, [opened, doc]);
  const wantKey = wanted.join('\n');
  useEffect(() => {
    const c = s.current;
    const todo = wanted.filter((k) => !c.asked.has(k));
    if (!todo.length || !opened) return;
    todo.forEach((k) => c.asked.add(k));
    const next = () => {
      const k = todo.shift();
      if (!k || !c.alive) return undefined;
      const [vendor, location, side] = k.split('|');
      return api.vendorHabits({ vendor, location, side, date: opened.base.header.date, entryNo: opened.entryNo })
        .then((h) => { if (c.alive) setHabits((all) => ({ ...all, [k]: h })); }).catch(() => { /* advice only: the entry works without it */ }).then(next);
    };
    for (let i = 0; i < HABITS_AT_ONCE; i += 1) next();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantKey, opened]);
  const habitOf = useCallback((l) => habits[habitKey(l)] || null, [habits]);
  const unusual = useMemo(() => Object.fromEntries((doc?.draft.lines || []).filter((l) => !l.removed && !opened?.amaAccounts?.includes(l.account) && isUnusual(habits[habitKey(l)], l)).map((l) => [l.id, habits[habitKey(l)].usual])), [doc, habits, opened]);

  const replace = useCallback((r) => { const c = s.current; const next = { draft: r.draft, reason: r.reason || '', files: c.doc.files }; c.rev = r.rev; c.doc = next; c.kept = next; setDoc(next); setPast([]); }, []);
  /** The post's answer: the draft it was, or closed. */
  const settle = useCallback((r) => { const c = s.current; c.rev = r.rev; c.mine = r.state === 'editing'; if (start && r.outcome === 'posted' && r.entryNo) c.made = { entryId: c.id, entryNo: r.entryNo }; setOpened((o) => ({ ...o, state: r.state, problem: r.error })); }, [start]);

  return {
    opened, choose, error, doc, names, learn, saving, saveError, undone: past.length, unusual, habitOf,
    open, edit, change, undo, flush: push, replace, settle, rev: () => s.current.rev,
    editable: !!opened?.mine && opened.state === 'editing' && saving !== 'lost' && !opened.refusals.length && !opened.changedInIntacct,
  };
}
