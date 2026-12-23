import { useEffect, useMemo, useRef, useState } from 'react';
import { crisisCheck } from '../../lib/crisisSupport';
import { BookOpen, CalendarDays, ListChecks, MessageCircleQuestion, Plus, Send, Settings, Trash2, UserCheck, UserRound, X } from 'lucide-react';
import { api } from '../../api';
import { formatDate, formatDateTime } from '../../lib/datetime';
import Amount, { formatAmount } from './Amount';
import { BarMore, BarSearch, ControlBar, CustomizeButton, DENSITIES, EntityPicker, ExportMenu, MenuPicker, Pager, SyncButton, control } from './reportControls';
import { useCustomizePrefs, useFitHeight, usePaged } from './tableHooks';
import { useTableSync } from './tableSync';
import { accountingPrefsLoaded, useAccountingPrefs } from './prefs';
import { TableViewBar, ViewHead, useTableView, viewCells, viewTable } from './tableView';
import { Chip } from './LoanSetupDialog';
import { Dialog } from './LoanDialogs';
import { notAvailable } from './LoansTab';
import { downloadBlob } from './reportModel';
import { ColumnFilterRow, columnFilterSet, columnFiltersActive, filterRowsByColumns, useColumnFilters } from './columnFilters';
import { linesFile } from './linesExport';
import AmaLineSheet from './AmaLineSheet';
import EntryDetail from './EntryDetail';
import { takePendingOpen } from '../../lib/pendingOpen';
import AskAccountantDialog, { LineFacts, PersonSelect, amountText, usePeople } from './AskAccountantDialog';
import { AWAITING, FieldCell, GlCell, amaSheetWidth, cellEditable, MemoCell, changeSummary, NoteCell, OtherSideCell, ReclassCell, ReclassDialog, missingEntries, otherSideText, reclassLabel, sideFor, useOffsets } from './AmaReclass';
import { AMA_RECLASS_MODE_DEFAULT, AMA_SHOW_ACCOUNT_COLUMN } from './assumptions';
import { Avatar, DateField } from '../../tasks/components';
import { dialog } from '../../ui/dialog';
import LoadingButton from '../../ui/LoadingButton';
import { isBypassing } from '../../lib/dialogGuard';
import { useIsMobile } from '../../lib/useIsMobile';
import { ANSWER_KEYS, AnswerByCell, answerMatches, answerOptions } from './AmaAnswerBy';

// Accounting -> Reporting -> AMA, Ask My Accountant (Neil, 10/15: "AMA means
// Ask My Accountant"; the agreements screen first built under the name is
// Management Fees now).
//   - Every line on the Ask My Accountant (suspense) account(s) in the period
//     shows here by itself, Open until someone asks about it and it is
//     answered or resolved. Questions asked on any other ledger line (Ledger
//     Search, a report's drill-down, the journal entry) show here too.
//   - Open / Answered / Resolved / All with their counts, an entity, the
//     period, a filter box; Assigned To Me / Asked By Me.
//   - A row opens the side panel: the line, a link to its entry, the thread
//     and a reply box; Resolve (with Moved To Account) and Reopen.
//   - A question whose line has left the AMA account in the ledger shows
//     Reclassed and resolves in one click.
//   - Editors keep the settings: which accounts are the AMA accounts (or
//     find them by title), the accountants per entity and the bookkeepers.
//   - Change request 13 (Charmi, 10/22, ./AmaReclass.jsx): Other Side (the
//     offsetting account, in place of the always-AMA Account column), Notes
//     typed in the grid, and a GL Reclass per line that only a bookkeeper
//     approves and pushes.

// No boxed strips (Neil, 11/17/2026): an empty state or a note is one quiet line.
const quietLine = { padding: '6px 2px', fontSize: 14, color: 'var(--text-secondary)' };
const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
const bad = { border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 };
const muted = { color: 'var(--text-muted)' };
const fieldLabel = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const ellipsis = { maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const dash = <span style={muted}>-</span>;

export const STATUS_FILTERS = ['Open', 'Answered', 'Resolved', 'All'];
const WHOSE = { all: 'Everyone', assigned: 'Assigned To Me', asked: 'Asked By Me', awaiting: 'Awaiting Bookkeeper' };
const TONE = { Open: 'wait', Answered: 'brand', Resolved: 'ok' };

// The period (chat triage 10/27, item 04 - Urmi: "AMA should also have month
// filter, like current, previous, then custom"): Previous Month the first
// time, then each person's last choice, kept with their Accounting layout
// (`amaPeriod`) so it follows them to any computer. Custom takes MM/DD/YYYY
// boxes (the browser's own date box showed 24-10-2026 on Urmi's computer).
export const AMA_PERIODS = [
  { key: 'current', label: 'Current Month' },
  { key: 'previous', label: 'Previous Month' },
  { key: 'custom', label: 'Custom' },
];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const pad2 = (n) => String(n).padStart(2, '0');
const monthSpan = (y, m) => [`${y}-${pad2(m + 1)}-01`, `${y}-${pad2(m + 1)}-${pad2(new Date(y, m + 1, 0).getDate())}`];

/** The saved choice as {key, from, to} (ISO days); Previous Month when nothing usable is saved. */
export function periodRange(saved, today = new Date()) {
  const key = AMA_PERIODS.some((p) => p.key === saved?.key) ? saved.key : 'previous';
  const y = today.getFullYear();
  const m = today.getMonth();
  const [pf, pt] = m === 0 ? monthSpan(y - 1, 11) : monthSpan(y, m - 1);
  if (key === 'current') { const [from, to] = monthSpan(y, m); return { key, from, to }; }
  if (key === 'custom') {
    const from = ISO_DAY.test(saved?.from || '') ? saved.from : pf;
    const to = ISO_DAY.test(saved?.to || '') ? saved.to : pt;
    return from <= to ? { key, from, to } : { key, from: to, to: from };
  }
  return { key, from: pf, to: pt };
}

// Item 05 (Urmi: "we have to go to other side to find amount, question,
// asked by"): those three sit right after Date and Description. The side menu
// goes away with Accounting's Full Width (views/Accounting.jsx, on by default
// since 12/14/2026), never a button of this tab's own.

const person = (name, email) => name || email || '';
const statusText = (r) => (r.reclassed && r.status !== 'Resolved' ? `${r.status} (Reclassed)` : r.status || '');

/** What a line says: the ledger LINE memo first (Priyanka, 10/15 - Intacct's
 *  AMA report shows "Charge Card Transaction - GG - Amex - 1009: ... AMAZON
 *  MARKETPLACE", not the batch title "Credit card transactions(...): Batch
 *  Summary Entry"), else the entry's description. */
export const lineText = (r) => r.memo || r.cardMemo || r.description || '';

// The grid's columns (Oct 22): each with its text for the cell, the filter
// box under its header (Neil: "a search box at the top of every column,
// critical") and the export. `num` columns filter with =, >, <, >=, <=,
// Between (OpFilter, as in Ledger Search).
//
// Neil, 12/02/2026: "all the entry fields should be there as columns" - every
// field Ledger Search shows for a line is a column here (the rarer ones start
// hidden, one tick away under Columns). Memo is the LINE memo, the one field
// that may go back to Intacct (a bookkeeper-approved change, AmaReclass.jsx);
// Description is the entry's own; the Note never leaves Nexus.
// The default order (Neil, 12/14/2026: "It's a mess"): what the line is -
// Date, the Source Account the money came from or went to, the Description,
// Vendor and Customer - then its Amount and Pick GL Account, the decision, then
// the rest of the dimensions, the Note and the question. The Memo repeats
// the Description on these lines, and Entity and Entry are lookups, so the
// three start hidden, one tick away under Columns. The keys never change, so a person's own
// arrangement and saved views still hold.
export const GRID_COLUMNS = [
  { key: 'date', label: 'Date', text: (r) => (r.date ? formatDate(r.date) : ''), placeholder: 'MM/DD/YYYY' },
  // CR-13: the Account column always read "Ask My Accountant"; this is what
  // the money came from or went to (Charmi, 31:36) - "Other Side" until 12/14/2026.
  { key: 'otherSide', label: 'Source Account', text: (r) => otherSideText(r.otherSide), width: 220 },
  // Description in the grid; the Memo - the one field that may go back to
  // Intacct - is hidden here and shown once a line is opened to change it (Neil,
  // 12/14/2026: "Hide Memo by default but show it when we have clicked the line
  // and ready to edit"; the change dialog and the line's side panel carry it).
  // What the line says (lineText): the line's own words where it has them,
  // else the entry's description - a card charge's Description is the batch
  // title ("Credit card transactions(...): Batch Summary Entry"), and only its
  // line memo names the merchant (Priyanka, 10/15).
  { key: 'description', label: 'Description', text: lineText, width: 320 },
  { key: 'vendor', label: 'Vendor', text: (r) => r.vendor || '', width: 170 },
  { key: 'customer', label: 'Customer', text: (r) => r.customer || '', width: 170 },
  { key: 'amount', label: 'Amount', num: true, text: (r) => Number(r.amount) || 0 },
  { key: 'reclass', label: 'Pick GL Account', text: (r) => (r.reclass ? `${changeSummary(r.reclass)} ${reclassLabel(r.reclass)}` : '') },
  // The rest of the dimensions: shown when a line on screen has one (FOLDABLE).
  { key: 'department', label: 'Department', text: (r) => r.department || '', width: 150 },
  { key: 'employee', label: 'Employee', text: (r) => r.employee || '', width: 160 },
  { key: 'custom', label: 'Custom', text: (r) => r.custom || '', width: 150 },
  { key: 'item', label: 'Item', text: (r) => r.item || '', width: 140, off: true },
  { key: 'project', label: 'Project-Job', text: (r) => r.project || '', width: 170, off: true },
  // Kept in Nexus only - never sent to Intacct (Neil, 12/02/2026); the Memo is what goes back.
  { key: 'notes', label: 'Note', text: (r) => r.note || '', width: 180 },
  // Who Should Answer (Neil, 12/21/2026): a person per line, kept in Nexus only.
  { key: 'answerBy', label: 'Who Should Answer', text: (r) => person(r.answerByName, r.answerBy), width: 200 },
  { key: 'question', label: 'Question', text: (r) => r.question || '', width: 240 },
  { key: 'askedBy', label: 'Asked By', text: (r) => person(r.askedByName, r.askedBy) },
  { key: 'accountant', label: 'Accountant', text: (r) => person(r.accountantName, r.accountant) },
  { key: 'status', label: 'Status', text: statusText },
  { key: 'lastReply', label: 'Last Reply', text: (r) => (r.lastReplyAt ? formatDateTime(r.lastReplyAt) : '') },
  // Hidden until ticked under Columns.
  { key: 'memo', label: 'Memo', text: (r) => r.memo || r.cardMemo || '', width: 280, off: true },
  { key: 'entity', label: 'Entity', text: (r) => r.entityCode || '', off: true },
  { key: 'entry', label: 'Entry', text: (r) => r.entryNo || '', off: true },
  { key: 'docNo', label: 'Doc No', text: (r) => r.docNo || '', off: true },
  ...(AMA_SHOW_ACCOUNT_COLUMN ? [{ key: 'account', label: 'Account', text: (r) => `${r.accountNo || ''} ${r.accountTitle || ''}`.trim(), width: 200 }] : []),
  { key: 'journal', label: 'Journal', text: (r) => r.journal || '', off: true },
  { key: 'debit', label: 'Debit', num: true, text: (r) => Number(r.debit) || 0, off: true },
  { key: 'credit', label: 'Credit', num: true, text: (r) => Number(r.credit) || 0, off: true },
];
export const COLUMNS = GRID_COLUMNS.map((c) => c.label);

// The dimensions that fold away while no line in view has one (Neil,
// 12/14/2026: "the rest of the dimensions ... maybe go"), the way Ledger
// Search folds its empty columns (12/09/2026): only what is drawn - Show All
// Columns brings them back, the Columns menu still decides what the view
// keeps, and an export carries every column of the view.
export const FOLDABLE = ['department', 'employee', 'custom', 'item', 'project'];
/** The view's columns with nothing in any of `rows` (and not being filtered or sorted by). */
export function emptyDimensions(columns, rows, busy = () => false) {
  if (!rows?.length) return [];
  return columns.filter((c) => FOLDABLE.includes(c.key) && !busy(c) && rows.every((r) => !c.text(r)));
}

const WIDE = new Set(['question', 'memo', 'description']);

// The grid's columns for the standard table view (10/23 meeting, item 01):
// the date and the amount typed for the rules, the newest lines first.
const AMA_VIEW_COLUMNS = GRID_COLUMNS.map((c) => {
  if (c.key === 'date') return { ...c, type: 'date', value: (r) => r.date || '' };
  if (c.num) return { ...c, type: 'amount', value: (r) => Number(r[c.key]) || 0, text: (r) => formatAmount(r[c.key]), exportAs: [{ label: c.label, num: true, width: 120, get: (r) => Number(r[c.key]) || 0 }] };
  if (c.key === 'lastReply') return { ...c, sortBy: (r) => r.lastReplyAt || '' };
  return { ...c, exportAs: [{ label: c.label, width: WIDE.has(c.key) ? 260 : 120, get: c.text }] };
});
const AMA_SORT = { col: 'date', dir: 'desc' };
export const AMA_LAYOUT_RESET = '2026-12-14';

const MINE = {
  assigned: (r, me) => r.accountant === me,
  asked: (r, me) => r.askedBy === me,
  awaiting: (r) => r.reclass?.status === AWAITING,    // CR-13: the bookkeeper's queue
};

// The filters live in the address (Neil, 12/17/2026: "If an entity is selected
// and we refresh the page ... it loses the filters"; he took the address over
// the profile): the entity, the status, whose, the filter box and the column
// boxes, so a refresh, Back or a link sent to someone opens the same view. The
// period stays the person's own, saved with their layout. A value at its
// default is left out, and other screens' words in the address are kept.
const URL_KEYS = ['entity', 'status', 'whose', 'q', 'cols', 'answer'];

/** The filters an address carries (anything unknown falls back to the default). */
export function amaFiltersFrom(search) {
  const p = new URLSearchParams(search || '');
  const status = p.get('status') || '';
  const whose = p.get('whose') || '';
  let cols = {};
  try {
    const raw = JSON.parse(p.get('cols') || '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      cols = Object.fromEntries(Object.entries(raw).filter(([k, v]) => GRID_COLUMNS.some((c) => c.key === k)
        && (typeof v === 'string' || (v && typeof v === 'object' && !Array.isArray(v)))));
    }
  } catch { cols = {}; }
  return {
    entity: (p.get('entity') || '').slice(0, 40),
    status: STATUS_FILTERS.includes(status) ? status : 'Open',
    mine: whose && MINE[whose] ? whose : 'all',
    text: (p.get('q') || '').slice(0, 200),
    cols,
    // Who Should Answer: me, nobody or a person's email; anything else is anyone.
    answer: answerPick(p.get('answer')),
  };
}

const answerPick = (v) => {
  const x = String(v || '').trim().toLowerCase().slice(0, 200);
  return x === 'me' || x === 'nobody' || /^[^@\s]+@[^@\s]+$/.test(x) ? x : 'all';
};

/** The address's query for these filters, keeping every other word in it. */
export function amaSearchFor(search, { entity = '', status = 'Open', mine = 'all', text = '', cols = {}, answer = 'all' } = {}) {
  const p = new URLSearchParams(search || '');
  URL_KEYS.forEach((k) => p.delete(k));
  if (entity) p.set('entity', entity);
  if (status && status !== 'Open') p.set('status', status);
  if (mine && mine !== 'all') p.set('whose', mine);
  if (text.trim()) p.set('q', text);
  if (answer && answer !== 'all') p.set('answer', answer);
  const set = Object.fromEntries(Object.entries(cols || {}).filter(([k, v]) => columnFilterSet(GRID_COLUMNS.find((c) => c.key === k), v)));
  if (Object.keys(set).length) p.set('cols', JSON.stringify(set));
  const out = p.toString();
  return out ? `?${out}` : '';
}

// Only the Ask My Accountant page reads or writes the address's filters.
const onAmaPage = () => typeof window !== 'undefined' && /\/ama\/?$/.test(window.location.pathname);
const firstFilters = () => (onAmaPage() ? amaFiltersFrom(window.location.search) : amaFiltersFrom(''));

/** The rows a status, a "mine" choice and the filter box let through. */
export function visibleRows(rows, { status = 'Open', mine = 'all', me = '', text = '', answer = 'all' } = {}) {
  const q = text.trim().toLowerCase();
  return (rows || []).filter((r) => (status === 'All' || r.status === status)
    && (mine === 'all' || !MINE[mine] || MINE[mine](r, me))
    && answerMatches(r, answer, me)
    && (!q || [r.entityCode, r.entryNo, r.accountNo, r.accountTitle, r.description, r.memo, r.cardMemo, r.party, r.department, r.vendor, r.customer, r.employee, r.item, r.project, r.docNo, r.journal, r.custom, r.question, r.askedByName, r.askedBy, r.accountantName, r.accountant, r.answerByName, r.answerBy, String(r.amount), r.note, otherSideText(r.otherSide)]
      .some((v) => String(v || '').toLowerCase().includes(q))));
}

/** Whether any column filter is typed (the shared columnFilters.jsx). */
export const columnFiltering = (typed) => columnFiltersActive(GRID_COLUMNS, typed);

/** The rows every typed column filter lets through: a text column holds the
 *  words typed (each must appear, any case), an amount column compares. They
 *  stack. */
export function columnFilter(rows, typed = {}) {
  return filterRowsByColumns(rows, typed, GRID_COLUMNS);
}

/** The grid as an export table (linesExport): the line memo as Description,
 *  with Department, Vendor and Custom beside it, as Intacct's AMA report. */
export function exportTable(rows, { from, to }) {
  return {
    title: 'Ask My Accountant',
    period: `${formatDate(from)} - ${formatDate(to)}`.replace(/\//g, '-'),
    subtitle: `${rows.length} ${rows.length === 1 ? 'line' : 'lines'} · ${formatDate(from)} - ${formatDate(to)}`,
    columns: GRID_COLUMNS.map((c) => ({ label: c.label, num: !!c.num, width: WIDE.has(c.key) ? 260 : 120 })),
    rows: rows.map((r) => GRID_COLUMNS.map((c) => c.text(r))),
    totals: null,
  };
}

function StatusChips({ r }) {
  return (
    <span style={{ display: 'inline-flex', gap: 4 }}>
      <Chip tone={TONE[r.status] || 'muted'}>{r.status}</Chip>
      {r.reclassed && r.status !== 'Resolved' && <Chip tone="muted" title="This line is no longer on the AMA account in the ledger">Reclassed</Chip>}
      {r.needsRelink && r.splitInto?.length > 0 && (
        <Chip tone="wait" title={`Asked on Intacct's batch summary line, which is ${r.splitInto.length} card charges - open it to move the question to the right charge`}>
          Split: {r.splitInto.length} Charges
        </Chip>
      )}
    </span>
  );
}

/** Item 06 (chat triage 10/27): a question asked on a batch summary line
 *  before the card charges were read - the charges it covers now, each with
 *  Move Here. The question and its replies stay as they are. */
export function SplitCharges({ row, canMove, busy, onMove }) {
  const charges = row.splitInto || [];
  if (!row.needsRelink || !charges.length) return null;
  return (
    <div role="note" aria-label="Card charges" style={{ fontSize: 13, display: 'grid', gap: 6 }}>
      <span>
        This question was asked on Intacct&apos;s batch summary line ({amountText(row)}), which is these {charges.length} card charges.
        {canMove ? ' Move it to the charge it is about - the question and its replies stay.' : ' The person who asked, the accountant or an Accounting editor can move it to the right charge.'}
      </span>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
        {charges.map((c) => (
          <li key={c.lineId} style={{ display: 'flex', alignItems: 'center', gap: 8, borderTop: '1px solid var(--border-color)', paddingTop: 4 }}>
            <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{lineText(c) || '-'}</span>
            <span style={num}><Amount value={c.amount} /></span>
            {canMove && (
              <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => onMove(c)} aria-label={`Move the question to ${lineText(c)} ${amountText(c)}`}
                style={{ fontSize: 12, height: 26, padding: '0 8px', whiteSpace: 'nowrap' }}>{busy === `relink:${c.lineId}` ? 'Moving...' : 'Move Here'}</button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The ledger has moved the line off Ask My Accountant: say so, with Resolve. */
const Reclassed = ({ thread: t, isThread, canClose, busy, onResolve }) => (t.reclassed && t.status !== 'Resolved' ? (
  <div role="note" style={{ fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' }}>
    <span style={{ flex: 1 }}>This line is no longer on the Ask My Accountant account in the ledger - it was reclassed in Intacct.</span>
    {isThread && canClose && (
      <button type="button" className="primary-btn" disabled={!!busy} onClick={onResolve} style={{ fontSize: 12, height: 28, padding: '0 10px' }}>Resolve</button>
    )}
  </div>
) : null);

// ── The side panel on a phone: the line, the thread, a reply (a computer has AmaLineSheet) ──
export function ThreadPanel({ row, me, canEdit, onClose, onChanged, onAsk, onReclass, canMoveGl = true }) {
  const isThread = row.kind === 'thread';
  const [thread, setThread] = useState(null);
  const [error, setError] = useState('');
  const [reply, setReply] = useState('');
  const [moved, setMoved] = useState('');
  const [resolving, setResolving] = useState(false);
  const [busy, setBusy] = useState('');
  const [entry, setEntry] = useState(null);

  useEffect(() => {
    if (!isThread) return undefined;
    // The panel is keyed by the row, so a new row starts it afresh.
    let alive = true;
    api.getAskThread(row.id).then((t) => { if (alive) setThread(t); }).catch((e) => { if (alive) setError(e?.message || 'Could not open the question.'); });
    return () => { alive = false; };
  }, [row.id, isThread]);
  // A typed reply is asked about before the panel goes (click off, Escape, X);
  // isBypassing = the app-wide guard (lib/dialogGuard.js) already asked.
  const [asking, setAsking] = useState(false);
  const tryClose = () => {
    if (asking) return;
    if (!reply.trim() || isBypassing()) { onClose(); return; }
    setAsking(true);
    dialog.confirm('Your reply has not been sent. Discard it?', { title: 'Unsent Reply', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true })
      .then((ok) => { setAsking(false); if (ok) onClose(); });
  };
  const closeRef = useRef(tryClose);
  useEffect(() => { closeRef.current = tryClose; });
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !entry) closeRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [entry]);

  const t = thread || row;
  const canClose = canEdit || me === t.askedBy || me === t.accountant;
  const act = (key, call) => {
    setBusy(key);
    setError('');
    return call().then((next) => { setThread(next); onChanged?.(next); return next; })
      .catch((e) => { setError(e?.message || 'Could not save.'); })
      .finally(() => setBusy(''));
  };
  // For the Reply button: resolves once the reply went, rejects when it did
  // not (`act` has already said why).
  const send = () => {
    if (!reply.trim()) return false;
    // Crisis support (11/02/2026): resources card first; the message still goes out.
    return act('reply', () => crisisCheck(reply).then(() => api.replyAskThread(t.id, reply.trim())))
      .then((next) => { if (!next) throw new Error('The reply was not sent.'); setReply(''); });
  };
  const resolve = (movedTo = moved) => act('resolve', () => api.resolveAskThread(t.id, { movedToAccount: movedTo.trim() })).then((next) => { if (next) setResolving(false); });

  return (
    <div className="modal-overlay" role="presentation" onClick={tryClose}>
      <aside className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label="Ask My Accountant Question" onClick={(e) => e.stopPropagation()}
        style={{ width: amaSheetWidth(), maxWidth: '100vw', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 16px', borderBottom: '1px solid var(--border-color)' }}>
          <MessageCircleQuestion size={16} style={{ color: 'var(--wk-brand-ink, #2b45e1)' }} />
          <h3 style={{ margin: 0, fontSize: 15, flex: 1 }}>{isThread ? 'Question' : 'Ask My Accountant Line'}</h3>
          <button type="button" onClick={tryClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div className="nx-fill" style={{ overflowY: 'auto', padding: '12px 16px', display: 'grid', gap: 12, alignContent: 'start' }}>
          {error && <div role="alert" style={bad}>{error}</div>}
          <div style={{ border: '1px solid var(--border-color)', borderRadius: 8, padding: '8px 10px', background: 'var(--bg-secondary)' }}>
            <LineFacts line={{ ...t, entityName: t.entityName || '' }} />
            {row.otherSide?.all?.length > 0 && (
              <div style={{ fontSize: 13, marginTop: 4 }}><strong>Source Account: </strong><OtherSideCell side={{ ...row.otherSide, shown: row.otherSide.all }} /></div>
            )}
            {row.note && <div style={{ fontSize: 13, marginTop: 4 }}><strong>Note: </strong>{row.note}</div>}
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginTop: 6 }}>
              {t.entryId && (
                <button type="button" className="secondary-btn" onClick={() => setEntry({ id: t.entryId, no: t.entryNo })} style={{ fontSize: 13, height: 30, padding: '0 10px', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <BookOpen size={14} aria-hidden="true" /> Open Journal Entry
                </button>
              )}
              {onReclass && <ReclassCell row={row} canMoveGl={canMoveGl} onOpen={onReclass} />}
            </div>
          </div>
          {isThread && <SplitCharges row={row} canMove={canClose} busy={busy}
            onMove={(c) => act(`relink:${c.lineId}`, () => api.relinkAskThread(t.id, c))} />}
          <Reclassed thread={t} isThread={isThread} canClose={canClose} busy={busy} onResolve={() => resolve('')} />
          {!isThread ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', display: 'grid', gap: 8 }}>
              <span>This line is parked on the Ask My Accountant account and nobody has asked about it yet.</span>
              <button type="button" className="primary-btn" onClick={() => onAsk(row)} style={{ justifySelf: 'start', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <MessageCircleQuestion size={14} /> Ask My Accountant
              </button>
            </div>
          ) : !thread && !error ? (
            <div className="nx-skel" style={{ height: 80, borderRadius: 8 }} aria-label="Loading the question" />
          ) : thread && (
            <>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Asked by <strong>{person(thread.askedByName, thread.askedBy)}</strong> · Accountant <strong>{person(thread.accountantName, thread.accountant)}</strong>
                {thread.movedToAccount ? <> · Moved To Account <strong>{thread.movedToAccount}</strong></> : null}
              </div>
              {/* Every reply and update carries its person's picture (Neil, 12/02/2026: "no profile picture on the replies and updates"),
                  rows parted by space and hairlines - no bubble around each message. */}
              <ol aria-label="Thread" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid' }}>
                {(thread.messages || []).map((m, i) => {
                  const who = person(m.authorName, m.author);
                  const role = m.author && m.author === thread.accountant ? 'Accountant' : m.kind === 'question' ? 'asked' : '';
                  return m.kind === 'event' ? (
                    <li key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', fontSize: 12, color: 'var(--text-muted)', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
                      <Avatar email={m.author} name={who} size={18} />
                      <span style={{ minWidth: 0 }}><span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>{who}</span> - {m.body} · {formatDateTime(m.at)}</span>
                    </li>
                  ) : (
                    <li key={m.id} style={{ display: 'grid', gridTemplateColumns: '28px minmax(0, 1fr)', gap: 10, padding: '10px 0', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
                      <Avatar email={m.author} name={who} size={28} />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12, color: 'var(--text-muted)', marginBottom: 2, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13, color: 'var(--text-primary)' }}>{who}</strong>
                          {role && <span>{role}</span>}
                          <span style={{ marginLeft: 'auto' }}>{formatDateTime(m.at)}</span>
                        </div>
                        <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.body}</div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </>
          )}
        </div>
        {isThread && thread && (
          <div style={{ borderTop: '1px solid var(--border-color)', padding: '10px 16px', display: 'grid', gap: 8 }}>
            <form onSubmit={(e) => e.preventDefault()} style={{ display: 'grid', gap: 6 }}>
              <textarea value={reply} onChange={(e) => setReply(e.target.value)} rows={3} maxLength={4000} aria-label="Reply"
                placeholder={me === thread.accountant ? 'Answer the question...' : 'Write a reply...'}
                style={{ ...control, width: '100%', height: 'auto', resize: 'vertical', fontFamily: 'inherit' }} />
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <LoadingButton onClick={send} disabled={!reply.trim() || !!busy} busyLabel="Sending…" doneLabel="Sent"
                  style={{ fontSize: 13, height: 30, padding: '0 12px' }}>Reply</LoadingButton>
                {canClose && thread.status !== 'Resolved' && !resolving && (
                  <button type="button" className="secondary-btn" onClick={() => setResolving(true)} style={{ fontSize: 13, height: 30, padding: '0 12px' }}>Resolve</button>
                )}
                {canClose && thread.status === 'Resolved' && (
                  <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => act('reopen', () => api.reopenAskThread(thread.id))} style={{ fontSize: 13, height: 30, padding: '0 12px' }}>Reopen</button>
                )}
              </div>
            </form>
            {resolving && (
              <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 160 }}>
                  <label style={fieldLabel} htmlFor="ask-moved">Moved To Account</label>
                  <input id="ask-moved" type="text" value={moved} maxLength={40} onChange={(e) => setMoved(e.target.value)} placeholder="Optional, e.g. 61000" style={{ ...control, width: '100%' }} />
                </div>
                <button type="button" className="primary-btn" disabled={!!busy} onClick={() => resolve()} style={{ fontSize: 13, height: 30, padding: '0 12px' }}>{busy === 'resolve' ? 'Saving...' : 'Mark Resolved'}</button>
                <button type="button" className="secondary-btn" onClick={() => setResolving(false)} style={{ fontSize: 13, height: 30, padding: '0 12px' }}>Cancel</button>
              </div>
            )}
          </div>
        )}
      </aside>
      {/* Its own clicks stay inside it: the panel behind must not close. */}
      {entry && <div onClick={(e) => e.stopPropagation()} role="presentation"><EntryDetail key={entry.id} entryId={entry.id} entryNo={entry.no} onClose={() => setEntry(null)} panel /></div>}
    </div>
  );
}

// ── Settings (editors): the AMA accounts and the accountants ───────────────
export function SettingsDialog({ settings, entities, limited, onClose, onSaved }) {
  const people = usePeople();
  const [chart, setChart] = useState(null);
  const [auto, setAuto] = useState(!settings?.configured?.length);
  const [picked, setPicked] = useState(() => new Set(settings?.configured || []));
  // A person limited to certain entities edits only those entities' accountants;
  // the Every Entity ('') default is shown, read-only, and never sent back
  // (Neil's review, Oct 20: re-sending it locked them out of saving at all).
  const mine = (entity) => !limited || entity !== '';
  const [rows, setRows] = useState(() => Object.entries(settings?.accountants || {}).filter(([entity]) => mine(entity)).flatMap(([entity, list]) => list.map((p) => ({ entity, email: p.email }))));
  const everyEntity = limited ? (settings?.accountants?.[''] || []) : [];
  // CR-13: who approves and pushes reclasses - the list kept here (the
  // server's environment list shows while this one is empty).
  const [keepers, setKeepers] = useState(() => (settings?.bookkeepersFromEnv ? [] : (settings?.bookkeepers || []).map((p) => p.email)));
  // CR-13 rework: no push edits an entry dated on or before this day.
  const [closed, setClosed] = useState(settings?.closedThrough || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');

  useEffect(() => {
    if (limited) return undefined;
    let alive = true;
    api.getAskChart().then((c) => { if (alive) setChart(c?.accounts || []); }).catch((e) => { if (alive) { setChart([]); setError(e?.message || 'Could not read the chart of accounts.'); } });
    return () => { alive = false; };
  }, [limited]);
  const shown = (chart || []).filter((a) => !text.trim() || `${a.code} ${a.title}`.toLowerCase().includes(text.trim().toLowerCase()));

  const save = (e) => {
    e.preventDefault();
    const accountants = {};
    rows.filter((r) => r.email && mine(r.entity)).forEach((r) => { (accountants[r.entity] ||= []).push(r.email); });
    Object.keys(settings?.accountants || {}).filter(mine).forEach((k) => { accountants[k] ||= []; });
    if (!auto && !picked.size) { setError('Pick at least one account, or find them by title.'); return; }
    setBusy(true);
    setError('');
    api.saveAskSettings({ ...(limited ? {} : { accounts: auto ? [] : [...picked], bookkeepers: keepers.filter(Boolean), closedThrough: closed }), accountants })
      .then(onSaved).catch((err) => { setError(err?.message || 'Could not save the settings.'); setBusy(false); });
  };

  return (
    <Dialog title="AMA Settings" onClose={onClose} onSubmit={save} busy={busy} submitLabel="Save" error={error} width={680}
      sub="Which accounts hold the Ask My Accountant lines, and who answers the questions.">
      {!limited && (
        <div>
          <span style={fieldLabel}>Ask My Accountant Accounts</span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 6 }}>
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            Find them by title ("Ask My Accountant", "Ask Accountant", "Suspense")
          </label>
          {!auto && (
            <div style={{ border: '1px solid var(--border-color)', borderRadius: 8, padding: 8 }}>
              <input type="text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter accounts" aria-label="Filter accounts" style={{ ...control, width: '100%', marginBottom: 6 }} />
              <div style={{ maxHeight: 200, overflowY: 'auto', display: 'grid', gap: 2 }}>
                {chart === null ? <div className="nx-skel" style={{ height: 60 }} /> : shown.map((a) => (
                  <label key={a.code} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                    <input type="checkbox" checked={picked.has(a.code)} onChange={(e) => setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(a.code); else n.delete(a.code); return n; })} />
                    <span className="acct-code">{a.code}</span>{a.title}{a.detected && <Chip tone="brand">Found By Title</Chip>}
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      <div>
        <span style={fieldLabel}>Accountants</span>
        <div style={{ display: 'grid', gap: 6 }}>
          {everyEntity.length > 0 && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Every Entity: {everyEntity.map((p) => p.name || p.email).join(', ')} - set by someone with access to every entity.
            </div>
          )}
          {rows.map((r, i) => (
            <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) auto', gap: 6, alignItems: 'center' }}>
              <EntityPicker entities={entities} value={r.entity} onChange={(code) => setRows((x) => x.map((y, j) => (j === i ? { ...y, entity: code } : y)))}
                noneLabel={limited ? '' : 'Every Entity'} ariaLabel={`Entity ${i + 1}`} active={false} style={{ ...control, width: '100%', maxWidth: 'none' }} />
              <PersonSelect people={people} value={r.email} onChange={(v) => setRows((x) => x.map((y, j) => (j === i ? { ...y, email: v } : y)))} ariaLabel={`Accountant ${i + 1}`} />
              <button type="button" className="icon-btn" aria-label={`Remove accountant ${i + 1}`} onClick={() => setRows((x) => x.filter((_y, j) => j !== i))} style={{ padding: 4, color: 'var(--text-muted)' }}><Trash2 size={13} /></button>
            </div>
          ))}
          <button type="button" className="secondary-btn" onClick={() => setRows((x) => [...x, { entity: limited ? (entities[0]?.code || '') : '', email: '' }])}
            style={{ justifySelf: 'start', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, height: 28, padding: '0 10px' }}>
            <Plus size={13} /> Add Accountant
          </button>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>A question goes to the first accountant of its entity, else the first for every entity, else the last one the asker picked.</div>
        </div>
      </div>
      <div>
        <span style={fieldLabel}>Bookkeepers</span>
        {limited ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {(settings?.bookkeepers || []).map((p) => p.name || p.email).join(', ') || 'None set'} - set by someone with access to every entity.
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 6 }}>
            {settings?.bookkeepersFromEnv && !keepers.length && (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {settings.bookkeeperSource === 'seed'
                  ? `The team's bookkeepers, matched by name on the People list: ${(settings.bookkeepers || []).map((p) => p.name || p.email).join(', ') || 'nobody yet'}.`
                  : `From the server's settings: ${(settings.bookkeepers || []).map((p) => p.name || p.email).join(', ')}.`}
                {(settings.unmatchedBookkeepers || []).length > 0 && ` Not matched to exactly one person: ${settings.unmatchedBookkeepers.join(', ')}.`}
                {' '}Add people here to replace them.
              </div>
            )}
            {keepers.map((email, i) => (
              <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 6, alignItems: 'center' }}>
                <PersonSelect people={people} value={email} onChange={(v) => setKeepers((x) => x.map((y, j) => (j === i ? v : y)))} ariaLabel={`Bookkeeper ${i + 1}`} />
                <button type="button" className="icon-btn" aria-label={`Remove bookkeeper ${i + 1}`} onClick={() => setKeepers((x) => x.filter((_y, j) => j !== i))} style={{ padding: 4, color: 'var(--text-muted)' }}><Trash2 size={13} /></button>
              </div>
            ))}
            <button type="button" className="secondary-btn" onClick={() => setKeepers((x) => [...x, ''])}
              style={{ justifySelf: 'start', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, height: 28, padding: '0 10px' }}>
              <Plus size={13} /> Add Bookkeeper
            </button>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Only a bookkeeper can change, send back, approve and push a GL reclass. Anyone else picks the GL and it waits for them.</div>
          </div>
        )}
      </div>
      {!limited && (
        <div>
          <span style={fieldLabel}>Books Closed Through</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ width: 160 }}><DateField value={closed} onChange={(v) => setClosed(v || '')} placeholder="MM/DD/YYYY" title="Books Closed Through" style={{ width: '100%' }} /></div>
            {closed && <button type="button" className="secondary-btn" onClick={() => setClosed('')} style={{ fontSize: 12, height: 26, padding: '0 8px' }}>Clear</button>}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
            No push to Intacct edits an entry dated on or before this day.{settings?.closedThroughDefault && !closed ? ` The server default is ${formatDate(settings.closedThroughDefault)}.` : ''}
            {settings?.pushBatchLimit ? ` Pushes take at most ${settings.pushBatchLimit} ${settings.pushBatchLimit === 1 ? 'line' : 'lines'} at a time.` : ''}
          </div>
        </div>
      )}
    </Dialog>
  );
}

// ── The screen ──────────────────────────────────────────────────────────────
// The column filter row under the headers (Oct 22), styled like Ledger Search's.
const GRID_CSS = `.acct-ask tbody > tr > td { padding-top: var(--ask-py, 5px); padding-bottom: var(--ask-py, 5px); } .acct-ask tbody > tr { cursor: pointer; }
.acct-ask .acct-filter-row td { padding: 3px 4px 4px; background: var(--bg-card); border-bottom: 1px solid var(--border-color); }
.acct-ask .acct-filter-row input, .acct-ask .acct-filter-row select { width: 100%; min-width: 0; box-sizing: border-box; height: 24px; padding: 0 6px; border: 1px solid var(--border-color); border-radius: 6px; font: inherit; font-size: 12px; background: var(--bg-card); color: var(--text-primary); }
.acct-ask .acct-filter-row input::placeholder { color: var(--text-muted); opacity: .7; }
.acct-ask .acct-filter-row input:not(:placeholder-shown) { border-color: var(--wk-brand, #2b45e1); background: var(--wk-brand-tint, #e8ecfd); }
.acct-ask .acct-op-filter { display: flex; gap: 3px; align-items: center; min-width: 0; }
.acct-ask .acct-op-filter select { width: 40px; flex: 0 0 40px; padding: 0 2px; }
.acct-ask .acct-op-filter input { flex: 1 1 auto; min-width: 24px; text-align: right; }`;

export default function AskAccountantTab({ canEdit = false, limited = false }) {
  const custom = useCustomizePrefs(['density', 'pageSize', 'historicalEntities']);
  const py = DENSITIES.find((x) => x.key === custom.density)?.py || '5px';
  const [entities, setEntities] = useState([]);
  const [start] = useState(firstFilters);
  const [entity, setEntity] = useState(start.entity);
  // Items 04 and 05: the period and Full Width are the person's own, saved with their layout.
  const [prefs, setPrefs] = useAccountingPrefs();
  const period = periodRange(prefs.amaPeriod);
  const { from, to } = period;
  const setPeriod = (next) => setPrefs({ amaPeriod: next });
  const pickPeriod = (key) => setPeriod(key === 'custom' ? { key, from, to } : { key });
  const [status, setStatus] = useState(start.status);
  const [mine, setMine] = useState(start.mine);
  const [text, setText] = useState(start.text);
  // Who Should Answer (Neil, 12/21/2026); the bell's Open My Lines picks Me.
  const [answer, setAnswer] = useState(() => (takePendingOpen('amaAnswerBy') ? 'me' : start.answer));
  const people = usePeople();
  const [reloads, setReloads] = useState(0);
  const [res, setRes] = useState({ key: null, data: null, error: null });
  // The row in the side panel. The bell's "Open AMA" names a question
  // (Priyanka, 10/15): it opens here whether or not its line is in the period.
  const [open, setOpen] = useState(() => {
    const id = takePendingOpen('amaThread');
    return id ? { id, kind: 'thread', status: '' } : null;
  });
  const [asking, setAsking] = useState(null);   // the line in the Ask dialog
  const [settings, setSettings] = useState(null);
  const [busy, setBusy] = useState('');
  // CR-13: Notes and reclasses saved since the list was read (no ledger
  // re-read for each), the line in the GL Reclass dialog, and the Other
  // Side read for the rows on screen.
  const [saved, setSaved] = useState({ notes: {}, reclasses: {}, answers: {} });
  const [reclassing, setReclassing] = useState(null);
  const offsets = useOffsets();

  useEffect(() => {
    api.getAccountingLocations?.().then((x) => setEntities(x?.entities || [])).catch(() => setEntities([]));
  }, []);
  useEffect(() => {
    const onMine = () => { takePendingOpen('amaAnswerBy'); setAnswer('me'); };
    window.addEventListener('nexus:ama-answer-by', onMine);
    return () => window.removeEventListener('nexus:ama-answer-by', onMine);
  }, []);
  useEffect(() => {
    const onOpen = (e) => { const id = e.detail?.id; if (id) { takePendingOpen('amaThread'); setOpen({ id, kind: 'thread', status: '' }); } };
    window.addEventListener('nexus:open-ama-thread', onOpen);
    return () => window.removeEventListener('nexus:open-ama-thread', onOpen);
  }, []);
  // A reclass named by its bell or by Dashboard > Approvals (12/15/2026): its
  // line's Change This Line opens once the lines are read; a line outside the
  // period on screen widens it to the line's date first.
  const [wantReclass, setWantReclass] = useState(() => takePendingOpen('amaReclass'));
  useEffect(() => {
    const onOpen = (e) => { if (e.detail?.id) { takePendingOpen('amaReclass'); setWantReclass({ ...e.detail }); } };
    window.addEventListener('nexus:open-ama-reclass', onOpen);
    return () => window.removeEventListener('nexus:open-ama-reclass', onOpen);
  }, []);
  // 10/23 meeting, item 13: Sync reads these lines and questions again
  // (ts.tick), nothing else; an open thread or dialog stays open.
  const ts = useTableSync();
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);
  const key = JSON.stringify([entity, from, to, reloads, ts.tick]);
  useEffect(() => {
    let alive = true;
    ts.read(() => api.getAskItems({ entity, from, to }))
      .then((d) => { if (alive) { setRes({ key, data: d, error: null }); setSaved({ notes: {}, reclasses: {}, answers: {} }); } })
      .catch((e) => { if (alive) setRes({ key, data: null, error: e }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const load = () => setReloads((n) => n + 1);
  const loading = res.key !== key;
  const data = res.data;
  const error = loading ? null : res.error;
  const me = data?.me || '';
  const all = useMemo(() => (data?.rows || []).map((r) => ({
    ...r,
    note: r.id in saved.notes ? saved.notes[r.id] : (r.note || ''),
    reclass: r.id in saved.reclasses ? saved.reclasses[r.id] : (r.reclass || null),
    ...(saved.answers[r.id] || {}),
    otherSide: sideFor(r, offsets.map),
  })), [data, saved, offsets.map]);
  // Whose, the filter box, the column filters and the standard table view
  // (10/23 meeting, item 01) narrow the rows; the status tabs count what they
  // leave, so a count is always what its tab shows. Newest first unless the
  // view sorts otherwise.
  const shownLines = useMemo(() => visibleRows(all, { status: 'All', mine, me, text, answer }), [all, mine, me, text, answer]);
  // The column filters (Oct 22; columnFilters.jsx, shared with MRE).
  const { typed, setFilter, clear: clearTyped, filtering, rows: boxed } = useColumnFilters(shownLines, GRID_COLUMNS, start.cols);
  useEffect(() => {
    if (!onAmaPage()) return;
    try {
      const url = `${window.location.pathname}${amaSearchFor(window.location.search, { entity, status, mine, text, cols: typed, answer })}${window.location.hash}`;
      if (url !== `${window.location.pathname}${window.location.search}${window.location.hash}`) window.history.replaceState(window.history.state, '', url);
    } catch { /* not in a browser */ }
  }, [entity, status, mine, text, typed, answer]);
  // The 12/14/2026 order reaches everyone once (Neil: "Everyone's ask my
  // accountant should reset to the new default once"); saved views are kept.
  const view = useTableView('ama-questions', AMA_VIEW_COLUMNS, boxed, { sort: AMA_SORT, resetOnce: AMA_LAYOUT_RESET, ready: accountingPrefsLoaded() });
  const narrowed = view.rows;
  const rows = useMemo(() => narrowed.filter((r) => status === 'All' || r.status === status), [narrowed, status]);
  const paged = usePaged(rows, custom.pageSize, [status, mine, text, answer, entity, from, to, typed, view.state]);
  // The dimensions with nothing in the lines in view fold away until Show All
  // Columns (12/14/2026, FOLDABLE); a column being filtered or sorted by stays.
  const [allCols, setAllCols] = useState(false);
  const folded = useMemo(() => (allCols ? [] : emptyDimensions(view.columns, rows,
    (c) => columnFilterSet(c, typed[c.key]) || !!view.sortOf(c.key) || !!view.filtered(c.key))), [allCols, view.columns, rows, typed, view.state]); // eslint-disable-line react-hooks/exhaustive-deps
  const foldable = useMemo(() => emptyDimensions(view.columns, rows), [view.columns, rows]);
  const drawn = useMemo(() => {
    const out = new Set(folded.map((c) => c.key));
    return out.size ? { ...view, columns: view.columns.filter((c) => !out.has(c.key)) } : view;
  }, [view, folded]);
  // The page on screen asks for its entries' other side (Charmi, 36:07: "on
  // the first page and not with two clicks").
  const pageKey = missingEntries(paged.rows, offsets.map).join(',');
  useEffect(() => {
    if (pageKey) offsets.load(paged.rows);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageKey]);
  const counts = useMemo(() => {
    if (!data) return {};
    const c = Object.fromEntries(STATUS_FILTERS.map((st) => [st, 0]));
    narrowed.forEach((r) => { if (r.status in c) c[r.status] += 1; c.All += 1; });
    return c;
  }, [data, narrowed]);
  const outside = data?.outside?.count ? data.outside : null;
  const editor = canEdit || !!data?.canEdit;
  const accountsText = (data?.accounts || []).map((a) => `${a.code}${a.title ? ` ${a.title}` : ''}`).join(', ');

  const amaCodes = useMemo(() => new Set((data?.accounts || []).map((a) => a.code)), [data]);
  // Every field of a line can be proposed for change (Neil, 12/02/2026); only
  // a line on an Ask My Accountant account may move to another GL.
  const changeOf = (r) => ((r.entryId || r.entryNo) && !r.readOnly ? setReclassing : undefined);
  const bookkeeper = !!data?.isBookkeeper;
  // CR-13 rework: the push edits the original entry, a few lines at a time.
  const reclassMode = data?.reclassMode || AMA_RECLASS_MODE_DEFAULT;
  // A computer has one slide-out for a line - its question and its changes
  // together (AmaLineSheet, Neil, 12/22/2026). A phone keeps the panel and
  // Change This Line, and so does a server that makes new reclass entries.
  const isPhone = useIsMobile('(max-width: 640px)');
  const oneSheet = !isPhone && reclassMode !== 'new_entry';
  const sheetRow = oneSheet ? open || reclassing : null;
  const awaiting = useMemo(() => all.filter((r) => r.reclass?.status === AWAITING), [all]);
  useEffect(() => {
    if (!wantReclass?.id || loading || !data) return;
    const hit = all.find((r) => r.reclass?.id === wantReclass.id);
    const day = (wantReclass.date || '').slice(0, 10);
    if (!hit && day && (day < from || day > to)) {
      setPeriod({ key: 'custom', from: day < from ? day : from, to: day > to ? day : to });
      setWantReclass({ id: wantReclass.id, date: '' });
      return;
    }
    setWantReclass(null);
    if (hit) setReclassing(hit);
    else dialog.alert('That change is not among the lines on screen. Check the entity and the filters.', { title: 'Change Not Found' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantReclass, loading, data, all]);
  const openPushPage = () => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'accounting', sub: 'ama-push' } }));
  const exportAs = async (format) => {
    setBusy(format);
    try {
      // Every exported line carries its Other Side, read now when not yet on screen.
      const map = await offsets.ensure(rows);
      // Exactly what the view leaves: its rows, order and columns (item 01).
      const sided = rows.map((r) => ({ ...r, otherSide: sideFor(r, map) }));
      const about = exportTable([], { from, to });
      const file = await linesFile(viewTable(sided, view.columns, { title: about.title, period: about.period, subtitle: `${sided.length} ${sided.length === 1 ? 'line' : 'lines'} · ${formatDate(from)} - ${formatDate(to)}`, totals: false }), format);
      downloadBlob(file.name, file);
    } catch (e) {
      dialog.alert(e?.message || 'Could not export the lines.', { title: 'Export Failed' });
    } finally {
      setBusy('');
    }
  };
  const importFile = () => {
    setBusy('intacct');
    api.exportAskReclasses().then((blob) => downloadBlob('ama-reclasses-intacct-gl.csv', blob))
      .catch((e) => dialog.alert(e?.message || 'Could not make the Intacct import file.', { title: 'Export Failed' }))
      .finally(() => setBusy(''));
  };
  const noteSaved = (r, rv) => setSaved((s) => ({ ...s, notes: { ...s.notes, [r.id]: rv?.note ?? '' } }));
  const answerSaved = (r, rv) => setSaved((s) => ({ ...s, answers: { ...s.answers, [r.id]: Object.fromEntries(ANSWER_KEYS.map((k) => [k, rv?.[k] || ''])) } }));
  // The people the lines name, Me and Nobody Yet; a person picked from an address stays in the list.
  const answerChoices = useMemo(() => {
    const opts = answerOptions(all, me);
    return opts.some((o) => o.value === answer) ? opts : [...opts, { value: answer, label: answer }];
  }, [all, me, answer]);
  const reclassSaved = (r, rv) => {
    setSaved((s) => ({ ...s, reclasses: { ...s.reclasses, [r.id]: rv } }));
    if (rv?.status === 'Pushed') load();        // the line (and any question on it) is Resolved now
  };
  const openSettings = () => api.getAskSettings().then(setSettings).catch(() => setSettings({}));

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <style>{GRID_CSS}</style>
      {/* No heading and no sentence of its own (Neil, 12/15/2026: "remove the
          useless line at the top") - the module bar names the page. */}

      {/* One order, as every Accounting toolbar (step 2 of the 12/06/2026 plan,
          Neil 12/15/2026: "match the others"): the period, then the entities,
          the search, this list's own pickers (Status, Whose), View; Refresh,
          the bookkeeper's Push, ... at the end; Export last. */}
      <ControlBar keepWords style={{ ...card, padding: '8px 10px' }} trailing={(
        <ExportMenu disabled={!rows.length} items={[
          { key: 'excel', label: 'Excel', hint: 'The lines on screen, amounts as numbers', onPick: () => exportAs('excel'), busy: busy === 'excel' },
          { key: 'csv', label: 'CSV', hint: 'Plain values, one row per line', onPick: () => exportAs('csv'), busy: busy === 'csv' },
          { key: 'pdf', label: 'PDF', hint: 'Landscape, banded, page numbers', onPick: () => exportAs('pdf'), busy: busy === 'pdf' },
          ...(bookkeeper && reclassMode === 'new_entry' ? [{ key: 'intacct', label: 'Intacct Import File', hint: 'The approved GL reclasses recorded for import', onPick: importFile, busy: busy === 'intacct' }] : []),
        ]} />
      )}>
        {/* Item 04 (chat triage 10/27): Current Month / Previous Month / Custom, MM/DD/YYYY boxes. */}
        <MenuPicker ariaLabel="Period" value={period.key} onChange={pickPeriod} Icon={CalendarDays} title={`Lines dated ${formatDate(from)} - ${formatDate(to)}`}
          options={AMA_PERIODS.map((p) => ({ value: p.key, label: p.label }))} />
        {period.key === 'custom' && (
          <>
            <span style={{ width: 120 }}><DateField value={from} max={to} onChange={(v) => v && setPeriod({ key: 'custom', from: v, to: v > to ? v : to })} placeholder="MM/DD/YYYY" title="Lines dated from" style={{ ...control, width: '100%' }} /></span>
            <span style={{ width: 120 }}><DateField value={to} onChange={(v) => v && setPeriod({ key: 'custom', from: v < from ? v : from, to: v })} placeholder="MM/DD/YYYY" title="Lines dated to" style={{ ...control, width: '100%' }} /></span>
          </>
        )}
        {/* Always on the row (Neil, 12/02/2026: "no entities filter on the navigation bar") - never in More. */}
        <EntityPicker entities={entities} value={entity} onChange={setEntity} noneLabel={limited ? 'My Entities' : 'All Entities'} showHistorical={custom.showHistorical} ariaLabel="Entity" />
        <BarSearch value={text} onChange={setText} label="Filter questions" placeholder="Filter questions" width={200} />
        {/* One dropdown, not four chips (Neil, 12/02/2026: "removing the chips and putting them into a dropdown so we get more room"). */}
        <MenuPicker ariaLabel="Status" value={status} onChange={setStatus} Icon={ListChecks}
          options={STATUS_FILTERS.map((st) => ({ value: st, label: st === 'All' ? 'All Lines' : st, count: counts[st] ?? (loading ? '' : 0) }))} />
        {/* Who Should Answer (Neil, 12/21/2026): on the first line, never folded into More. */}
        <MenuPicker ariaLabel="Who Should Answer" value={answer} onChange={setAnswer} Icon={UserCheck} active={answer !== 'all'}
          title={answer === 'all' ? 'Who Should Answer: Anyone' : `Who Should Answer: ${answerChoices.find((o) => o.value === answer)?.label || answer}`}
          options={answerChoices} />
        <BarMore level={2} active={mine !== 'all' ? 1 : 0}>
        <MenuPicker ariaLabel="Whose" value={mine} onChange={setMine} Icon={UserRound} active={mine !== 'all'}
          options={Object.entries(WHOSE).map(([k, v]) => ({ value: k, label: v }))} />
        </BarMore>
        <TableViewBar view={view} />
        <div className="acct-bar-end">
          {/* The bookkeeper's work waiting stays on the row longest, as MRE's Exceptions. */}
          {bookkeeper && reclassMode !== 'new_entry' && (
            // Always on the row, never folded into More (Neil, 12/22/2026: "the
            // push to Intacct button is getting hidden on smaller screens").
            // It opens Push Reclasses, a page of its own (Neil, 12/21/2026:
            // "instead of making this pop up ... a totally different page") -
            // with nothing waiting it still opens the push history.
            <button type="button" className="secondary-btn" onClick={openPushPage} title="Push Reclasses" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, height: 30, padding: '0 10px', flexShrink: 0 }}>
              <Send size={14} /> Push<span className="acct-bar-label"> Reclasses</span>{awaiting.length > 0 ? ` (${awaiting.length})` : ''}
            </button>
          )}
          <BarMore level={4}>
          <SyncButton onSync={ts.sync} busy={loading && !!data} syncedAt={ts.syncedAt} />
          </BarMore>
          <BarMore level={1}>
          <CustomizeButton {...custom} />
          {editor && (
            <button type="button" className="secondary-btn" onClick={openSettings} title="Settings" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, height: 30, padding: '0 10px' }}>
              <Settings size={14} /> <span className="acct-bar-label">Settings</span>
            </button>
          )}
          </BarMore>
        </div>
      </ControlBar>

      {/* ONE quiet line under the bar, as every Accounting screen: the dates, the
          AMA account, the ledger's trouble and the questions outside the dates. */}
      {data && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 13, padding: '0 4px' }}>
          <span style={{ color: 'var(--text-muted)' }}>{formatDate(from)} - {formatDate(to)}</span>
          {accountsText ? (
            <span title={data.autoDetected ? 'Found by title - Settings picks them by hand' : undefined}>
              AMA {data.accounts.length === 1 ? 'Account' : 'Accounts'} <strong>{accountsText}</strong>{data.autoDetected ? <span style={muted}> (found by title)</span> : null}
            </span>
          ) : (
            <span style={{ color: 'var(--text-secondary)' }}>No Ask My Accountant account was found on the ledger - questions asked on ledger lines still show here.</span>
          )}
          {data.ledgerError && <span style={{ color: 'var(--bad-fg, #dc2626)' }}>The ledger could not be read: {data.ledgerError}</span>}
          {data.cardMemosReading > 0 && (
            <span>
              Reading {data.cardMemosReading.toLocaleString('en-US')} combined {data.cardMemosReading === 1 ? 'line' : 'lines'} from Intacct. Refresh in a few minutes to see every charge.
            </span>
          )}
          {outside && (
            <span role="note" style={{ color: 'var(--text-secondary)', display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <span>
                {outside.count.toLocaleString('en-US')} {outside.count === 1 ? 'question is' : 'questions are'} on lines dated outside these dates
                {outside.open ? ` (${outside.open.toLocaleString('en-US')} not resolved)` : ''}.
              </span>
              <button type="button" className="acct-drill" style={{ fontSize: 13 }}
                onClick={() => setPeriod({ key: 'custom', from: outside.earliest && outside.earliest < from ? outside.earliest : from, to: outside.latest && outside.latest > to ? outside.latest : to })}>
                Include Them
              </button>
            </span>
          )}
        </div>
      )}

      {error && (notAvailable(error) ? (
        <div style={quietLine}>
          <strong style={{ color: 'var(--text-primary)' }}>Ask My Accountant is not available here.</strong> The accounting service is not connected on this environment.
        </div>
      ) : (
        <div style={{ ...bad, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ flex: 1 }}>{error.message || 'Could not read the questions.'}</span>
          <button type="button" className="secondary-btn" onClick={load} style={{ fontSize: 12 }}>Try Again</button>
        </div>
      ))}

      {filtering && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)' }}>
          <span>Column filters on - {rows.length.toLocaleString('en-US')} {rows.length === 1 ? 'line matches' : 'lines match'}.</span>
          <button type="button" onClick={clearTyped} style={{ border: 'none', background: 'none', font: 'inherit', fontSize: '0.75rem', color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}>Clear Column Filters</button>
        </div>
      )}

      {!error && !loading && !all.length && (
        <div style={quietLine}>
          Nothing to ask about in this period. Use the question mark on any line in Ledger Search or a journal entry to ask your accountant.
        </div>
      )}

      {!error && !loading && foldable.length > 0 && (
        <div data-testid="ama-fold-line" className="acct-fold-line" style={{ margin: '0 2px' }}>
          {allCols ? 'Every column is shown.' : `Folded away: ${folded.map((c) => c.label).join(', ')} - nothing in these lines.`}{' '}
          <button type="button" className="acct-note-why" onClick={() => setAllCols((v) => !v)}>{allCols ? 'Fold the Empty Ones' : 'Show All Columns'}</button>
        </div>
      )}

      {!error && (loading || all.length > 0) && (
        <div style={{ ...card, padding: 0, overflow: 'hidden' }} aria-busy={loading}>
          {/* 10/23 meeting, item 05: the lines scroll inside this box; the headings and filter boxes stay pinned. */}
          <div className="req-table-wrapper acct-scroll-box" ref={setBox} data-testid="ama-box" style={fit}>
            <table className="req-table acct-ask acct-sticky-head" style={{ fontVariantNumeric: 'tabular-nums', '--ask-py': py }}>
              <thead>
                <tr>{drawn.columns.map((c) => <ViewHead key={c.key} view={view} col={c} aria-label={c.label} style={{ position: 'relative', ...(c.num ? num : null), ...(view.manualWidth(c.key) ? { width: view.manualWidth(c.key), minWidth: view.manualWidth(c.key), maxWidth: view.manualWidth(c.key) } : null) }} />)}</tr>
                <ColumnFilterRow columns={drawn.columns} typed={typed} onChange={setFilter}
                  cellProps={(c) => ({ style: c.width ? { minWidth: Math.min(c.width, 180) } : undefined })} />
              </thead>
              <tbody>
                {loading && !data ? Array.from({ length: 5 }, (_x, i) => (
                  <tr key={`sk${i}`} aria-hidden="true">{drawn.columns.map((c) => <td key={c.key}><div className="nx-skel" style={{ height: 12, borderRadius: 4, width: '70%' }} /></td>)}</tr>
                )) : !rows.length ? (
                  <tr><td colSpan={drawn.columns.length} style={{ padding: 18, textAlign: 'center', color: 'var(--text-secondary)', cursor: 'default' }}>Nothing here matches - try another status or clear the filters.</td></tr>
                ) : paged.rows.map((r) => {
                  // A width set by hand clips the cell to it (item 01's Manual Width).
                  const w = (k, base = ellipsis) => { const px = view.manualWidth(k); return px ? { ...base, width: px, minWidth: px, maxWidth: px, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } : base; };
                  const nowrap = { whiteSpace: 'nowrap' };
                  return (
                    <tr key={r.id} onClick={() => setOpen(r)} tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(r); }} aria-label={`Open ${r.entryNo || r.accountNo} ${amountText(r)}`}
                      style={loading ? { opacity: 0.6 } : undefined}>
                      {viewCells(drawn, {
                        date: <td style={w('date', nowrap)}>{r.date ? formatDate(r.date) : dash}</td>,
                        entity: <td style={w('entity', nowrap)}>{r.entityCode || dash}</td>,
                        entry: <td style={w('entry', nowrap)}>{r.entryNo || dash}</td>,
                        account: <td style={w('account')} title={`${r.accountNo} ${r.accountTitle}`}><span className="acct-code">{r.accountNo}</span>{r.accountTitle}</td>,
                        otherSide: <td style={w('otherSide', { ...ellipsis, maxWidth: 220 })}><OtherSideCell side={r.otherSide} /></td>,
                        memo: <td style={w('memo', { ...ellipsis, maxWidth: 340 })} title={r.memo || r.cardMemo || undefined}><MemoCell row={r} onOpen={changeOf(r)} /></td>,
                        description: <td style={w('description', { ...ellipsis, maxWidth: 340 })} title={[lineText(r), r.description && r.description !== lineText(r) ? `Entry: ${r.description}` : ''].filter(Boolean).join('\n') || undefined}>{lineText(r) || dash}</td>,
                        docNo: <td style={w('docNo', nowrap)}>{r.docNo || dash}</td>,
                        customer: <td style={w('customer', { ...ellipsis, maxWidth: 200 })}><FieldCell row={r} kind="customer" text={r.customer || ''} onOpen={changeOf(r)} /></td>,
                        employee: <td style={w('employee', { ...ellipsis, maxWidth: 260 })}><FieldCell row={r} kind="employee" text={r.employee || ''} onOpen={changeOf(r)} /></td>,
                        item: <td style={w('item', { ...ellipsis, maxWidth: 260 })}><FieldCell row={r} kind="item" text={r.item || ''} onOpen={changeOf(r)} /></td>,
                        project: <td style={w('project', { ...ellipsis, maxWidth: 260 })}><FieldCell row={r} kind="project" text={r.project || ''} onOpen={changeOf(r)} /></td>,
                        journal: <td style={w('journal', nowrap)}>{r.journal || dash}</td>,
                        debit: <td style={w('debit', num)}>{Number(r.debit) ? <Amount value={r.debit} /> : dash}</td>,
                        credit: <td style={w('credit', num)}>{Number(r.credit) ? <Amount value={r.credit} /> : dash}</td>,
                        department: <td style={w('department', { ...ellipsis, maxWidth: 260 })}><FieldCell row={r} kind="department" text={r.department || ''} onOpen={changeOf(r)} /></td>,
                        vendor: <td style={w('vendor', { ...ellipsis, maxWidth: 200 })}><FieldCell row={r} kind="vendor" text={r.vendor || ''} onOpen={changeOf(r)} /></td>,
                        custom: <td style={w('custom')} title={r.custom || undefined}>{r.custom || dash}</td>,
                        amount: <td style={w('amount', num)}><Amount value={r.amount} /></td>,
                        notes: <td style={w('notes', {})}><NoteCell key={`${r.id}:${r.note}`} row={r} onSaved={noteSaved} /></td>,
                        answerBy: <td style={w('answerBy', {})}><AnswerByCell row={r} people={people} onSaved={answerSaved} /></td>,
                        reclass: <td style={w('reclass', { minWidth: 220 })}>{amaCodes.has(r.accountNo) && cellEditable(r.reclass, bookkeeper)
                          ? <GlCell row={r} isBookkeeper={bookkeeper} reclassMode={reclassMode} skip={amaCodes} onSaved={reclassSaved} onMore={setReclassing} />
                          : amaCodes.has(r.accountNo) || r.reclass ? <ReclassCell row={r} canMoveGl={amaCodes.has(r.accountNo)} onOpen={setReclassing} /> : dash}</td>,
                        question: <td style={w('question')} title={r.question}>{r.question || <span style={muted}>Not Asked Yet</span>}</td>,
                        askedBy: <td style={w('askedBy', nowrap)}>{person(r.askedByName, r.askedBy) || dash}</td>,
                        accountant: <td style={w('accountant', nowrap)}>{person(r.accountantName, r.accountant) || dash}</td>,
                        status: <td style={w('status', {})}><StatusChips r={r} /></td>,
                        lastReply: <td style={w('lastReply', nowrap)} title={r.lastReplyByName || r.lastReplyBy || undefined}>{r.lastReplyAt ? formatDateTime(r.lastReplyAt) : dash}</td>,
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!loading && <Pager {...paged} style={{ borderTop: '1px solid var(--border-color)' }} />}
        </div>
      )}

      {sheetRow && (
        <AmaLineSheet key={`line:${sheetRow.id}`} row={all.find((r) => r.id === sheetRow.id) || sheetRow} rows={all} me={me} people={people} canEdit={editor} isBookkeeper={bookkeeper}
          pushToIntacct={!!data?.pushToIntacct} amaCodes={amaCodes} splitCharges={SplitCharges} reclassed={Reclassed}
          onClose={() => { setOpen(null); setReclassing(null); }} onChanged={load} onNoteSaved={noteSaved} onAnswerSaved={answerSaved}
          onReviewSaved={(id, rv) => { const r = all.find((x) => x.lineId === id || x.id === id); if (r) reclassSaved(r, rv); }}
          onAsked={(t) => { setReclassing(null); setOpen({ ...t, kind: 'thread' }); load(); }} />
      )}
      {!oneSheet && open && <ThreadPanel key={`thread:${open.id}`} row={all.find((r) => r.id === open.id) || open} me={me} canEdit={editor} onClose={() => setOpen(null)} onChanged={load} onAsk={(r) => setAsking(r)}
        onReclass={changeOf(open)} canMoveGl={amaCodes.has(open.accountNo)} />}
      {!oneSheet && reclassing && (
        <ReclassDialog key={`reclass:${reclassing.id}`} row={all.find((r) => r.id === reclassing.id) || reclassing} side={(all.find((r) => r.id === reclassing.id) || reclassing).otherSide}
          isBookkeeper={bookkeeper} pushToIntacct={!!data?.pushToIntacct} reclassMode={reclassMode} canMoveGl={amaCodes.has(reclassing.accountNo)} onClose={() => setReclassing(null)} onSaved={(rv) => reclassSaved(reclassing, rv)} />
      )}
      {asking && (
        <AskAccountantDialog line={asking} onClose={() => setAsking(null)}
          onAsked={(t) => { setAsking(null); setOpen({ ...t, kind: 'thread' }); load(); }} />
      )}
      {settings && (
        <SettingsDialog settings={settings} entities={entities} limited={limited} onClose={() => setSettings(null)}
          onSaved={() => { setSettings(null); load(); }} />
      )}
    </div>
  );
}
