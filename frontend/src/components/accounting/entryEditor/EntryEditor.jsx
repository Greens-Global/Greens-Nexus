import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Check, Copy, Maximize2, Minimize2, Lock, MessageCircleQuestion, Paperclip, Plus, Split, X } from 'lucide-react';
import { api } from '../../../api';
import { formatDate, formatTime } from '../../../lib/datetime';
import { DateField } from '../../../tasks/components';
import LoadingButton from '../../../ui/LoadingButton';
import { dialog } from '../../../ui/dialog';
import { SkeletonBlocks } from '../../AsyncState';
import { PushHelp, useDimension, useGlAccounts } from '../AmaReclass';
import AskAccountantDialog from '../AskAccountantDialog';
import EntryStatus, { LineMark } from '../EntryStatus';
import { FieldPick, MemoBox } from '../FieldPick';
import { ColumnResizer } from '../reportControls';
import ColumnsMenu from './ColumnsMenu';
import { startHeadDrag } from '../tableView/headDrag';
import { useEntryColumns } from './entryColumns';
import { CodeCell, MoneyCell, TextCell } from './EntryCells';
import EntryBalances from './EntryBalances';
import { ReviewCard, SplitCard, SupportHistory, TemplateCard } from './EntryPanels';
import {
  COLUMNS, HEAD_LABEL, allocate, applyPaste, changedKeys, entityOf, firstOfNextMonth, live, liveChecks, matchChoice, money, needed, newId, newLine, outOf, pairsOf, pasteColumns, readTable, removeLines,
  setLines, sides, signed, sourceOf, splitLine, summary, withAmount, withDescription,
} from './entryModel';
import { useEntryEditor } from './useEntryEditor';
import '../accountingEntry.css';
import './entryEditor.css';

const POST_LOOK_MS = 1500;      // how often a post under way is looked at

// Edit Entry (Neil, 12/23/2026): "Make editing an entry feel like the Intacct
// standard journal entry style and allow to add lines and select everything
// ... change amounts, everything, as long as it all remains in balance."
//
// The whole entry in Intacct's own order, every cell open. What is typed is
// kept as it is typed; nothing reaches Intacct until Review & Post, which
// shows exactly what will change and reads the entry back after it lands.
// The rules that decide are the server's (backend/entry_edit.py); the checks
// under the lines say the same while you type.
//
// `fresh` ({draftId, journal}) starts a NEW entry in the same editor (Neil,
// 12/24/2026: "make sure we can CREATE a new journal entry using the same
// system too"): the journal is picked, the lines are typed or pasted, and
// once it is posted this is the entry Intacct made. A line that is reconciled
// and a period that is closed say so in words (EntryStatus).

const PARTNERS = new Set(['vendor', 'customer']);
const BLANK = 'blank';
const EMPTY_ROWS = 4;                                       // a new entry opens with room to type, as Intacct's does
const time = (iso) => (iso ? formatTime(iso) : '');

/** Every pick list the grid and a paste match against. */
function useLists() {
  const gl = useGlAccounts(true);
  const department = useDimension('department', true);
  const location = useDimension('location', true);
  const project = useDimension('project', true);
  const employee = useDimension('employee', true);
  const item = useDimension('item', true);
  return useMemo(() => ({
    account: (gl?.accounts || []).map((a) => ({ id: String(a.code), name: a.title || '' })),
    department: department?.list || [], location: location?.list || [], project: project?.list || [], employee: employee?.list || [], item: item?.list || [],
  }), [gl, department, location, project, employee, item]);
}
const partnerRows = (kind, q) => api.getAccountingPartners(kind, q).then((d) => (d?.partners || []).map((p) => ({ id: String(p.id), name: p.displayName || p.name || '' })));

export default function EntryEditor({ entryId, entryNo = '', chargeLine = '', seed = null, fresh = null, backTo = 'The Entry', onClose, onPosted, onLeft = null, onNext = null, wide = null }) {
  const ed = useEntryEditor({ entryId, entryNo, chargeLine, seed, fresh, onLeft });
  const { opened, doc, names, learn, editable } = ed;
  const lists = useLists();
  const [picked, setPicked] = useState(() => new Set());
  const [setting, setSetting] = useState('');             // the field being set on every picked line
  const [side, setSide] = useState(false);
  const [review, setReview] = useState(null);
  const [splitting, setSplitting] = useState('');
  const [due, setDue] = useState({});                       // {entity: {to, from}}: the accounts Intacct uses for each company
  const dueAsked = useRef(new Set());
  const [template, setTemplate] = useState(false);          // Save As Template is open
  const [asking, setAsking] = useState(null);
  const [note, setNote] = useState('');                    // what the last paste, post or put back said
  const [missed, setMissed] = useState([]);
  const [trouble, setTrouble] = useState('');
  const [refused, setRefused] = useState(null);            // what came of a post that did not go through
  const grid = useRef(null);
  const view = useEntryColumns(grid, doc?.draft?.lines);
  const { cols } = view;
  const [allocations, setAllocations] = useState(null);     // Intacct's own, read when the first Allocation cell is opened
  const focusOn = useRef('');
  const lastPick = useRef('');
  const undos = useRef(0);                                 // an Undo drops the look-ups still under way
  const [looking, setLooking] = useState(0);

  const nameOf = useCallback((kind, id) => names[kind]?.[id] || lists[kind]?.find((o) => o.id === id)?.name || '', [names, lists]);
  const words = useCallback((kind, id) => {
    if (!id) return '';
    const n = nameOf(kind, id);
    return kind === 'account' || PARTNERS.has(kind) ? `${id}${n && n !== id ? ` ${n}` : ''}` : n || id;
  }, [nameOf]);

  useEffect(() => {
    if (!focusOn.current) return;
    const [id, col] = focusOn.current.split('|');
    const row = grid.current?.querySelector(`[data-line="${id}"]`);
    const el = row?.querySelector(`td[data-k="${col || 'account'}"] input.ee-box:not(:disabled)`) || row?.querySelector('input.ee-box:not(:disabled)');
    if (!el) return;
    focusOn.current = '';
    // After the key that made the line has done its own moving (Tab).
    setTimeout(() => el.focus(), 0);
  });

  const base = opened?.base;
  const draft = doc?.draft;
  const card = opened?.card || null;
  const isNew = opened ? opened.kind === 'new' : !!fresh;
  const was = useMemo(() => new Map((base?.lines || []).map((l) => [l.record, l])), [base]);
  const sum = useMemo(() => (base && draft ? summary(base, draft) : { any: false, words: '' }), [base, draft]);
  const checks = useMemo(() => (opened && draft ? liveChecks({ base, draft, card, parents: opened.parents, locks: opened.locks, closedThrough: opened.closedThrough, opens: opened.opens, unusual: ed.unusual, booksOn: opened.booksOn, across: !!opened.interEntity?.length, fmtDate: formatDate }) : []), [opened, base, draft, card, ed.unusual]);

  const top = (sentence, acts = null) => (
    <div className="ee-top">
      <div>
        <button type="button" className="ee-quiet ee-back" onClick={onClose}><ArrowLeft size={15} aria-hidden="true" /> Back To {backTo}</button>
        <h3>{opened?.kind === 'card' ? `Card Charge ${opened.base.header.reference || ''}` : isNew ? 'New Journal Entry' : `Journal Entry ${opened?.entryNo || entryNo}`}</h3>
        <p role="status">{sentence}</p>
      </div>
      {acts}
      {wide && <button type="button" className="ee-icon ee-close" onClick={wide.toggle} aria-label={wide.on ? 'Shrink' : 'Expand'} title={wide.on ? 'Back to the usual width' : 'Fill the window'}>{wide.on ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</button>}
      <button type="button" className="ee-icon ee-close" onClick={onClose} aria-label="Close" title="Close"><X size={19} /></button>
    </div>
  );

  // The due-to / due-from accounts are the ledger's own, asked once for each company the entry touches.
  const crossing = isNew && draft ? sourceOf({ base, draft, card, parents: opened.parents, ownSource: opened.ownSource }).choices.join(',') : '';
  useEffect(() => {
    const ask = crossing.split(',').filter((e) => e && !dueAsked.current.has(e));
    if (!ask.length) return;
    ask.forEach((e) => dueAsked.current.add(e));
    api.entryDueAccounts?.(ask)?.then((d) => setDue((was2) => ({ ...was2, ...(d?.accounts || {}) }))).catch(() => ask.forEach((e) => dueAsked.current.delete(e)));
  }, [crossing]);
  const saidOf = opened?.said || '';
  useEffect(() => { if (saidOf) setNote(saidOf); }, [saidOf]);

  const posted = async (more = '') => { setReview(null); setPicked(new Set()); await ed.open(); setNote(isNew ? `Posted. This is the entry as Intacct made it, matched line by line. ${typeof more === 'string' && more ? `${more} ` : ''}Reports here show it after the next Intacct sync.` : 'Posted and matched to Intacct. The version before this one is in History. Reports here show it after the next Intacct sync.'); onPosted?.(); };
  // The post goes on by itself on the server (12/29/2026): nobody waits with a
  // card open. While this entry is on screen, what came of it is read here; a
  // person who has left gets a bell when it did not go through.
  const landed = useRef(null);
  useEffect(() => {
    landed.current = async (got) => {
      ed.settle(got);
      if (got.outcome === 'posted') { await posted(got.note); return; }
      await ed.open();
      if (got.outcome === 'dry_run') setNote('Written down. Nothing was sent to Intacct, and your draft is kept.');
      else if (got.outcome !== 'check') setRefused(got);
    };
  });
  const goingId = opened?.mine && opened.state === 'posting' ? opened.id : '';
  useEffect(() => {
    if (!goingId) return undefined;
    let timer = 0;
    let alive = true;
    const later = () => { if (alive) timer = setTimeout(look, POST_LOOK_MS); };
    const look = () => api.entryPostState(goingId).then((got) => {
      if (!alive) return;
      if (got.state === 'posting') later(); else landed.current(got);
    }).catch((e) => { if (alive && e?.status !== 403 && e?.status !== 404) later(); });
    later();
    return () => { alive = false; clearTimeout(timer); };
  }, [goingId]);

  if (ed.error) return <div className="ee">{top('')}<div className="ee-note is-bad" role="alert">{ed.error}</div></div>;
  if (ed.choose) {
    return (
      <div className="ee">
        {top('This entry sums up several card charges. Pick the one to change.')}
        <ul className="ee-choose">
          {ed.choose.choose.map((c) => (
            <li key={c.charge}>
              <span>{formatDate(c.date)}</span><span>{c.description || 'No description'}</span><span>{c.accounts.map((a) => words('account', a)).join(', ')}</span>
              <b>{money(c.cents)}</b><button type="button" className="secondary-btn ee-btn" onClick={() => ed.open({ charge: c.charge })}>Edit This Charge</button>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (!opened || !draft) return <div className="ee">{top(isNew ? 'Opening a new entry.' : 'Reading the entry from Intacct.')}<div className="ee-body"><SkeletonBlocks count={6} /></div></div>;

  // ── Changing it ──
  const locks = opened.locks || {};
  const amountsStay = opened.amountsHeld;
  const stays = (l) => !editable || l.removed || !!locks[l.id];
  const put = (id, key, value) => ed.edit((d) => setLines(d, new Set([id]), key === 'account' ? { account: value, ok: false } : { [key]: value }));
  const amount = (id, key, cents) => ed.edit((d) => setLines(d, new Set([id]), (l) => withAmount(l, key, cents)));
  const above = (d, id) => { const at = id ? d.lines.findIndex((l) => l.id === id) : d.lines.length - 1; for (let i = at; i >= 0; i -= 1) if (!d.lines[i].removed) return [d.lines[i], at]; return [null, at]; };
  const addAfter = (id = '', make = {}, like = null) => {
    const line = newLine(like || above(draft, id)[0], draft, card, like ? { project: like.project, customer: like.customer, employee: like.employee, item: like.item } : {});
    const next = typeof make === 'function' ? make(line) : { ...line, ...make };
    ed.edit((d) => { const at = id ? above(d, id)[1] + 1 : d.lines.length; return { ...d, lines: [...d.lines.slice(0, at), next, ...d.lines.slice(at)] }; });
    return next.id;
  };
  /** The cursor follows a line made in the blank row to its next cell. */
  const goOn = (id, key) => { focusOn.current = `${id}|${cols[Math.min(cols.findIndex((c) => c.key === key) + 1, cols.length - 1)].key}`; };
  const addLine = (id = '') => { focusOn.current = addAfter(id); };
  const take = (ids) => { ed.edit((d) => removeLines(d, ids)); setPicked(new Set()); };
  const pickable = draft.lines.filter((l) => !stays(l)).map((l) => l.id);
  const on = pickable.filter((id) => picked.has(id));
  const pick = (id, range) => setPicked((p) => {
    const next = new Set(p); const to = !p.has(id);
    const [a, b] = [pickable.indexOf(lastPick.current), pickable.indexOf(id)];
    (range && a >= 0 ? pickable.slice(Math.min(a, b), Math.max(a, b) + 1) : [id]).forEach((x) => (to ? next.add(x) : next.delete(x)));
    lastPick.current = id;
    return next;
  });
  const duplicate = () => ed.edit((d) => ({ ...d, lines: d.lines.flatMap((l) => (on.includes(l.id) ? [l, { ...l, id: newId(), record: '', allocation: '' }] : [l])) }));
  const setAll = (key, v) => { if (v && typeof v === 'object') learn(key, v.id, v.name); const value = typeof v === 'string' ? v : v.id; ed.edit((d) => setLines(d, new Set(on), key === 'account' ? { account: value, ok: false } : { [key]: value })); };

  const look = (kind, typed) => {
    if (!PARTNERS.has(kind)) return Promise.resolve(matchChoice(lists[kind === 'gl' ? 'account' : kind], typed));
    const at = undos.current;
    setLooking((n) => n + 1);
    return partnerRows(kind, typed).then((rows) => { if (at !== undos.current) throw Object.assign(new Error('undone'), { dropped: true }); return matchChoice(rows, typed); })
      .finally(() => setLooking((n) => n - 1));
  };
  const readAllocations = () => {
    if (allocations && !allocations.error) return;
    setAllocations(null);
    api.entryAllocations().then((d) => setAllocations({ list: (d?.allocations || []).map((a) => ({ ...a, said: a.why ? 'not usable here' : a.kind === 'amount' ? 'by amount' : `${a.parts.length} ways` })), error: d?.error || '' }))
      .catch((e) => setAllocations({ list: [], error: e?.message || 'The allocations could not be read.' }));
  };
  /** An allocation splits the line where it stands: every share is on screen before it is posted. */
  const share = (l, o) => {
    const got = allocate(draft, l.id, o);
    if (got.why) { setTrouble(got.why); return; }
    setTrouble(''); setMissed([]);
    ed.edit((d) => allocate(d, l.id, o).draft || d);
    setNote(`${money(l.cents)} split by ${o.name || o.id} into ${got.count} ${got.count === 1 ? 'line' : 'lines'}. Undo puts it back.`);
  };
  const paste = async (e, id, key) => {
    const table = readTable(e.clipboardData?.getData('text/plain'));
    if (!table) return;
    e.preventDefault();
    if (!editable) return;
    const { columns, rows } = pasteColumns(table, key, cols.map((c) => c.key));
    if (amountsStay && columns.some((c) => c === 'debit' || c === 'credit')) { setTrouble(amountsStay); return; }
    setNote('Matching what you pasted.'); setMissed([]); setTrouble('');
    const at = undos.current;
    setLooking((n) => n + 1);
    const found = {};
    for (const kind of PARTNERS) {
      const at = columns.indexOf(kind);
      if (at < 0) continue;
      const asked = [...new Set(rows.map((r) => r[at]).filter(Boolean))].slice(0, 100);
      for (const w of asked) {
        const hit = matchChoice(await partnerRows(kind, w).catch(() => []), w) || matchChoice(await partnerRows(kind, w.split(/\s+/)[0]).catch(() => []), w);
        if (hit) { found[`${kind}|${w}`] = hit; learn(kind, hit.id, hit.name); }
      }
    }
    const find = (kind, w) => (PARTNERS.has(kind) ? found[`${kind}|${w}`] : matchChoice(lists[kind], w)) || null;
    setLooking((n) => n - 1);
    if (at !== undos.current) { setNote(''); return; }
    let said = null;
    ed.edit((d) => { said = applyPaste(d, { rows, columns, rowId: id, locked: locks, card, find }); return said.draft; });
    if (said) { setNote(`${said.used} ${said.used === 1 ? 'row' : 'rows'} pasted.${said.missed.length ? ` ${said.missed.length} ${said.missed.length === 1 ? 'value was' : 'values were'} not found and left empty:` : ''}`); setMissed(said.missed); }
  };

  // ── Sending it ──
  const startReview = async () => {
    setTrouble(''); setRefused(null);
    if (!(await ed.flush())) { setTrouble(ed.saveError || 'The draft could not be kept, so it cannot be posted yet.'); return false; }
    try { setReview(await api.reviewEntryEdit(opened.id, ed.rev())); return true; } catch (e) { setTrouble(e?.message || 'Could not review the change.'); throw e; }
  };
  /** The reason is part of what is reviewed, so it is kept and checked again before anything is sent. */
  const post = async (reason) => {
    ed.change((d) => (d.reason === reason ? d : { ...d, reason }), { undo: false });
    if (!(await ed.flush())) throw new Error(ed.saveError || 'The draft could not be kept. Nothing was sent.');
    const r = await api.reviewEntryEdit(opened.id, ed.rev());
    if (r.problems.length || !r.key) { setReview(r); return null; }
    let got;
    try { got = await api.postEntryEdit(opened.id, ed.rev(), r.key); } catch (e) {
      if (e?.status && e.status < 500) throw e;
      // The answer was lost on the way here. The server finishes and writes down what happened: read that, never send again.
      return { outcome: 'check', error: 'The connection dropped while it was being posted.', help: { what: 'The connection dropped while it was being posted.', fix: 'Close this review: the entry is read again and says whether it went through.' } };
    }
    ed.settle(got);
    if (got.outcome === 'posted' || got.outcome === 'posting') { setNote(''); setMissed([]); }
    return got;
  };
  const checkNow = async () => {
    const got = await api.checkEntryEdit(opened.id);
    ed.settle(got);
    if (got.outcome === 'posted') { await posted(got.note); return true; }
    if (got.outcome === 'failed') { await ed.open(); setNote(got.error); return true; }
    setTrouble(got.error);
    return false;
  };
  const drop = () => api.cancelEntryEdit(opened.id).then(() => onClose()).catch((e) => setTrouble(e?.message || 'Could not cancel.'));
  const cancel = () => {
    if (!sum.any) { onClose(); return; }
    dialog.confirm(isNew ? 'What you typed is thrown away. Nothing is in Intacct.' : 'Your changes to this entry are thrown away. Intacct stays as it is.', { title: isNew ? 'Discard This Entry?' : 'Cancel This Change?', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true }).then((ok) => { if (ok) drop(); });
  };
  const startOver = () => ed.open({ fresh: true }).then(() => setNote('Started over from what Intacct has now.'));

  const lost = ed.saving === 'lost';
  let sentence;
  if (goingId) sentence = <span role="status">Posting to Intacct. You can close this and carry on: a bell tells you if it does not go through.</span>;
  else if (opened.state === 'posting') sentence = 'This change is being posted to Intacct right now. Look again in a minute.';
  else if (opened.state === 'check') sentence = <span className="is-bad">Check this entry in Intacct. {opened.problem}</span>;
  else if (!opened.mine) sentence = <><b>{opened.lockedBy || 'Someone else'}</b> has this entry open{opened.lockedAt ? ` since ${time(opened.lockedAt)}` : ''}. You can read it; it opens for you when they are done.</>;
  else if (lost) sentence = <span className="is-bad">{ed.saveError}</span>;
  else if (opened.changedInIntacct) sentence = <span className="is-bad">This entry was changed in Intacct after this draft was started, so the draft cannot be posted.</span>;
  else if (opened.refusals.length && opened.status?.period.state === 'closed') sentence = 'This entry can only be read. What was changed on it before is in Support & History.';
  else if (opened.refusals.length) sentence = <span className="is-bad">{opened.refusals.join(' ')}</span>;
  else if (isNew) sentence = <>{sum.any ? <><b>{sum.words}</b>, not in Intacct yet. {ed.saving === 'saving' ? 'Saving the draft.' : ed.saving === 'failed' ? <span className="is-bad">The draft is not saved: {ed.saveError}</span> : 'Draft saved. You can close this and finish it later.'}</> : 'Type the lines, or paste them from Excel. Nothing is in Intacct until you post it.'}</>;
  else {
    sentence = (
      <>{sum.any ? <><b>{sum.words}</b>, not posted yet. {ed.saving === 'saving' ? 'Saving the draft.' : ed.saving === 'failed' ? <span className="is-bad">The draft is not saved: {ed.saveError}</span> : 'Draft saved.'}</> : 'Type in any cell to change it.'} Locked to you while you edit.
        {opened.waiting > 0 && ` ${opened.waiting === 1 ? 'A change to one of its lines is' : `${opened.waiting} changes to its lines are`} also waiting in Ask My Accountant.`}</>
    );
  }
  const blocked = checks.some((c) => !c.ok);
  const acts = (
    <div className="ee-acts">
      {editable && <button type="button" className="ee-quiet" onClick={() => { undos.current += 1; ed.undo(); }} disabled={!ed.undone && !looking}>Undo</button>}
      {editable && <button type="button" className="secondary-btn ee-btn" onClick={cancel}>Cancel</button>}
      {opened.changedInIntacct && opened.mine && <button type="button" className="primary-btn ee-btn" onClick={startOver}>Start Over From Intacct</button>}
      <button type="button" className="secondary-btn ee-btn" onClick={() => setSide((v) => !v)} aria-expanded={side}>Support &amp; History</button>
      {opened.state === 'posting' && !goingId && <LoadingButton className="primary-btn ee-btn" onClick={() => ed.open()} busyLabel="Looking…" doneLabel="Read">Look Again</LoadingButton>}
      {opened.state === 'check' && opened.mine && <LoadingButton className="primary-btn ee-btn" onClick={checkNow} busyLabel="Checking…" doneLabel="Checked">Check In Intacct</LoadingButton>}
      {opened.state === 'check' && opened.mine && trouble && isNew && <button type="button" className="secondary-btn ee-btn" onClick={drop}>Discard This Draft</button>}
      {opened.state === 'check' && opened.mine && trouble && !isNew && <button type="button" className="secondary-btn ee-btn" onClick={() => api.cancelEntryEdit(opened.id).then(startOver).catch((e) => setTrouble(e?.message || 'Could not start over.'))}>Start Over From Intacct</button>}
      {editable && <LoadingButton className="primary-btn ee-btn" onClick={startReview} disabled={!sum.any || blocked || looking > 0} title={blocked ? checks.filter((c) => !c.ok).map((c) => c.text).join('. ') : undefined} busyLabel="Reviewing…" doneLabel="Reviewed">Review &amp; Post</LoadingButton>}
    </div>
  );

  // ── The lines ──
  const cell = (l, c, n) => {
    const b = was.get(l.record);
    const ch = b && !l.removed ? changedKeys(l, b) : new Set();
    const label = `${c.label}, line ${n}`;
    const off = stays(l);
    const mark = c.key === 'account' ? opened.status?.lines?.[l.record] : null;
    const common = { label, title: locks[l.id] || undefined, onPaste: (e) => paste(e, l.id, c.key) };
    const cls = `${c.num ? 'acct-num ' : ''}${ch.has(c.key) ? 'is-changed ' : ''}`;
    if (c.key === 'allocation') {
      const no = off || !!amountsStay || !l.cents || (card && !!l.record);
      return <td key={c.key} data-k={c.key} className={cls}><CodeCell label={label} source="allocation" given={allocations} onOpen={readAllocations} value={l.allocation || ''} name="" words={l.allocation || ''} disabled={no} clears={false}
        title={!off && !amountsStay && !l.cents ? 'Type the amount first' : common.title || 'Split this line by one of Intacct\u2019s allocations'} look={(_, typed) => Promise.resolve(matchChoice(allocations?.list, typed))} onPick={(o) => o.id && share(l, o)} /></td>;
    }
    if (c.key === 'debit' || c.key === 'credit') {
      const s = c.key === 'debit' ? 1 : -1;
      const of = (x) => (x.side === s ? x.cents : 0);
      return <td key={c.key} data-k={c.key} className={cls}><MoneyCell {...common} cents={of(l)} was={ch.has(c.key) ? (of(b) ? money(of(b)) : '0.00') : undefined} disabled={off || !!amountsStay} title={amountsStay || common.title} onAmount={(v) => amount(l.id, c.key, v)} /></td>;
    }
    if (c.key === 'memo') return <td key={c.key} data-k={c.key} className={cls}><TextCell {...common} value={l.memo} was={ch.has('memo') ? b.memo : undefined} disabled={off} onText={(v) => put(l.id, 'memo', v)} /></td>;
    let under = null; let before = null;
    if (c.key === 'account' && !l.removed) {
      const h = ed.habitOf(l); const u = ed.unusual[l.id];
      before = h ? (h.here.length ? h.here : h.all) : null;
      if (u && !l.ok) under = <span className="ee-under is-warn">Usually {u.account} here, {u.count} of {u.count} times</span>;
      else if (!off && before?.length && opened.amaAccounts?.includes(l.account)) under = <button type="button" className="ee-under" tabIndex={-1} onClick={(e) => { const box = e.currentTarget.closest('td').querySelector('input.ee-box'); box.focus(); box.click(); }}>See past accounts</button>;
    }
    return (
      <td key={c.key} data-k={c.key} className={cls}>
        <CodeCell {...common} source={c.source} value={l[c.key]} name={nameOf(c.key, l[c.key])} words={words(c.key, l[c.key])} was={ch.has(c.key) ? words(c.key, b[c.key]) : undefined}
          disabled={off} before={before} under={mark ? <LineMark mark={mark} /> : under} look={look} onPick={(o) => { learn(c.key, o.id, o.name); put(l.id, c.key, o.id); }} />
      </td>
    );
  };
  const tot = sides(draft);
  const owed = needed(draft, card);
  const adds = editable && !amountsStay;
  // Across entities (Neil, 12/24/2026: "Make sure it does interentity postings correctly like Intacct"): the source
  // entity is the person's to pick, and the lines Intacct adds for it are on screen before anything is posted.
  const from = sourceOf({ base, draft, card, parents: opened.parents, ownSource: opened.ownSource });
  const has = opened.interEntity || [];                    // Intacct's own due-to / due-from lines: read, never sent
  const inside = [...new Set(live(draft).filter((l) => l.location).map((l) => entityOf(l.location, opened.parents)))];
  const only = inside.length === 1 ? inside[0] : '';
  const own = sum.any ? pairsOf(draft, from.source, opened.parents, due) : has.map((l) => ({ ...l, key: l.record }));

  return (
    <div className={`ee${side ? ' has-side' : ''}`} data-nx-noguard="">
      {top(sentence, acts)}
      {!isNew && opened.status && <div className="ee-stands"><EntryStatus st={opened.status} changing={editable} numbers={Object.fromEntries(draft.lines.map((l, i) => [l.record, i + 1]))} /></div>}
      <div className="ee-head">
        {isNew ? (
          <label className="ee-w2"><span>Journal</span>
            <select value={draft.header.journal} disabled={!editable} onChange={(e) => { const v = e.target.value; ed.edit((d) => ({ ...d, header: { ...d.header, journal: v } })); }}>
              {!draft.header.journal && <option value="">Pick one</option>}
              {(opened.journals || []).map((j) => <option key={j.symbol} value={j.symbol}>{j.symbol}{j.title ? ` ${j.title}` : ''}</option>)}
            </select>
          </label>
        ) : <><div><span>Journal</span><b>{card ? 'Credit card' : opened.journal || '-'}</b></div><div><span>Transaction No.</span><b>{opened.transactionNo || (opened.entryNo || entryNo).replace(/^IA-/, '') || '-'}</b></div></>}
        <div><span>{HEAD_LABEL.date}</span>{editable && !opened.dateHeld
          ? <div className="ee-date"><DateField value={draft.header.date} title={HEAD_LABEL.date} onChange={(v) => v && ed.edit((d) => ({ ...d, header: { ...d.header, date: v } }))} /></div>
          : <b title={opened.dateHeld || undefined}>{formatDate(draft.header.date)}</b>}</div>
        {isNew && (
          <div><span>{HEAD_LABEL.reverse}</span>
            {editable ? <div className="ee-date"><DateField value={draft.header.reverse || ''} typeable min={draft.header.date} placeholder="Does not reverse" title="The day Intacct posts the opposite entry by itself" onChange={(v) => ed.edit((d) => ({ ...d, header: { ...d.header, reverse: v || '' } }))} /></div> : <b>{draft.header.reverse ? formatDate(draft.header.reverse) : '-'}</b>}
          </div>
        )}
        {/* Always here, as on Intacct's own screen (Neil, 12/31/2026). One entity: it is that one, and there is nothing to pick. */}
        <label className="ee-w2"><span>Source Entity</span>
          {editable && from.choices.length > 0 ? (
            <select value={from.source} title={`This entry crosses ${from.choices.length} entities. The others owe this one, or are owed by it.`} onChange={(e) => { const v = e.target.value; ed.edit((d) => ({ ...d, header: { ...d.header, source: v } })); }}>
              {!from.source && <option value="">Pick one</option>}
              {from.source && !from.choices.includes(from.source) && <option value={from.source}>{from.source}, not on the entry</option>}
              {from.choices.map((c) => <option key={c} value={c}>{c} {nameOf('location', c)}</option>)}
            </select>
          ) : <b className={only ? undefined : 'ee-dim'}>{only ? `${only} ${nameOf('location', only)}` : inside.length ? 'Once it balances' : 'From the lines'}</b>}
        </label>
        <label><span>{HEAD_LABEL.reference}</span>
          {editable && !card ? <HeadBox value={draft.header.reference} was={isNew ? draft.header.reference : base.header.reference} max={100} onText={(v) => ed.edit((d) => ({ ...d, header: { ...d.header, reference: v } }))} /> : <b>{draft.header.reference || '-'}</b>}
        </label>
        <label className="ee-w3"><span>{HEAD_LABEL.description}</span>
          {editable ? <HeadBox value={draft.header.description} was={isNew ? draft.header.description : base.header.description} max={400} onText={(v) => ed.edit((d) => (isNew ? withDescription(d, v) : { ...d, header: { ...d.header, description: v } }))} /> : <b>{draft.header.description || '-'}</b>}
        </label>
        <label className="ee-w3"><span>Comment</span>
          {editable ? <HeadBox value={doc.reason || ''} was={doc.reason || ''} max={700} placeholder={isNew ? 'Kept in Intacct\u2019s history of this entry' : card ? 'Why it is changed' : 'Why it is changed - kept in Intacct\u2019s history'} onText={(v) => ed.change((d) => ({ ...d, reason: v }), { undo: false })} /> : <b>{doc.reason || '-'}</b>}
        </label>
        <div><span>Attachments</span>
          <button type="button" className="ee-quiet is-set ee-attach" onClick={() => setSide(true)}><Paperclip size={14} aria-hidden="true" /> {doc.files.length ? `${doc.files.length} ${doc.files.length === 1 ? 'File' : 'Files'}` : 'Attach'}</button>
        </div>
      </div>

      {on.length > 0 ? (
        <div className="ee-bar is-on" role="toolbar" aria-label="Picked lines">
          <strong>{on.length} {on.length === 1 ? 'line' : 'lines'} selected</strong>
          <span>Set on all:</span>
          {COLUMNS.filter((c) => !c.num && c.key !== 'allocation').map((c) => (setting === c.key
            ? <span key={c.key} className="ee-set">{c.key === 'memo' ? <MemoBox value="" label="Memo on every picked line" onKeep={(v) => v && setAll('memo', v)} onDone={() => setSetting('')} />
              : <FieldPick source={c.source} label={c.key === 'account' ? 'GL Account' : c.label} onPick={(o) => setAll(c.key, o)} onDone={() => setSetting('')} />}</span>
            : <button key={c.key} type="button" className="ee-quiet is-set" onClick={() => setSetting(c.key)}>{c.label}</button>))}
          <i />
          {adds && on.length === 1 && draft.lines.find((l) => l.id === on[0])?.cents > 0 && <button type="button" className="ee-quiet" onClick={() => setSplitting(on[0])}><Split size={14} aria-hidden="true" /> Split</button>}
          {adds && <button type="button" className="ee-quiet" onClick={duplicate}><Copy size={14} aria-hidden="true" /> Duplicate</button>}
          {adds && (!card || on.every((id) => !draft.lines.find((l) => l.id === id)?.record)) && <button type="button" className="ee-quiet is-bad" onClick={() => take(new Set(on))}><X size={14} aria-hidden="true" /> Remove</button>}
          <button type="button" className="ee-quiet" onClick={() => setPicked(new Set())}>Clear</button>
        </div>
      ) : (
        <div className="ee-bar">
          <strong>Lines</strong>
          {adds && <button type="button" className="secondary-btn ee-btn" onClick={() => addLine()}><Plus size={14} aria-hidden="true" /> Add Line</button>}
          {editable && pickable.length > 0 && <button type="button" className="ee-quiet" onClick={() => setPicked(new Set(pickable))}>Select All</button>}
          <i />
          {isNew && editable && draft.header.date && !draft.header.reverse && opened.origin?.kind !== 'reverse' && !own.length && <button type="button" className="ee-quiet is-set" onClick={() => ed.edit((d) => ({ ...d, header: { ...d.header, reverse: firstOfNextMonth(d.header.date) } }))}>Reverse It On {formatDate(firstOfNextMonth(draft.header.date))}</button>}
          {isNew && draft.header.reverse && <span className="ee-reverses">Intacct posts the opposite entry on {formatDate(draft.header.reverse)}.</span>}
          {isNew && editable && draft.lines.length > 1 && <button type="button" className="ee-quiet" onClick={() => setTemplate(true)}>Save As Template</button>}
          {adds && <span className="ee-tip">Paste rows from Excel. Amounts take sums, like =750/3.</span>}
          <ColumnsMenu view={view} />
          {editable && amountsStay && <span>{amountsStay}</span>}
        </div>
      )}

      <div className="ee-body">
        {(note || trouble) && (
          <div className={`ee-note${trouble ? ' is-bad' : ''}`} role={trouble ? 'alert' : 'status'}>{trouble || note}
            {!trouble && missed.length > 0 && <> {missed.slice(0, 8).map((m, i) => <span key={`${m.line}${m.label}${m.value}`}>{i > 0 && ', '}{m.label} <b>{m.value}</b> on line {m.line}</span>)}{missed.length > 8 && ` and ${missed.length - 8} more`}.</>}
            <button type="button" className="ee-quiet" onClick={() => { setNote(''); setMissed([]); setTrouble(''); }}>Dismiss</button>
          </div>
        )}
        {refused && !note && !trouble && (
          <div className="ee-note is-bad" role="alert">
            <PushHelp help={refused.help} error={refused.error} lead={refused.outcome === 'held' ? 'Nothing was sent. ' : 'Intacct did not take it, and nothing changed. '} />
            <button type="button" className="ee-quiet" onClick={() => setRefused(null)}>Dismiss</button>
          </div>
        )}
        <div className="ee-wrap">
          <table className="ee-grid" ref={grid} style={view.own ? { width: cols.reduce((t, c) => t + view.width(c), 32 + 32 + 58), minWidth: '100%' } : { minWidth: cols.reduce((t, c) => t + c.w, 32 + 32 + 58) }}>
            <colgroup><col style={{ width: 32 }} /><col style={{ width: 32 }} />{cols.map((c) => <col key={c.key} style={{ width: view.width(c) }} />)}{view.own && <col />}<col style={{ width: 58 }} /></colgroup>
            <thead>
              <tr>
                <th scope="col" className="ee-c">{editable && <input type="checkbox" aria-label="Select every line" checked={on.length > 0 && on.length === pickable.length} ref={(el) => { if (el) el.indeterminate = on.length > 0 && on.length < pickable.length; }} onChange={(e) => setPicked(new Set(e.target.checked ? pickable : []))} />}</th>
                <th scope="col" className="ee-c">#</th>
                {cols.map((c) => <th key={c.key} data-col={c.key} scope="col" className={c.num ? 'acct-num' : undefined}><span className="ee-grab" title="Drag to move this column" onPointerDown={(e) => startHeadDrag(e, { view: { columns: cols, drop: view.drop }, key: c.key, label: c.label })}>{c.label}</span><ColumnResizer {...view.resizer(c.key, c.label)} /></th>)}{view.own && <th aria-hidden="true" />}
                <th scope="col" className="ee-do" aria-label="Line actions" />
              </tr>
            </thead>
            <tbody>
              {draft.lines.map((l, i) => (
                <tr key={l.id} data-line={l.id} className={[!l.record && !isNew && 'is-new', l.removed && 'is-gone', locks[l.id] && 'is-locked', picked.has(l.id) && 'is-picked'].filter(Boolean).join(' ') || undefined}>
                  <td className="ee-c">{editable && !stays(l) && <input type="checkbox" aria-label={`Select line ${i + 1}`} checked={picked.has(l.id)} onChange={(e) => pick(l.id, e.nativeEvent.shiftKey)} />}</td>
                  <td className="ee-c" title={locks[l.id] || undefined}>{locks[l.id] ? <Lock size={12} aria-label={locks[l.id]} /> : i + 1}{!l.record && !isNew && <b>New</b>}{l.removed && <b className="is-bad">Off</b>}</td>
                  {cols.map((c) => cell(l, c, i + 1))}{view.own && <td />}
                  <td className="ee-do">
                    {l.record && !l.removed && opened.kind === 'gl' && <button type="button" className="ee-icon" aria-label={`Ask My Accountant about line ${i + 1}`} title="Ask My Accountant about this line" onClick={() => setAsking(askLine(l, opened, words))}><MessageCircleQuestion size={14} /></button>}
                    {adds && !l.removed && <button type="button" className="ee-icon" aria-label={`Add a line under line ${i + 1}`} title="Add a line under this one" onClick={() => addLine(l.id)}><Plus size={14} /></button>}
                    {adds && !stays(l) && !(card && l.record) && <button type="button" className="ee-icon" data-x="" aria-label={`Remove line ${i + 1}`} title="Remove this line" onClick={() => take(new Set([l.id]))}><X size={14} /></button>}
                    {editable && l.removed && <button type="button" className="ee-quiet" onClick={() => ed.edit((d) => setLines(d, new Set([l.id]), { removed: false }))}>Keep</button>}
                  </td>
                </tr>
              ))}
              {adds && (
                Array.from({ length: isNew ? Math.max(1, EMPTY_ROWS - draft.lines.length) : 1 }, (_, n) => <tr className="is-blank" data-line={BLANK} key={`blank${n}`}>
                  <td /><td className="ee-c" aria-hidden="true">{draft.lines.length + n + 1}</td>
                  {cols.map((c) => {
                    const p = { label: `${c.label}, new line`, onPaste: (e) => paste(e, BLANK, c.key) };
                    if (c.key === 'allocation') return <td key={c.key} data-k={c.key} />;
                    if (c.num) return <td key={c.key} data-k={c.key} className="acct-num"><MoneyCell {...p} cents={0} onAmount={(v) => { if (v) goOn(addAfter('', (l) => withAmount(l, c.key, v)), c.key); }} /></td>;
                    if (c.key === 'memo') return <td key={c.key} data-k={c.key}><TextCell {...p} value="" onText={(v) => { if (v.trim()) goOn(addAfter('', { memo: v }), c.key); }} /></td>;
                    return <td key={c.key} data-k={c.key}><CodeCell {...p} source={c.source} value="" name="" words={c.key === 'account' && !n ? 'Type to add a line' : ''} look={look} onPick={(o) => { if (o.id) { learn(c.key, o.id, o.name); goOn(addAfter('', { [c.key]: o.id }), c.key); } }} /></td>;
                  })}{view.own && <td />}
                  <td className="ee-do"><button type="button" className="ee-icon" aria-label="Add a line" title="Add a line" onClick={() => addLine()}><Plus size={15} /></button></td>
                </tr>)
              )}
              {card && (
                <tr className="is-locked"><td /><td className="ee-c"><Lock size={12} aria-label="The card's own side" /></td>
                  {cols.map((c) => <td key={c.key} className={c.num ? 'acct-num' : undefined}><span className="ee-words">{{ account: words('account', card.account) || card.account, debit: card.total < 0 ? money(card.total) : '', credit: card.total >= 0 ? money(card.total) : '', location: 'The card, as the bank has it' }[c.key] || ''}</span></td>)}{view.own && <td />}<td className="ee-do" /></tr>
              )}
            </tbody>
            <tfoot>
              <tr className="ee-total"><td /><td />{cols.map((c, i) => <td key={c.key} className={c.num ? 'acct-num' : undefined}>{c.key === 'debit' ? money(tot.debit + (card && card.total < 0 ? -card.total : 0)) : c.key === 'credit' ? money(tot.credit + (card && card.total >= 0 ? card.total : 0)) : i === 0 ? 'Total' : c.key === 'location' ? <span className={owed ? 'is-bad' : 'ee-even'}>{owed ? `Out by ${money(owed)}` : sum.any ? 'In Balance' : ''}</span> : ''}</td>)}{view.own && <td />}<td className="ee-do" /></tr>
            </tfoot>
          </table>
        </div>
        {own.length > 0 && (
          <details className="ee-added">
            <summary>{sum.any ? `Intacct will add ${own.length} due to / due from lines to balance the entities` : `Intacct added ${own.length} lines to balance the entities. They are not yours to change${editable ? '; it writes them again when you post' : ''}`}</summary>
            <table><tbody>{own.map((l) => <tr key={l.key}><td>{l.account ? `${l.account} ${l.title}` : `Due ${l.side < 0 ? 'to' : 'from'}`}</td><td>{l.side > 0 ? money(l.cents) : ''}</td><td>{l.side < 0 ? money(l.cents) : ''}</td><td>{words('location', l.location)}</td><td>{l.memo}</td></tr>)}</tbody></table>
          </details>
        )}

        <ul className="ee-checks" aria-label="Checks">
          {checks.map((c) => <li key={c.key} className={c.ok ? (c.warn ? 'is-warn' : undefined) : 'is-bad'}>{c.ok && !c.warn ? <Check size={14} aria-label="Yes" /> : <b aria-label="Look">!</b>}{c.text}</li>)}
        </ul>
        {adds && owed !== 0 && (
          <div className="ee-look"><span>{card ? 'The lines have to add up to the bank\u2019s charge.' : `${owed > 0 ? 'Credits' : 'Debits'} are ${money(owed)} more than ${owed > 0 ? 'debits' : 'credits'}.`} {isNew ? '' : ' Posting waits until this is right.'}</span>
            <button type="button" className="secondary-btn ee-btn" onClick={() => { focusOn.current = addAfter('', {}, outOf(base, draft)); }}>Put {money(owed)} On A New Line</button></div>
        )}
        {isNew && <EntryBalances draft={draft} words={words} pairs={own} />}
        {live(draft).filter((l) => ed.unusual[l.id] && !l.ok).map((l) => {
          const u = ed.unusual[l.id]; const n = draft.lines.indexOf(l) + 1;
          const mineToo = !l.record || changedKeys(l, was.get(l.record)).size > 0;
          return (
            <div className="ee-look" key={l.id}><span><b>Line {n}:</b> {nameOf('vendor', l.vendor) || l.vendor} at {words('location', l.location)} went to {u.account} {u.title} all {u.count} times before.{mineToo ? ' Pick one before you post.' : ' You have not changed this line, so it does not hold you up.'}</span>
              {!stays(l) && <><button type="button" className="secondary-btn ee-btn" onClick={() => { learn('account', u.account, u.title); put(l.id, 'account', u.account); }}>Use {u.account}</button>
                <button type="button" className="secondary-btn ee-btn" onClick={() => ed.edit((d) => setLines(d, new Set([l.id]), { ok: true }))}>This Is Right</button></>}
            </div>
          );
        })}
      </div>

      {template && <TemplateCard draft={draft} onClose={() => setTemplate(false)} onSave={(t) => ed.flush().then(() => api.saveEntryTemplate(opened.id, t)).then(() => { setTemplate(false); setTrouble(''); setNote(`Saved as the template "${t.name}".`); })} />}
      {side && <SupportHistory opened={opened} doc={doc} ed={ed} editable={editable} words={words} changed={sum.any} onClose={() => setSide(false)} onPutBack={(r) => { ed.replace(r); setSide(false); setNote('The entry as it was, ready to review. Nothing is posted yet.'); }} />}
      {splitting && draft.lines.some((l) => l.id === splitting) && (
        <SplitCard line={draft.lines.find((l) => l.id === splitting)} words={words} nameOf={nameOf} onClose={() => setSplitting('')}
          onSplit={(parts) => { parts.forEach((p) => learn('location', p.location, p.name)); ed.edit((d) => splitLine(d, splitting, parts)); setSplitting(''); setPicked(new Set()); }} />
      )}
      {review && <ReviewCard review={review} opened={opened} draft={draft} doc={doc} pairs={pairsOf(draft, review.sourceEntity, opened.parents, due)} words={words} reason={doc.reason} onClose={() => setReview(null)} onPost={post} onPosting={() => { setReview(null); setPicked(new Set()); }} onPosted={posted} onStopped={() => { setReview(null); ed.open(); }} onNext={onNext} />}
      {asking && createPortal(<div role="presentation" onClick={(e) => e.stopPropagation()}><AskAccountantDialog line={asking} onClose={() => setAsking(null)} onAsked={() => { setAsking(null); setNote('Question sent. It is under Questions in Support & History.'); }} /></div>, document.body)}
    </div>
  );
}

/** The entry's own words, kept when the box is left - one Undo each. */
function HeadBox({ value, was, max, onText, placeholder }) {
  const [q, setQ] = useState(null);
  const settle = () => { if (q !== null && q !== value) onText(q); setQ(null); };
  return <input type="text" placeholder={placeholder} className={value !== was ? 'is-changed' : undefined} value={q ?? value} maxLength={max} title={value !== was ? `Was ${was || 'empty'}` : undefined}
    onChange={(e) => setQ(e.target.value)} onBlur={settle} onKeyDown={(e) => { if (e.key === 'Enter') settle(); else if (e.key === 'Escape' && q !== null) { e.stopPropagation(); setQ(null); } }} />;
}

/** A line as Ask My Accountant takes a question on it: as it stands in Intacct, not as it is being typed. */
function askLine(l, opened, words) {
  const b = opened.base.lines.find((x) => x.record === l.record);
  const ledgerId = Object.entries(opened.ledger || {}).find(([, rec]) => rec === l.record)?.[0] || '';
  const w = (k) => words(k, b[k]);
  return {
    entityCode: b.location, entityName: w('location'), entryId: opened.entryId, entryNo: opened.entryNo, lineId: ledgerId, lineNo: '', accountNo: b.account,
    accountTitle: w('account').replace(`${b.account} `, ''), date: opened.base.header.date, debit: b.side > 0 ? signed(b) / 100 : 0, credit: b.side < 0 ? -signed(b) / 100 : 0,
    description: b.memo || opened.base.header.description, memo: b.memo, journal: opened.journal, party: w('vendor') || w('customer') || w('employee'),
    department: w('department'), vendor: w('vendor'), custom: w('project'), customer: w('customer'), employee: w('employee'), item: w('item'), project: '', docNo: opened.base.header.reference,
  };
}

/** The editor as a sheet of its own, for an entry opened from any Accounting screen. */
export function EntryEditorSheet({ onClose, ...props }) {
  // Post & Start Another: the post goes on by itself on the server, and this sheet opens an empty entry on the same journal.
  const [round, setRound] = useState(0);
  const [full, setFull] = useState(false);
  const close = useRef(onClose);
  const sheet = useRef(null);
  useEffect(() => { close.current = onClose; });
  useEffect(() => {
    // Escape goes to whatever is on top: a cell being typed in, then a card, then this sheet.
    const key = (e) => { if (e.key === 'Escape' && [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].pop() === sheet.current) close.current(); };
    window.addEventListener('keydown', key);
    // The keyboard comes into the sheet, and goes back to where it was after.
    const from = document.activeElement;
    sheet.current?.focus({ preventScroll: true });
    return () => { window.removeEventListener('keydown', key); from?.focus?.({ preventScroll: true }); };
  }, []);
  return createPortal(
    <div className="modal-overlay" role="presentation" onClick={(e) => e.stopPropagation()}>
      <aside ref={sheet} className="modal-content nx-popup ama-sheet ee-sheet" role="dialog" aria-modal="true" aria-label={props.fresh ? 'New Journal Entry' : 'Edit Entry'} tabIndex={-1} style={{ width: full ? '100vw' : 'max(85vw, min(1200px, 100vw))', maxWidth: '100vw' }}>
        <EntryEditor key={round} {...props} wide={{ on: full, toggle: () => setFull((v) => !v) }} fresh={round ? { journal: props.fresh?.journal || '' } : props.fresh} onClose={onClose} onNext={props.fresh ? () => { props.onPosted?.(); setRound((n) => n + 1); } : null} />
      </aside>
    </div>, document.body);
}
