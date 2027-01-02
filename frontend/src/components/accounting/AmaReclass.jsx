import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Pencil, Send, Undo2, X } from 'lucide-react';
import { api } from '../../api';
import { useRightAway } from './rightAway';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { formatAmount } from './Amount';
import { control } from './reportControls';
import { Chip } from './LoanSetupDialog';
import { downloadBlob, isHistoricalEntity } from './reportModel';
import { AvatarName, RECORD_SHEET_WIDTH } from '../../tasks/components';
import { useBackdropClose } from './LoanDialogs';
import { LineFacts } from './AskAccountantDialog';
import { AMA_GL_PICKER_LIMIT, AMA_OFFSET_BATCH, AMA_OFFSET_DISPLAY, AMA_RECLASS_MODE_DEFAULT } from './assumptions';
import { dialog } from '../../ui/dialog';
import { HOLD_MAJOR_MS, HOLD_RECORD_MS } from '../../ui/HoldButton';
import { EdgeTable } from './columnEdges';
import { putAway, usePushNow, waitForPush } from './pushJobs';
import SideScroll from '../../ui/SideScroll';

// AMA, change request 13 (Charmi, Oct 22 call):
//   - Other Side: the account(s) the money came from or went to, read from
//     the line's journal entry, on the first screen (no two clicks).
//   - Note (Nexus Note until Neil, 12/22/2026: "Change Nexus Note to Note"): typed in the grid, saved per line, seen by the bookkeeper.
//     It stays in Nexus - nothing sends it to Intacct.
//   - Memo (Neil, 12/02/2026: "the memo would be able to go back to
//     Intacct"): the line's own memo, corrected in the same dialog as the GL
//     and through the same bookkeeper review, preview and push - with a GL
//     change or by itself.
//   - GL Reclass: pick the GL (and a vendor or customer); it waits for the
//     bookkeeper, who changes it, sends it back, or approves and pushes it.
//     Nobody else can push (34:42: "Neil should not be able to push").
//   - Neil, 23 Oct: the push EDITS THE ORIGINAL entry, previewed first, a
//     few lines at a time (the server's limit) - PreviewTable / usePushFlow /
//     PushBatchDialog below.
// The defaults still to be confirmed are in ./assumptions.js.

const bad = { border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 };
const fieldLabel = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const small = { fontSize: 13, height: 30, padding: '0 12px' };

export const AWAITING = 'Awaiting Bookkeeper';
export const CHECK = 'Check In Intacct';
export const RECLASS_TONE = { [AWAITING]: 'wait', 'Sent Back': 'bad', Pushing: 'brand', Pushed: 'ok', [CHECK]: 'bad' };
/** All of the change is already in Intacct and only its bank match is left to
 *  check (the server's word): never offered for another push. */
export const inIntacct = (rv) => rv?.status === CHECK && !!rv.pushHelp?.inIntacct;
const UUID = /^[0-9a-f-]{36}$/i;

/** What the reclass chip says: Pushed reads as where it went. */
export function reclassLabel(rv) {
  if (!rv?.status) return '';
  if (rv.status === 'Pushed') return rv.pushMode === 'edit' ? 'Edited In Intacct' : rv.pushMode === 'intacct' ? 'Pushed To Intacct' : 'Approved For Import';
  // A bookkeeper's own change needs no approval (Neil, 12/17/2026): the
  // server says so with readyToPush; the status underneath is unchanged.
  if (rv.status === AWAITING && rv.readyToPush) return 'Ready to Push';
  return rv.status;
}

/** The line as the server keys it (Notes and the reclass). */
export function lineBody(r) {
  return {
    entityCode: r.entityCode || '', entryId: r.entryId || '', entryNo: r.entryNo || '', lineId: r.lineId || '',
    accountNo: r.accountNo || '', accountTitle: r.accountTitle || '', date: r.date || '', amount: Number(r.amount) || 0,
    description: r.memo || r.description || '',
    // A question's snapshot keeps "4100 Storage"; the bare code goes on the reclass entry.
    departmentId: r.departmentId || String(r.department || '').split(' ')[0] || '',
  };
}

/** The other side of one row from its entry's offsets: the accounts on the
 *  opposite side of the line (all of the entry's other accounts when none
 *  is), never the row's own account. {shown, all} - `shown` is the largest
 *  only or every one, per AMA_OFFSET_DISPLAY; null while unread; {error}. */
export function pickOffsets(row, entry, display = AMA_OFFSET_DISPLAY) {
  if (!entry) return null;
  if (entry.error) return { error: entry.error, shown: [], all: [] };
  // The server nets per account AND entity; a card posted on lines in two
  // entities came back twice ("22201 ...; 22201 ..."). One account, one name.
  const byAcct = new Map();
  for (const o of entry.offsets || []) {
    if (o.accountNo === row.accountNo) continue;
    const m = byAcct.get(o.accountNo);
    if (!m) byAcct.set(o.accountNo, { ...o, amount: Number(o.amount) || 0 });
    else {
      m.amount = Math.round((m.amount + (Number(o.amount) || 0)) * 100) / 100;
      if (o.entityCode && !String(m.entityCode || '').split(', ').includes(o.entityCode)) m.entityCode = m.entityCode ? `${m.entityCode}, ${o.entityCode}` : o.entityCode;
    }
  }
  const list = [...byAcct.values()].filter((o) => o.amount).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  const amt = Number(row.amount) || 0;
  const opposite = list.filter((o) => !amt || Math.sign(Number(o.amount) || 0) === -Math.sign(amt));
  const all = opposite.length ? opposite : list;
  return { shown: display === 'all' ? all : all.slice(0, 1), all, hidden: entry.hidden || 0 };
}

/** A row's Other Side from the offsets read so far (`map`: entry id ->
 *  answer). A row with no entry to read has none. */
export function sideFor(row, map) {
  if (!row.entryId || !UUID.test(row.entryId)) return { error: '', shown: [], all: [] };
  return pickOffsets(row, map?.[row.entryId]);
}

const acct = (o) =>`${o.accountNo}${o.accountTitle ? ` ${o.accountTitle}` : ''}`;

/** The Other Side as text (filters, export): every account on that side. */
export function otherSideText(side) {
  return side && !side.error ? side.all.map(acct).join('; ') : '';
}

const readOffsets = (ids) => {
  const batches = [];
  for (let i = 0; i < ids.length; i += AMA_OFFSET_BATCH) batches.push(ids.slice(i, i + AMA_OFFSET_BATCH));
  return Promise.all(batches.map((b) => api.getAskOffsets(b)
    .then((d) => ({ ...(d?.offsets || {}), ...Object.fromEntries(Object.entries(d?.errors || {}).map(([k, v]) => [k, { error: v }])) }))
    .catch((e) => Object.fromEntries(b.map((k) => [k, { error: e?.message || 'Could not read the entry.' }])))))
    .then((parts) => Object.assign({}, ...parts));
};

/** The entry ids of some rows that have an entry to read and are not in `map`. */
export const missingEntries = (rows, map) => [...new Set((rows || []).map((r) => r.entryId).filter((id) => id && UUID.test(id) && !(id in (map || {}))))];

/** Offsets per entry id: `load(rows)` reads the entries not read yet (the
 *  page on screen), `ensure(rows)` does the same and answers the whole map
 *  (the export). An entry read once is kept. */
export function useOffsets() {
  const [map, setMap] = useState({});
  const ensure = async (rows) => {
    const ids = missingEntries(rows, map);
    if (!ids.length) return map;
    const got = await readOffsets(ids);
    setMap((m) => ({ ...m, ...got }));
    return { ...map, ...got };
  };
  return { map, load: ensure, ensure };
}

/** The Other Side cell. */
export function OtherSideCell({ side }) {
  if (side === undefined || side === null) return <div className="nx-skel" style={{ height: 12, borderRadius: 4, width: 120 }} aria-label="Reading the other side" />;
  if (side.error || !side.all.length) return <span style={{ color: 'var(--text-muted)' }} title={side.error || 'No other account on this entry'}>-</span>;
  const more = side.all.length - side.shown.length;
  const tip = side.all.map((o) => `${acct(o)}  ${o.amount < 0 ? `(${formatAmount(-o.amount)})` : formatAmount(o.amount)}${o.entityCode ? `  ${o.entityCode}` : ''}`).join('\n');
  return (
    <span title={tip}>
      {side.shown.map((o, i) => <span key={`${o.accountNo}-${o.entityCode}`}>{i ? '; ' : ''}<span className="acct-code">{o.accountNo}</span>{o.accountTitle}</span>)}
      {more > 0 && <span style={{ color: 'var(--text-muted)' }}> +{more} more</span>}
    </span>
  );
}

/** A reclass that was only a memo and is already in Intacct: the line still
 *  sits on the AMA account, so its GL is still to pick. */
export const memoOnlyDone = (rv) => !!rv && rv.status === 'Pushed' && !rv.toAccount;

/** The line's memo as it reads in Intacct once everything pushed has landed. */
export const memoNow = (row) => (row.reclass?.status === 'Pushed' && row.reclass.newMemo ? row.reclass.newMemo : (row.memo || ''));

/** What a review sets for one column ('memo' or a LINE_FIELDS kind), as text. */
function pendingText(rv, kind) {
  if (!rv) return '';
  if (kind === 'memo') return rv.newMemo || '';
  return idName(picksOf(rv)[kind]);
}

/** A column of a line that can be changed (the memo, the vendor, ...): its
 *  value, a new one waiting on the bookkeeper in words beside it, and the
 *  pencil (shown on hover) that opens the change dialog. */
export function FieldCell({ row, kind, text, onOpen }) {
  const rv = row.reclass;
  const next = pendingText(rv, kind);
  const waiting = next && rv.status !== 'Pushed' ? rv : null;
  const shownText = waiting || !next ? text : next;
  const label = kind === 'memo' ? 'memo' : (FIELD_LABEL[kind] || kind).toLowerCase();
  const tip = waiting ? `In Intacct now: ${text || '(none)'}\nProposed: ${next} - ${reclassLabel(waiting)}` : shownText || undefined;
  return (
    <span title={tip} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
        {waiting ? next : shownText || <span style={{ color: 'var(--text-muted)' }}>-</span>}
        {waiting && <span style={{ color: waiting.status === 'Sent Back' ? 'var(--bad-fg, #dc2626)' : 'var(--text-secondary)' }}> - {reclassLabel(waiting)}</span>}
      </span>
      {onOpen && (
        <button type="button" className="ama-edit" onClick={(e) => { e.stopPropagation(); onOpen(row); }} onKeyDown={(e) => e.stopPropagation()}
          aria-label={`Change the ${label} for ${row.entryNo || row.accountNo || 'line'}`} title={`Change the ${label} in Intacct (goes to the bookkeeper)`}
          style={{ background: 'none', border: 'none', padding: 2, cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex', flexShrink: 0 }}>
          <Pencil size={13} />
        </button>
      )}
    </span>
  );
}

/** The Memo column. */
export function MemoCell({ row, onOpen }) {
  return <FieldCell row={row} kind="memo" text={row.memo || row.cardMemo || ''} onOpen={onOpen} />;
}

/** The Note, typed in the grid; saved when the box loses focus or on Enter.
 *  It stays in Nexus - never sent to Intacct.
 *  Keyed by the row and its saved note, so a reload shows the stored text. */
export function NoteCell({ row, onSaved }) {
  const [v, setV] = useState(row.note || '');
  const { error: err, clear, put } = useRightAway(row.note || '', { fail: 'Could not save the note.', what: `The note on ${row.entryNo || 'the line'}` });
  const save = () => {
    const note = v.trim();
    if (note === (row.note || '').trim()) return;
    put(note, () => api.saveAskNote({ ...lineBody(row), note }).then((rv) => onSaved?.(row, rv)));
  };
  return (
    <input type="text" value={v} maxLength={4000} onChange={(e) => { setV(e.target.value); clear(); }} onBlur={save}
      onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') e.currentTarget.blur(); }}
      aria-label={`Note for ${row.entryNo || row.accountNo || 'line'}`} placeholder="Add a Note" title={err || v || 'Stays in Nexus - not sent to Intacct'}
      style={{ ...control, height: 26, width: '100%', minWidth: 180, boxSizing: 'border-box', fontSize: 13, ...(err ? { borderColor: 'var(--bad-fg, #dc2626)' } : {}) }} />
  );
}

/** The GL Reclass cell: one click opens the picker. */
export function ReclassCell({ row, onOpen, canMoveGl = true }) {
  // A change pushed without a GL move leaves the GL still to pick.
  const rv = memoOnlyDone(row.reclass) ? null : row.reclass;
  const what = rv ? (rv.toAccount || changeSummary(rv)) : '';
  return (
    <button type="button" className="acct-drill" onClick={(e) => { e.stopPropagation(); onOpen(row); }} onKeyDown={(e) => e.stopPropagation()}
      aria-label={rv ? `GL reclass ${what} ${reclassLabel(rv)}` : canMoveGl ? `Pick GL Account for ${row.entryNo || 'line'}` : `Change ${row.entryNo || 'line'}`}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, whiteSpace: 'nowrap' }}>
      {rv ? <>{rv.toAccount ? <span className="acct-code">{rv.toAccount}</span> : <span>{what}</span>}
        <span style={{ color: rv.status === 'Sent Back' || rv.status === CHECK ? 'var(--bad-fg, #dc2626)' : rv.status === 'Pushed' ? 'var(--ok-fg, #15803d)' : 'var(--text-secondary)' }}>{reclassLabel(rv)}</span></>
        : canMoveGl ? 'Pick GL Account' : 'Change This Line'}
    </button>
  );
}

/** The GL accounts a typed number or word finds: the account numbers that
 *  START with what is typed first, then the rest that contain it, in chart
 *  order. An AMA account and the line's own account are never offered. */
export function glMatches(accounts, typed, { skip = new Set(), limit = AMA_GL_PICKER_LIMIT } = {}) {
  const q = plain(String(typed || '').trim());
  const list = (accounts || []).map((a) => ({ id: String(a.code), name: a.title || '' })).filter((o) => !skip.has(o.id) && matches(o, q));
  if (!q) return list.slice(0, limit);
  const lead = list.filter((o) => plain(o.id).startsWith(q));
  const rest = list.filter((o) => !plain(o.id).startsWith(q));
  return [...lead, ...rest].slice(0, limit);
}

/** May this person change the line's pick from the cell? The server's rule
 *  (routers/accounting_ask_review.propose): nothing on its way to Intacct,
 *  and a pick with the bookkeeper only by a bookkeeper. */
export function cellEditable(rv, isBookkeeper) {
  const status = rv?.status || '';
  return !status || memoOnlyDone(rv) || status === 'Sent Back' || (status === AWAITING && !!isBookkeeper);
}

/** Pick GL Account, typed in the cell (Neil, 12/17/2026: "it should allow us
 *  to type the GL account number and it should show the dropdown list within
 *  the cell itself" - and a pick saves right away). The list drops from the
 *  cell (drawn over the page, so the table's scroll box never cuts it off);
 *  a pick is the same proposal the Change This Line sheet saves, keeping
 *  whatever else the line's proposal already changes. The other fields stay
 *  in the sheet, behind More. */
export function GlCell({ row, isBookkeeper, reclassMode = AMA_RECLASS_MODE_DEFAULT, skip, onSaved, onMore }) {
  const rv = row.reclass || null;
  const fresh = memoOnlyDone(rv);
  const kept = rv && !fresh && rv.toAccount ? { id: rv.toAccount, name: rv.toAccountTitle || '' } : null;
  // The pick reads as made at once and is saved behind (rightAway.js).
  const { value: current, waiting, error, clear, put } = useRightAway(kept, { fail: 'Could not save the GL account.', what: `The GL account of ${row.entryNo || 'the line'}` });
  const latest = useRef(rv);
  useEffect(() => { latest.current = rv; }, [rv]);
  const shownText = current ? `${current.id}${current.name ? ` ${current.name}` : ''}` : '';
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const [box, setBox] = useState(null);
  const [at, setAt] = useState(null);
  const moved = useRef(false);      // an arrow key has picked a line of the open list
  // The chart is read the first time a cell opens, once for every cell.
  const gl = useGlAccounts(open);
  const skipSet = useMemo(() => new Set([...(skip || []), row.accountNo || '']), [skip, row.accountNo]);
  const shown = useMemo(() => glMatches(gl?.accounts, q, { skip: skipSet }), [gl, q, skipSet]);
  const place = () => {
    if (!box) return;
    const r = box.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    const up = below < 240 && r.top > below;
    const width = Math.min(Math.max(r.width, 300), window.innerWidth - 16);
    // Kept inside the window: a cell near the right edge opens its list leftward.
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    setAt({ left, width, ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
  };
  useEffect(() => {
    if (!open) return undefined;
    place();
    // The table scrolls under the list: close it rather than leave it floating.
    const close = (e) => { if (!(e?.target?.closest && e.target.closest('[data-gl-list]'))) setOpen(false); };
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, box]);
  useEffect(() => { setHi(0); }, [q]);

  const save = (o) => {
    setOpen(false);
    setQ('');
    if (current?.id === o.id) return;
    put({ id: o.id, name: o.name || '' }, () => send(o));
  };
  const send = (o) => {
    const was = latest.current;                    // the line as the last pick left it
    const blank = memoOnlyDone(was);
    const picks = blank ? {} : picksOf(was);
    let party = { partyKind: '', partyId: '', partyName: '' };
    let fields = picks;
    if (reclassMode === 'new_entry') {
      const k = picks.vendor ? 'vendor' : picks.customer ? 'customer' : '';
      party = { partyKind: k, partyId: k ? picks[k].id : '', partyName: k ? picks[k].name : '' };
      fields = {};
    }
    return api.proposeAskReclass({
      ...lineBody(row), toAccount: o.id, toAccountTitle: o.name || '', ...party, fields,
      memo: blank ? '' : (was?.reclassMemo || ''), newMemo: blank ? '' : (was?.newMemo || ''),
    }).then((next) => { latest.current = next; onSaved?.(row, next); });
  };
  const keys = (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((h) => (moved.current || q.trim() ? Math.min(h + 1, shown.length - 1) : 0)); moved.current = true; }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moved.current = true; setHi((h) => Math.max(h - 1, 0)); }
    // Enter takes an account only after something was typed or an arrow moved to
    // one: on its own it is "next", and it saved the chart's first account.
    else if (e.key === 'Enter') { e.preventDefault(); if (open && shown[hi] && (q.trim() || moved.current)) save(shown[hi]); else setOpen(false); }
    else if (e.key === 'Escape') { setOpen(false); setQ(''); e.currentTarget.blur(); }
  };
  const label = rv?.status && !fresh && !waiting ? reclassLabel(rv) : '';
  const tone = rv?.status === 'Sent Back' || rv?.status === CHECK ? 'var(--bad-fg, #dc2626)' : rv?.status === 'Pushed' ? 'var(--ok-fg, #15803d)' : 'var(--text-secondary)';
  const list = open && at && (
    <div role="listbox" data-gl-list aria-label="GL account choices" onMouseDown={(e) => e.preventDefault()} onClick={(e) => e.stopPropagation()}
      style={{ position: 'fixed', left: at.left, width: at.width, ...(at.top != null ? { top: at.top } : { bottom: at.bottom }), zIndex: 1200, maxHeight: 240, overflowY: 'auto',
        background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 8, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(15, 23, 42, 0.14))' }}>
      {gl === null ? <div className="nx-skel" style={{ height: 30, margin: 8 }} />
        : gl.error ? <div style={{ padding: 8, fontSize: 13, color: 'var(--text-secondary)' }}>{gl.error}</div>
          : !shown.length ? <div style={{ padding: 8, fontSize: 13, color: 'var(--text-muted)' }}>No GL account matches {q.trim() ? `"${q.trim()}"` : ''}.</div>
            : shown.map((o, i) => (
              <div key={o.id} id={`gl-${row.id}-${o.id}`} role="option" aria-selected={i === hi} tabIndex={-1} onMouseEnter={() => setHi(i)} onClick={() => save(o)}
                style={{ padding: '5px 10px', fontSize: 13, cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', background: i === hi ? 'var(--bg-secondary)' : undefined }}>
                <span className="acct-code">{o.id}</span>{o.name}
              </div>
            ))}
    </div>
  );
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }} onClick={(e) => e.stopPropagation()}>
      <input ref={setBox} type="text" role="combobox" aria-expanded={!!open} aria-autocomplete="list" autoComplete="off" spellCheck={false}
        aria-activedescendant={open && shown[hi] ? `gl-${row.id}-${shown[hi].id}` : undefined}
        aria-label={`Pick GL Account for ${row.entryNo || row.accountNo || 'line'}`}
        value={open ? q : shownText} placeholder="Type a GL number"
        title={error || (current ? shownText : 'Type a GL number or name, then pick it from the list')}
        onFocus={() => { moved.current = false; setHi(0); setQ(''); setOpen(true); }} onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => { setQ(e.target.value); setOpen(true); clear(); }} onKeyDown={keys}
        style={{ ...control, height: 26, fontSize: 13, flex: '1 1 auto', minWidth: 120, width: '100%',
          ...(current && !open ? { fontWeight: 600 } : null), ...(error ? { borderColor: 'var(--bad-fg, #dc2626)' } : null) }} />
      {label && <span style={{ fontSize: 12, color: tone, whiteSpace: 'nowrap' }}>{label}</span>}
      {error && <span role="alert" style={{ fontSize: 12, color: 'var(--bad-fg, #dc2626)', whiteSpace: 'nowrap' }} title={error}>Not Saved</span>}
      {onMore && (
        <button type="button" className="acct-note-why" onClick={(e) => { e.stopPropagation(); onMore(row); }} onKeyDown={(e) => e.stopPropagation()}
          aria-label={`More changes to ${row.entryNo || 'line'}`} title="Change the location, department, memo or another field" style={{ whiteSpace: 'nowrap', fontSize: 12 }}>More</button>
      )}
      {typeof document !== 'undefined' && list ? createPortal(list, document.body) : null}
    </span>
  );
}

let glCache = null;
export function useGlAccounts(on = true) {
  const [state, setState] = useState(() => (glCache ? { accounts: glCache, error: '' } : null));
  useEffect(() => {
    if (glCache || !on) return undefined;
    let alive = true;
    api.getAskGlAccounts().then((d) => { glCache = d?.accounts || []; if (alive) setState({ accounts: glCache, error: '' }); })
      .catch((e) => { if (alive) setState({ accounts: [], error: e?.message || 'Could not read the chart of accounts.' }); });
    return () => { alive = false; };
  }, [on]);
  // The cache answers even when this box asked before the list came back.
  return glCache ? { accounts: glCache, error: '' } : state;
}

/** Vendors or customers matching what is typed (Vendors & Customers' list). */
export function usePartners(kind, q) {
  const [res, setRes] = useState({ key: '', list: [], error: '' });
  const key = `${kind}|${q.trim()}`;
  useEffect(() => {
    if (!kind) return undefined;
    let alive = true;
    const t = setTimeout(() => {
      api.getAccountingPartners(kind, q.trim())
        .then((d) => { if (alive) setRes({ key, list: (d?.partners || []).slice(0, 40), error: '' }); })
        .catch((e) => { if (alive) setRes({ key, list: [], error: e?.message || 'Could not read the list.' }); });
    }, 250);
    return () => { alive = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return { ...res, loading: !!kind && res.key !== key };
}

// ── Preview, then push (CR-13 rework, Neil 23 Oct) ─────────────────────────
// "The push should edit the original ... CAREFUL TO GET THIS RIGHT". The
// server reads each Intacct entry in full and answers exactly what a push
// would change; Push is offered only once that preview is on screen and
// pushes exactly it (the server refuses anything else).
// A preview is read to check exactly what changes: its cells wrap instead of
// ending in "..." (12/21/2026: "Location: 30001 -> 301", "Department: 9500 -> 1(").
const wrapCell = { whiteSpace: 'normal', overflowWrap: 'anywhere' };
const party = (before, after) => (before === after ? (before || '-') : `${before || '(none)'} -> ${after || '(none)'}`);

/** What a preview holds back, in words ('' when every line can go). */
function heldWords(preview) {
  const held = (preview?.heldIds || []).length;
  if (!held) return '';
  const go = (preview.pushIds || []).length;
  const lines = (n) => `${n} ${n === 1 ? 'line' : 'lines'}`;
  if (!go) return `None of these lines can be pushed - each entry says why below. Nothing will be sent.`;
  return `Push sends ${go} of ${go + held} lines. ${lines(held)} with a problem shown in red ${held === 1 ? 'stays' : 'stay'} waiting and ${held === 1 ? 'is' : 'are'} not sent.`;
}

/** One preview: per entry, each changed line before -> after, and anything
 *  that stops the push. */
export function PreviewTable({ preview }) {
  if (!preview) return null;
  return (
    <div style={{ display: 'grid', gap: 8 }} aria-label="Push preview">
      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
        {preview.live
          ? 'Push edits these original entries in Intacct. Only the fields shown below change on these lines; every amount, every other field and every other line stays exactly as it is.'
          : 'The Intacct push is switched off on this server: Push runs every check and records what it would send. Nothing changes in Intacct.'}
        {preview.source === 'ledger' ? ' Read from the Nexus ledger copy (Intacct is not set up here).' : ' Read from Intacct just now.'}
      </div>
      {heldWords(preview) && <div role="status" style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{heldWords(preview)}</div>}
      {(preview.entries || []).map((e) => (
        <div key={e.key} style={{ border: '1px solid var(--border-color)', borderRadius: 8, overflow: 'hidden' }}>
          <div style={{ padding: '6px 10px', fontSize: 13, background: 'var(--bg-secondary)', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <strong>Entry {e.entryNo || e.key}</strong>
            {e.journal && <span>{e.journal}</span>}
            {e.date && <span>{formatDate(e.date)}</span>}
            {e.state && <span>{e.state}</span>}
            <span style={{ color: 'var(--text-muted)' }}>{e.lineCount} lines · Intacct record {e.key}</span>
            {e.alreadyDone && <Chip tone="ok">Already Done In Intacct</Chip>}
            {(e.problems || []).length > 0 && preview.previewId && <span style={{ color: 'var(--bad-fg, #dc2626)' }}>Stays Waiting - Not Pushed</span>}
          </div>
          {e.update?.kind === 'card' && (
            <div style={{ padding: '6px 10px', fontSize: 13 }}>
              A credit card summary entry: the change goes on credit card transaction {e.update.recordId || e.update.recordNo}, and Intacct makes the summary again.
            </div>
          )}
          {e.update?.sourceEntity && (
            <div style={{ padding: '6px 10px', fontSize: 13 }}>
              This moves money between two entities. It goes as an inter-entity entry from {e.update.sourceEntity}, and Intacct adds the lines that balance each entity.
            </div>
          )}
          {(e.problems || []).length > 0 && (
            <div role="alert" style={{ ...bad, border: 'none', borderRadius: 0 }}>{e.problems.map((p) => <div key={p}>{p}</div>)}</div>
          )}
          <SideScroll><EdgeTable edges="ama-reclass" className="acct-lines" style={{ width: '100%', fontSize: 13 }}>
            <thead><tr><th>Line</th><th>Account</th><th>Vendor</th><th>Customer</th><th>Memo</th><th>Other Fields</th><th className="acct-num">Amount (Unchanged)</th></tr></thead>
            <tbody>
              {(e.changes || []).map((c) => (
                <tr key={c.reviewId}>
                  <td>{c.lineNo}</td>
                  <td style={wrapCell}>{c.accountAfter && c.accountAfter !== c.accountBefore
                    ? <><span className="acct-code">{c.accountBefore}</span>{c.accountBeforeTitle} {'->'} <strong><span className="acct-code">{c.accountAfter}</span>{c.accountAfterTitle}</strong></>
                    : <><span className="acct-code">{c.accountBefore}</span>{c.accountBeforeTitle}</>}</td>
                  <td style={wrapCell}>{party(c.vendorBefore, c.vendorAfter)}</td>
                  <td style={wrapCell}>{party(c.customerBefore, c.customerAfter)}</td>
                  <td style={wrapCell}>{c.memoAfter === undefined || c.memoAfter === c.memoBefore ? (c.memoBefore || '-') : <>{c.memoBefore || '(none)'} {'->'} <strong>{c.memoAfter}</strong></>}</td>
                  <td style={wrapCell}>{(c.fields || []).length ? c.fields.map((f) => <div key={f.kind}>{f.label}: {f.before || '(none)'} {'->'} <strong>{f.after}{f.afterName ? ` ${f.afterName}` : ''}</strong></div>) : '-'}</td>
                  <td className="acct-num">{c.amount < 0 ? `(${formatAmount(-c.amount)})` : formatAmount(c.amount)}</td>
                </tr>
              ))}
            </tbody>
          </EdgeTable></SideScroll>
        </div>
      ))}
    </div>
  );
}

/** Preview and push some reclasses (ids): the preview loads, Push sends
 *  exactly it. `onDone(result)` after a push. */
export function usePushFlow(onDone, onStart) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const on = useRef(true);
  useEffect(() => { on.current = true; return () => { on.current = false; }; }, []);
  const load = (ids) => {
    setBusy('preview'); setError(''); setPreview(null); setResult(null);
    return api.previewAskPush(ids).then((p) => { setPreview({ ...p, ids }); return p; })
      .catch((e) => { setError(e?.message || 'Could not preview the change.'); return null; }).finally(() => setBusy(''));
  };
  const push = () => {
    if (!preview?.previewId) return Promise.resolve(null);
    setBusy('push'); setError('');
    // Answered at once; the server sends exactly the preview and the result comes when Intacct confirmed.
    return api.startAskPush({ previewId: preview.previewId, ids: preview.pushIds || preview.ids })
      .then(({ job }) => {
        setPreview(null); onStart?.();
        waitForPush(job.id).then((end) => { setResult(end); onDone?.({ ...end, review: end.reviews?.length === 1 ? end.reviews[0] : undefined }); if (on.current) putAway(end); });
        return job;
      })
      .catch((e) => { const msg = `Nothing was sent. ${e?.message || 'The push could not be started.'}`; setError(msg); setPreview(null); onDone?.(null, msg); return null; })
      .finally(() => setBusy(''));
  };
  return { preview, busy, error, result, load, push, reset: () => { setPreview(null); setResult(null); setError(''); } };
}

/** How far a push is - one quiet line. The push goes on without this screen. */
export function PushProgress({ progress, busy }) {
  if (!progress || !busy) return null;
  return (
    <div role="status" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
      <span style={{ color: 'var(--wk-live-ink, #c2410c)', fontWeight: 600 }}>Pushing {progress.done} of {progress.total} {progress.total === 1 ? 'line' : 'lines'}.</span>{' '}
      You can keep working or leave this page. A line reads Pushed only once Intacct confirms it, and one that does not go through comes back with the reason.
    </div>
  );
}

/** Pushes pressed on this screen or an earlier one: how far they are, then how they ended. */
export function PushesUnderWay({ onDone }) {
  const flow = usePushNow(onDone, { resume: true });
  return <><PushProgress progress={flow.progress} busy={flow.busy} /><PushResult result={flow.result} /></>;
}

// A live push edits the books in Intacct: press and hold (11/11/2026 Accounting
// pass, picture 10). One reclass holds HOLD_RECORD_MS, several HOLD_MAJOR_MS.
export const holdPush = (count, go) => dialog.confirm(
  count > 1 ? `Push ${count} reclass changes to Intacct? This edits the books and cannot be taken back here.` : 'Push this reclass to Intacct? This edits the books and cannot be taken back here.',
  { title: 'Push To Intacct?', hold: true, holdMs: count > 1 ? HOLD_MAJOR_MS : HOLD_RECORD_MS, confirmText: 'Push To Intacct', doneText: 'Pushing', holdIcon: Send, onConfirm: go });

const OUTCOME = { edited: 'Edited in Intacct', already_done: 'Already done in Intacct - marked pushed', dry_run: 'Recorded what would be sent (push switched off)', failed: 'Did not go through', stale: 'Changed in Intacct since the preview - nothing sent', unconfirmed: 'Check it in Intacct', not_tried: 'Not tried', held: 'Held - nothing was sent' };

const OK_OUTCOMES = ['edited', 'already_done', 'dry_run'];

/** A push error in words: what happened, how to fix it, and Intacct's own
 *  message behind a link (Visesh, 12/23/2026). `help` is the server's
 *  (ama_push_help.explain) - the one place the words are written. */
export function PushHelp({ help, error, lead = '', tone = 'var(--bad-fg, #dc2626)' }) {
  const [open, setOpen] = useState(false);
  if (!help && !error) return null;
  const { what, fix, raw } = help || { what: error };
  return (
    <span style={{ display: 'block', fontSize: 13, overflowWrap: 'anywhere' }}>
      <span style={{ color: tone }}>{lead}{what}</span>
      {fix && <span style={{ display: 'block', color: 'var(--text-primary)' }}><strong>How to fix it: </strong>{fix}</span>}
      {raw && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
          style={{ display: 'block', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 12, color: 'var(--text-secondary)', textDecoration: 'underline' }}>
          {open ? "Hide Intacct's Message" : "Intacct's Message"}
        </button>
      )}
      {raw && open && <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)' }}>{raw}</span>}
    </span>
  );
}
export function PushResult({ result }) {
  if (!result) return null;
  const rows = result.results || [];
  const ok = rows.filter((x) => OK_OUTCOMES.includes(x.outcome)).length;
  const shown = rows.length > 8 ? rows.filter((x) => !OK_OUTCOMES.includes(x.outcome)) : rows;
  return (
    <div role="status" style={{ fontSize: 13, display: 'grid', gap: 2 }}>
      {rows.length > 8 && <div>{ok} of {rows.length} entries went through{rows.length - ok ? ` - ${rows.length - ok} did not, listed below` : ''}.</div>}
      {shown.map((x) => (
        <div key={x.key} style={{ color: OK_OUTCOMES.includes(x.outcome) ? 'var(--ok-fg, #15803d)' : 'var(--bad-fg, #dc2626)', padding: x.error ? '2px 0 4px' : 0 }}>
          {x.error
            ? <PushHelp help={x.help} error={x.error} lead={`Entry ${x.entryNo || x.key}: ${OUTCOME[x.outcome] || x.outcome}. `} />
            : <>Entry {x.entryNo || x.key}: {OUTCOME[x.outcome] || x.outcome}</>}
        </div>
      ))}
    </div>
  );
}

/** Push several awaiting reclasses at once - never more than the server's
 *  limit (1, then 4, then 10 as the team validates). */
export function PushBatchDialog({ rows, limit, live, onClose, onDone }) {
  const [picked, setPicked] = useState([]);
  const flow = usePushFlow(onDone);
  const backdrop = useBackdropClose(onClose);
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= limit ? p : [...p, id]));
  const body = (
    <div className="modal-overlay" role="presentation" {...backdrop}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label="Push Reclasses" style={{ width: 'max(72vw, 420px)', maxWidth: '100vw', display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>Push Reclasses To Intacct</h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
              Pick up to {limit} {limit === 1 ? 'line' : 'lines'}, preview exactly what changes on the original entries, then push.{live ? '' : ' The Intacct push is switched off on this server - a push only records what it would send.'}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '12px 24px', display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {flow.error && <div role="alert" style={bad}>{flow.error}</div>}
          <PushResult result={flow.result} />
          <div className="nx-fill" style={{ border: '1px solid var(--border-color)', borderRadius: 8, overflowY: 'auto', minHeight: 120 }}>
            {!rows.length ? <div style={{ padding: 10, fontSize: 13, color: 'var(--text-muted)' }}>No reclass is awaiting the bookkeeper.</div> : rows.map((r) => (
              <label key={r.reclass.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 10px', fontSize: 13, borderBottom: '1px solid var(--border-color)' }}>
                <input type="checkbox" checked={picked.includes(r.reclass.id)} disabled={!picked.includes(r.reclass.id) && picked.length >= limit}
                  onChange={() => { toggle(r.reclass.id); flow.reset(); }} aria-label={`Push ${r.entryNo || r.reclass.reclassRef}`} />
                <span style={{ whiteSpace: 'nowrap' }}>{r.date ? formatDate(r.date) : ''}</span>
                <span style={{ whiteSpace: 'nowrap' }}>{r.entryNo}</span>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.memo || r.cardMemo || r.description}</span>
                <span>{r.reclass.toAccount ? <><span className="acct-code">{r.accountNo}</span>{'->'} </> : null}{changeSummary(r.reclass)}</span>
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatAmount(r.amount)}</span>
              </label>
            ))}
          </div>
          <PreviewTable preview={flow.preview} />
        </div>
        <div className="modal-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', padding: '10px 24px 16px' }}>
          <button type="button" className="secondary-btn" onClick={onClose} style={small}>Close</button>
          <button type="button" className="secondary-btn" disabled={!picked.length || !!flow.busy} onClick={() => flow.load(picked)} style={small}>{flow.busy === 'preview' ? 'Reading Intacct...' : 'Preview Change'}</button>
          <button type="button" className="primary-btn" disabled={!flow.preview?.previewId || !!flow.busy} onClick={() => { const held = flow.preview.heldIds || []; const go = () => flow.push().then((r) => { if (r) setPicked(held); }); return live ? holdPush((flow.preview.pushIds || picked).length, go) : go(); }}
            style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Send size={13} /> {flow.busy === 'push' ? 'Pushing...' : `${live ? 'Push To Intacct' : 'Record Dry Run'}${(flow.preview?.heldIds || []).length && (flow.preview?.pushIds || []).length ? ` (${flow.preview.pushIds.length})` : ''}`}</button>
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}

// ── The change dialog ───────────────────────────────────────────────────────
// Neil, 12/02/2026: "We are unable to change the vendor ... all fields can be
// edited and a proposed change can be reviewed by the accountant and then
// made." Every field of the line is one row - what it is now, and a box to
// pick what it should be. Nothing typed changes Intacct: it is one proposal,
// Awaiting Bookkeeper, previewed and pushed like a GL reclass. The amount and
// the date are never on the list. The location (the entity) is (Neil,
// 12/14/2026: "we don't get the option to change the location"), picked from
// the entities the person can read.

/** The line's fields a proposal can set besides the GL and the memo, as the
 *  server knows them (ama_review.LINE_FIELDS). */
export const LINE_FIELDS = [
  { kind: 'vendor', label: 'Vendor' },
  { kind: 'customer', label: 'Customer' },
  { kind: 'location', label: 'Location' },
  { kind: 'department', label: 'Department' },
  { kind: 'employee', label: 'Employee' },
  { kind: 'project', label: 'Project-Job' },
  { kind: 'item', label: 'Item' },
];
export const FIELD_LABEL = Object.fromEntries(LINE_FIELDS.map((f) => [f.kind, f.label]));

/** {kind: {id, name}} a review sets (its fields, and the older vendor / customer pick). */
export function picksOf(rv) {
  if (!rv) return {};
  const out = {};
  if ((rv.partyKind === 'vendor' || rv.partyKind === 'customer') && rv.partyId) out[rv.partyKind] = { id: rv.partyId, name: rv.partyName || '' };
  Object.entries(rv.fields || {}).forEach(([k, v]) => { if (FIELD_LABEL[k] && v?.id) out[k] = { id: v.id, name: v.name || '' }; });
  return out;
}
const pickKey = (picks) => Object.keys(picks).sort().map((k) => `${k}=${picks[k].id}`).join('|');
export const idName = (v) => (v ? `${v.id}${v.name ? ` ${v.name}` : ''}` : '');

/** What a review changes, in words: "61000, Vendor, Memo". */
export function changeSummary(rv) {
  if (!rv) return '';
  const parts = rv.toAccount ? [rv.toAccount] : [];
  if (rv.newMemo) parts.push('Memo');
  Object.keys(picksOf(rv)).forEach((k) => parts.push(FIELD_LABEL[k]));
  return parts.join(', ');
}

const dimCache = {};
/** A ledger dimension's values ({code, name}), read once. The locations are
 *  the entity list, already narrowed to the entities the person can read,
 *  without the historical (H) ones (Neil, 12/22/2026: "remove historical
 *  entities from locations in AMA"). */
const readDimension = (kind) => (kind === 'location'
  ? api.getAccountingLocations().then((d) => ({ values: (d?.entities || []).filter((e) => !isHistoricalEntity(e)).map((e) => ({ code: e.code, name: e.name || '' })) }))
  : api.getAccountingDimensionValues(kind));
export function useDimension(kind, on) {
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!on || dimCache[kind]) return undefined;
    let alive = true;
    readDimension(kind)
      .then((d) => { dimCache[kind] = { list: (d?.values || []).map((v) => ({ id: String(v.code), name: v.name || '' })), error: '' }; if (alive) setState(dimCache[kind]); })
      .catch((e) => { if (alive) setState({ list: [], error: e?.message || 'Could not read the list.' }); });
    return () => { alive = false; };
  }, [kind, on]);
  // The cache answers even when this box closed before the list came back.
  return dimCache[kind] || state;
}

const plain = (v) => String(v || '').toLowerCase();
const matches = (o, q) => !q || q.split(/\s+/).filter(Boolean).every((w) => plain(`${o.id} ${o.name}`).includes(w));

/** One field's new value: a search box with its list under it, or what was
 *  picked with a way back to "keep it as it is". */
export function SearchPick({ id, source, label, value, onChange, placeholder, exclude = '' }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const partner = source === 'vendor' || source === 'customer';
  const partners = usePartners(open && partner ? source : '', q);
  const gl = useGlAccounts();
  const dim = useDimension(source, open && !partner && source !== 'gl');
  const needle = plain(q.trim());
  const { list, error, loading } = source === 'gl'
    ? { list: (gl?.accounts || []).map((a) => ({ id: a.code, name: a.title || '' })), error: gl?.error || '', loading: gl === null }
    : partner
      ? { list: partners.list.map((p) => ({ id: p.id, name: p.displayName || p.name || '' })), error: partners.error, loading: partners.loading }
      : { list: dim?.list || [], error: dim?.error || '', loading: dim === null };
  // `exclude` = what the line already holds (the location it is in): not a change.
  const shown = useMemo(() => (partner ? list : list.filter((o) => o.id !== exclude && matches(o, needle))).slice(0, AMA_GL_PICKER_LIMIT), [list, needle, partner, exclude]);
  const pick = (o) => { onChange(o); setQ(''); setOpen(false); };
  if (value) {
    return (
      <span style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 30, fontSize: 13 }}>
        <strong style={{ fontWeight: 600 }}><span className="acct-code">{value.id}</span>{value.name}</strong>
        <button type="button" onClick={() => onChange(null)} aria-label={`Keep the ${label} as it is`} title="Keep it as it is"
          style={{ background: 'none', border: 'none', padding: 2, cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex' }}><X size={14} /></button>
      </span>
    );
  }
  const typed = q.trim();
  return (
    <div style={{ position: 'relative' }}>
      <input id={id} type="text" value={q} autoComplete="off" onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } if (e.key === 'Enter' && shown[0]) { e.preventDefault(); pick(shown[0]); } }}
        placeholder={placeholder} style={{ ...control, width: '100%' }} />
      {open && (
        <div role="listbox" aria-label={`${label} choices`} onMouseDown={(e) => e.preventDefault()}
          style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 5, maxHeight: 220, overflowY: 'auto', background: 'var(--bg-card)',
            border: '1px solid var(--border-color)', borderRadius: 8, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(15, 23, 42, 0.14))' }}>
          {loading ? <div className="nx-skel" style={{ height: 30, margin: 8 }} />
            : error ? (
              <div style={{ padding: 8, fontSize: 13, display: 'grid', gap: 6 }}>
                <span style={{ color: 'var(--text-secondary)' }}>{error}</span>
                {typed && <button type="button" className="secondary-btn" onClick={() => pick({ id: typed, name: '' })} style={{ ...small, justifySelf: 'start' }}>Use {typed} As The ID</button>}
              </div>
            ) : !shown.length ? <div style={{ padding: 8, fontSize: 13, color: 'var(--text-muted)' }}>Nothing matches.</div>
              : shown.map((o) => (
                <div key={o.id} role="option" aria-selected={false} tabIndex={-1} onClick={() => pick(o)}
                  style={{ padding: '5px 10px', fontSize: 13, cursor: 'pointer' }} className="ama-pick-option">
                  <span className="acct-code">{o.id}</span>{o.name}
                </div>
              ))}
        </div>
      )}
    </div>
  );
}

// Neil, 12/14/2026: Change This Line and a question open at the standard
// record width (72%, like a task or a ticket), capped like them.
// A phone keeps its full-width sheet.
export const amaSheetWidth = () => (typeof window !== 'undefined' && window.innerWidth <= 640 ? '100%' : RECORD_SHEET_WIDTH);

const rowGrid = { display: 'grid', gridTemplateColumns: 'minmax(96px, 130px) minmax(0, 1fr) minmax(0, 1.3fr)', gap: 12, alignItems: 'center', padding: '8px 0', borderTop: '1px solid var(--border-color)' };

export function ReclassDialog({ row, side, isBookkeeper, pushToIntacct, reclassMode = AMA_RECLASS_MODE_DEFAULT, canMoveGl = true, onClose, onSaved }) {
  const [rv, setRv] = useState(row.reclass || null);
  const status = rv?.status || '';
  const editMode = reclassMode !== 'new_entry';
  // A change pushed without a GL move leaves the line where it was: the next
  // change (the GL, or more fields) starts afresh.
  const afresh = memoOnlyDone(rv);
  const editable = !status || afresh || status === 'Sent Back' || (status === AWAITING && isBookkeeper);
  // A push that did not go through answers an error; the line stays with
  // the bookkeeper (the server kept why) - shown here until the next preview.
  const flow = usePushFlow((r, err) => {
    const next = r?.review || (rv && err ? { ...rv, pushError: err } : null);
    if (next) { setRv(next); onSaved?.(next); }
  }, () => { const next = { ...rv, status: 'Pushing' }; setRv(next); onSaved?.(next); });
  const pending = rv && !afresh && status !== 'Pushed';
  const [to, setTo] = useState(rv?.toAccount && pending ? { id: rv.toAccount, name: rv.toAccountTitle || '' } : null);
  const [picks, setPicks] = useState(() => (pending ? picksOf(rv) : {}));
  const [memo, setMemo] = useState(rv?.reclassMemo || '');
  // The line's memo in Intacct (Neil, 12/02/2026): what it reads now, and the
  // new words - sent only when they differ.
  const intacctMemo = memoNow({ ...row, reclass: rv });
  const [lineMemo, setLineMemo] = useState(pending && rv.newMemo ? rv.newMemo : intacctMemo);
  const memoTo = editMode && lineMemo.trim() && lineMemo.trim() !== intacctMemo.trim() ? lineMemo.trim() : '';
  const [backNote, setBackNote] = useState('');
  const [sendingBack, setSendingBack] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const backdrop = useBackdropClose(onClose);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // A server making new reclass entries changes only the GL and a vendor or customer.
  const fields = editMode ? LINE_FIELDS : LINE_FIELDS.filter((f) => f.kind === 'vendor' || f.kind === 'customer');
  const changed = !!to || !!memoTo || Object.keys(picks).length > 0;
  const dirty = !rv || afresh || (to?.id || '') !== (rv.toAccount || '') || memoTo !== (rv.newMemo || '') || memo.trim() !== (rv.reclassMemo || '')
    || pickKey(picks) !== pickKey(picksOf(rv));
  const setPick = (kind, v) => setPicks((p) => { const n = { ...p }; if (v) n[kind] = v; else delete n[kind]; return n; });

  const run = (key, call) => {
    setBusy(key);
    setError('');
    return call().then((next) => { setRv(next); onSaved?.(next); return next; })
      .catch((e) => { setError(e?.message || 'Could not save.'); return null; })
      .finally(() => setBusy(''));
  };
  const save = () => {
    if (!changed) { setError('Pick what should change: the GL, the memo or another field.'); return Promise.resolve(null); }
    let party = { partyKind: '', partyId: '', partyName: '' };
    let sendFields = picks;
    if (!editMode) {
      if (picks.vendor && picks.customer) { setError('A new reclass entry takes a vendor or a customer, not both.'); return Promise.resolve(null); }
      if (!to) { setError('Pick the GL account.'); return Promise.resolve(null); }
      const k = picks.vendor ? 'vendor' : picks.customer ? 'customer' : '';
      party = { partyKind: k, partyId: k ? picks[k].id : '', partyName: k ? picks[k].name : '' };
      sendFields = {};
    }
    return run('save', () => api.proposeAskReclass({
      ...lineBody(row), toAccount: to?.id || '', toAccountTitle: to?.name || '', ...party, fields: sendFields, memo: memo.trim(), newMemo: memoTo,
    }));
  };
  const push = async () => {
    let cur = rv;
    if (dirty) cur = await save();
    if (!cur) return;
    run('push', () => api.pushAskReclass(cur.id));
  };
  // Edit the original (the default): save any change, then read the entry
  // and show what the push would do; Push sends exactly that.
  const previewIt = async () => {
    let cur = rv;
    if (editable && dirty) cur = await save();
    if (cur) flow.load([cur.id]);
  };
  const canPreview = isBookkeeper && editMode && (status === AWAITING || (status === CHECK && !inIntacct(rv)) || (editable && changed));
  const download = () => {
    setBusy('file');
    api.exportAskReclasses(rv.id).then((blob) => downloadBlob(`ama-reclass-${rv.reclassRef || rv.id}.csv`, blob))
      .catch((e) => setError(e?.message || 'Could not build the import file.')).finally(() => setBusy(''));
  };

  const current = { vendor: row.vendor, customer: row.customer, location: [row.entityCode, row.entityName].filter(Boolean).join(' '), department: row.department, employee: row.employee, project: row.project, item: row.item };
  const now = (v) => (v ? <span style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }} title={v}>{v}</span> : <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>None</span>);
  const shownPicks = picksOf(rv);

  const body = (
    <div className="modal-overlay" role="presentation" {...backdrop}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label="Change This Line" style={{ width: amaSheetWidth(), maxWidth: '100vw', display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>Change This Line</h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
              {editMode
                ? `Pick what this line should say in Intacct. ${isBookkeeper ? 'No approval needed - you preview the change and make it' : 'A bookkeeper reviews it, previews the change and makes it'} on the original entry - the amount and the date never change. The Note stays in Nexus.`
                : `Pick where this line belongs. ${isBookkeeper ? 'No approval needed - you push' : 'A bookkeeper reviews it and pushes'} a new reclass entry - the original entry is never changed.`}
              {status && !afresh && <span style={{ color: status === 'Sent Back' || status === CHECK ? 'var(--bad-fg, #dc2626)' : 'var(--text-primary)', fontWeight: 600 }}> {reclassLabel(rv)}.</span>}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '14px 24px 6px', display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {error && <div role="alert" style={bad}>{error}</div>}
          <div style={{ paddingBottom: 4 }}>
            <LineFacts line={{ ...row, entityName: row.entityName || '' }} />
            <div style={{ fontSize: 13, marginTop: 4 }}>
              <strong>Source Account: </strong>{side?.all?.length ? side.all.map((o) => `${acct(o)} ${o.amount < 0 ? `(${formatAmount(-o.amount)})` : formatAmount(o.amount)}`).join('; ') : '-'}
            </div>
            {row.note && <div style={{ fontSize: 13, marginTop: 4 }}><strong>Note: </strong>{row.note}</div>}
          </div>
          {status === 'Sent Back' && rv.reviewNote && <div role="note" style={{ ...bad, color: 'var(--text-primary)' }}>Sent back: {rv.reviewNote}</div>}
          {rv?.pushError && (status === AWAITING || status === CHECK) && !flow.error && !flow.result && <div role="alert"><PushHelp help={rv.pushHelp} error={rv.pushError} lead={status === CHECK ? '' : 'The last push did not go through. '} /></div>}
          {flow.error && <div role="alert" style={bad}>{flow.error}</div>}
          <PushProgress busy={status === 'Pushing'} progress={{ done: 0, total: 1 }} />
          <PushResult result={flow.result} />
          {flow.preview && !dirty && <PreviewTable preview={flow.preview} />}

          {editable ? (
            <div role="group" aria-label="The line's fields">
              <div style={{ ...rowGrid, borderTop: 'none', paddingTop: 0, fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                <span>Field</span><span>Now</span><span>Change To</span>
              </div>
              {canMoveGl && (
                <div style={rowGrid}>
                  <label htmlFor="ama-gl-search" style={{ fontSize: 13, fontWeight: 600 }}>GL Account</label>
                  {now(`${row.accountNo || ''} ${row.accountTitle || ''}`.trim())}
                  <SearchPick id="ama-gl-search" source="gl" label="GL account" value={to} onChange={setTo} placeholder="Search GL accounts" />
                </div>
              )}
              {editMode && (
                <div style={rowGrid}>
                  <label htmlFor="ama-line-memo" style={{ fontSize: 13, fontWeight: 600 }}>Memo</label>
                  {now(intacctMemo)}
                  <input id="ama-line-memo" type="text" value={lineMemo} maxLength={1000} onChange={(e) => setLineMemo(e.target.value)} placeholder="The line's memo in Intacct"
                    style={{ ...control, width: '100%', ...(memoTo ? { borderColor: 'var(--wk-brand, #2b45e1)' } : {}) }} />
                </div>
              )}
              {fields.map((f) => (
                <div key={f.kind} style={rowGrid}>
                  <label htmlFor={`ama-field-${f.kind}`} style={{ fontSize: 13, fontWeight: 600 }}>{f.label}</label>
                  {now(current[f.kind])}
                  <SearchPick id={`ama-field-${f.kind}`} source={f.kind} label={f.label.toLowerCase()} value={picks[f.kind] || null} exclude={f.kind === 'location' ? row.entityCode || '' : ''} onChange={(v) => setPick(f.kind, v)} placeholder={`Search ${f.label === 'Project-Job' ? 'Project-Jobs' : `${f.label.toLowerCase()}s`}`} />
                </div>
              ))}
              {!editMode && (
                <div style={rowGrid}>
                  <label htmlFor="ama-reclass-memo" style={{ fontSize: 13, fontWeight: 600 }}>Memo On The Reclass</label>
                  <span />
                  <input id="ama-reclass-memo" type="text" value={memo} maxLength={1000} onChange={(e) => setMemo(e.target.value)} placeholder="Optional, e.g. Laborers paid in cash" style={{ ...control, width: '100%' }} />
                </div>
              )}
            </div>
          ) : rv && (
            <div style={{ fontSize: 13, display: 'grid', gap: 4 }}>
              {rv.toAccount && <div><strong>GL:</strong> <span className="acct-code">{rv.toAccount}</span>{rv.toAccountTitle}</div>}
              {rv.newMemo && <div><strong>Memo:</strong> {row.memo && rv.status !== 'Pushed' ? `${row.memo} -> ` : ''}{rv.newMemo}</div>}
              {Object.entries(shownPicks).map(([k, v]) => <div key={k}><strong>{FIELD_LABEL[k]}:</strong> {current[k] && rv.status !== 'Pushed' ? `${current[k]} -> ` : ''}{idName(v)}</div>)}
              {rv.reclassMemo && <div><strong>Memo On The Reclass:</strong> {rv.reclassMemo}</div>}
              {status === AWAITING && <div style={{ color: 'var(--text-secondary)' }}>{rv.readyToPush
                ? `${rv.proposedByName || 'A bookkeeper'} made this change - no approval needed. Preview it and push it to Intacct.`
                : 'This change is with the bookkeeper. Only a bookkeeper can change it or push it to Intacct.'}</div>}
            </div>
          )}

          {rv && !afresh && (
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'grid', gap: 2 }}>
              <div>Proposed by <AvatarName email={rv.proposedBy} name={rv.proposedByName || rv.proposedBy} size={18}><strong>{rv.proposedByName || rv.proposedBy}</strong></AvatarName>{rv.proposedAt ? ` · ${formatDateTime(rv.proposedAt)}` : ''} · Reference {rv.reclassRef}</div>
              {status === 'Pushed' && (
                <div>Approved by <AvatarName email={rv.approvedBy} name={rv.approvedByName || rv.approvedBy} size={18}><strong>{rv.approvedByName || rv.approvedBy}</strong></AvatarName> · {formatDateTime(rv.approvedAt)}{rv.intacctRef ? ` · Intacct record ${rv.intacctRef}` : ''}</div>
              )}
              {(rv.history || []).length > 0 && (
                <ol aria-label="Change history" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {rv.history.map((h, i) => <li key={i}>{formatDateTime(h.at)} - {h.event}</li>)}
                </ol>
              )}
            </div>
          )}
          {sendingBack && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <label style={fieldLabel} htmlFor="ama-back-note">Why It Goes Back</label>
                <input id="ama-back-note" type="text" value={backNote} maxLength={1000} onChange={(e) => setBackNote(e.target.value)} placeholder="e.g. This is rent income, not repairs" style={{ ...control, width: '100%' }} />
              </div>
              <button type="button" className="primary-btn" disabled={!!busy} onClick={() => run('back', () => api.sendBackAskReclass(rv.id, backNote.trim())).then((n) => { if (n) setSendingBack(false); })} style={small}>Send Back</button>
              <button type="button" className="secondary-btn" onClick={() => setSendingBack(false)} style={small}>Cancel</button>
            </div>
          )}
        </div>
        <div className="modal-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap', padding: '10px 24px 16px' }}>
          {isBookkeeper && status === 'Pushed' && !afresh && rv.pushMode !== 'edit' && (
            <button type="button" className="secondary-btn" disabled={!!busy} onClick={download} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Download size={13} /> {busy === 'file' ? 'Building...' : 'Intacct Import File'}</button>
          )}
          {isBookkeeper && status === AWAITING && !sendingBack && (
            <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => setSendingBack(true)} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Undo2 size={13} /> Send Back</button>
          )}
          {isBookkeeper && status === CHECK && (
            <button type="button" className="secondary-btn" disabled={!!busy || !!flow.busy} onClick={() => run('check', () => api.markAskChecked(rv.id)).then((n) => { if (n) flow.reset(); })} style={small}>{busy === 'check' ? 'Marking...' : 'Checked In Intacct'}</button>
          )}
          <button type="button" className="secondary-btn" onClick={onClose} style={small}>Close</button>
          {editable && (
            <button type="button" className={isBookkeeper ? 'secondary-btn' : 'primary-btn'} disabled={!!busy || !changed || (!dirty && status === AWAITING)} onClick={save} style={small}>
              {busy === 'save' ? 'Saving...' : isBookkeeper && status === AWAITING ? 'Save Changes' : isBookkeeper ? 'Save Change' : 'Send To Bookkeeper'}
            </button>
          )}
          {canPreview && (
            <button type="button" className="secondary-btn" disabled={!!busy || !!flow.busy} onClick={previewIt} style={small}
              title="Reads the original entry and shows exactly what a push would change">
              {flow.busy === 'preview' ? 'Reading The Entry...' : 'Preview Change'}
            </button>
          )}
          {canPreview && (
            <button type="button" className="primary-btn" disabled={!!busy || !!flow.busy || dirty || !flow.preview?.previewId} onClick={() => (pushToIntacct ? holdPush(1, flow.push) : flow.push())}
              style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}
              title={!flow.preview ? 'Preview the change first' : pushToIntacct ? 'Edits the original entry in Intacct exactly as previewed' : 'The Intacct push is switched off on this server - records what it would send'}>
              <Send size={13} /> {flow.busy === 'push' ? 'Pushing...' : pushToIntacct ? 'Approve & Push To Intacct' : 'Approve & Record Dry Run'}
            </button>
          )}
          {isBookkeeper && editable && !editMode && (
            <button type="button" className="primary-btn" disabled={!!busy || !to} onClick={() => (pushToIntacct ? holdPush(1, push) : push())} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}
              title={pushToIntacct ? 'Creates a new reclass entry in Intacct' : 'Pushing straight to Intacct is switched off on this server - the reclass is recorded for the Intacct import file'}>
              <Send size={13} /> {busy === 'push' ? 'Pushing...' : pushToIntacct ? 'Approve & Push To Intacct' : 'Approve & Record For Import'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}
