import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft, ArrowRight, Banknote, BookOpen, CalendarDays, CheckCircle2, ChevronDown, Circle, CreditCard, FileText, Hash, RotateCcw, Send, StickyNote, Tag, Undo2, UserCheck, UserRound, X,
} from 'lucide-react';
import { api } from '../../api';
import { crisisCheck } from '../../lib/crisisSupport';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { isBypassing } from '../../lib/dialogGuard';
import { Avatar, AvatarName } from '../../tasks/components';
import LoadingButton from '../../ui/LoadingButton';
import { dialog } from '../../ui/dialog';
import { SkeletonBlocks } from '../AsyncState';
import { AnswerByCell } from './AmaAnswerBy';
import { AWAITING, CHECK, NoteCell, OtherSideCell, PreviewTable, PushHelp, PushProgress, PushResult, amaSheetWidth, holdPush, reclassLabel } from './AmaReclass';
import AskAccountantDialog, { PersonSelect, amountText, defaultAccountant, lineFromEntry } from './AskAccountantDialog';
import { EntryGrid, EntryHead, entryFacts } from './EntryGrid';
import EntryStatus, { useEntryStatus } from './EntryStatus';
import { FieldPick, MemoBox } from './FieldPick';
import EntryEditor from './entryEditor/EntryEditor';
import { EDIT_FIELDS, changeSetOf, changeWords, glOpen, useLineEdits } from './lineEdits';
import { control } from './reportControls';
import '../../tasks/taskSheet/taskSheet.css';
import './accountingEntry.css';

// Ask My Accountant's slide-out on a computer (Neil, 12/22/2026: "I think it
// could look a lot better if it somehow matches how tasks look - can we get a
// commonality here?"). It wears the Tasks sheet: a quiet line, the charge as
// the title, one plain sentence that says where it stands, what can be
// changed on the left, the facts in a column on the right, the question box
// always in view at the foot.
//   - The word "Open" that stood at the top right read as a dead button; it
//     was the question's status. The sentence says it, and a real Open
//     Journal Entry button stands there.
//   - Every field a line can change is one row, always in view (Neil: "show
//     all fields and not collapse"): the original, then the change. The
//     amount, the date and the entry's description are on the right, to read
//     ("not changeable and shouldn't be").
//   - Open Journal Entry WIDENS this sheet to the whole entry (EntryGrid,
//     Intacct's order) - never a second sheet on top. Both read one set of
//     changes (lineEdits.js), so Back finds what was typed there. For the
//     people who may push (Neil, 12/23/2026) that wider sheet is the journal
//     entry editor (entryEditor/EntryEditor.jsx): the whole entry, amounts and
//     lines too, with what was picked on this line already in it.
// A phone keeps ThreadPanel and Change This Line (AskAccountantTab.jsx), and
// so does a server that makes new reclass entries.

const person = (name, email) => name || email || '';
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** What the line is called: its own words, else the entry's. */
export const lineTitle = (row) => row.memo || row.cardMemo || row.description || (row.entryNo ? `Entry ${row.entryNo}` : 'Ledger Line');

/** Where a line stands, in words: {text, tone}. */
export function standing({ row, thread, edit, keys, me }) {
  const rv = edit.reviews[keys[0]];
  const words = changeWords(edit, keys);
  if (edit.dirtyKeys.includes(keys[0])) return { text: words, tone: 'now' };
  if (rv?.status === 'Sent Back') return { text: 'sent back by the bookkeeper', tone: 'late' };
  if (rv?.status === CHECK) return { text: 'check it in Intacct', tone: 'late' };
  if (rv?.status === 'Pushed' && rv.toAccount) return { text: rv.pushMode === 'edit' ? `changed in Intacct${rv.approvedAt ? ` on ${formatDate(rv.approvedAt)}` : ''}` : reclassLabel(rv).toLowerCase(), tone: 'done' };
  if (rv?.status === AWAITING) return { text: words, tone: 'now' };
  if (thread?.status === 'Resolved') return { text: thread.movedToAccount ? `resolved, moved to ${thread.movedToAccount}` : 'resolved', tone: 'done' };
  if (row.reclassed) return { text: 'already reclassed in Intacct', tone: 'now' };
  if (thread?.status === 'Answered') return { text: same(me, thread.accountant) ? 'you answered' : `answered by ${person(thread.accountantName, thread.accountant)}`, tone: 'now' };
  if (thread) return { text: same(me, thread.accountant) ? 'waiting for your answer' : `waiting for ${person(thread.accountantName, thread.accountant) || 'an answer'}`, tone: 'now' };
  return { text: 'nobody has asked about it yet', tone: 'now' };
}
const TONE = { late: { color: 'var(--bad-fg)', fontWeight: 600 }, now: { color: 'var(--nx-ink)', fontWeight: 600 }, done: { color: 'var(--ok-fg)', fontWeight: 600 } };

function Fact({ label, Icon, children, tall = false }) {
  return (
    <div className={`tsk-prop${tall ? ' is-tall' : ''}`}>
      <span className="tsk-prop-l">{label}</span>
      <div className="tsk-prop-v">
        <span className="nx-cell" style={{ cursor: 'default', background: 'transparent' }}>
          <span className="nx-cell-ic"><Icon size={15} strokeWidth={1.8} aria-hidden="true" /></span>
          <span className="nx-cell-tx" style={{ whiteSpace: 'normal', lineHeight: 1.35, padding: '6px 0' }}>{children}</span>
        </span>
      </div>
    </div>
  );
}

/** The nine fields of one line: the original, then the change. */
export function LineFields({ line, edit, isBookkeeper, amaCodes }) {
  const [open, setOpen] = useState('');
  const locked = edit.locked(line);
  const pushed = edit.reviews[line.key]?.status === 'Pushed' && !edit.drafts[line.key];
  const fields = EDIT_FIELDS;
  return (
    <div className="ama-fields" role="group" aria-label="The line's fields">
      <div className="ama-row is-head"><span>Field</span><span>Original</span><span /><span>{pushed ? 'Now in Intacct' : 'Change To'}</span></div>
      {fields.map((f) => {
        const st = edit.state(line, f.key);
        const may = !locked && !edit.busy && (f.key !== 'account' || glOpen(line, isBookkeeper));
        const words = f.key === 'memo' ? 'Type a memo' : 'Change';
        return (
          <div key={f.key} className={`ama-row${st.next ? ' is-changed' : ''}`} data-field={f.key}>
            <span className="ama-label">{f.label}</span>
            <span className={`ama-was${st.original ? '' : ' ama-none'}`}>{st.original || 'None'}</span>
            <span className="ama-arrow">{st.next && <ArrowRight size={15} aria-label="changes to" />}</span>
            <div className="ama-to">
              {open === f.key && may ? (
                f.key === 'memo'
                  ? <MemoBox value={st.next || st.original} onKeep={(v) => edit.setField(line.key, 'memo', v)} onDone={() => setOpen('')} />
                  : <FieldPick source={f.source} label={f.label} skip={new Set([...(f.key === 'account' ? amaCodes || [] : []), st.original.split(' ')[0]])}
                    onPick={(o) => edit.setField(line.key, f.key, o)} onDone={() => setOpen('')} />
              ) : may ? (
                <>
                  <button type="button" className="ama-pick" onClick={() => setOpen(f.key)} aria-label={st.next ? `${f.label}: ${st.next}, was ${st.original || 'empty'}. Change it again` : `Change the ${f.label}`}>
                    <span>{st.next || words}</span>{!st.next && f.key !== 'memo' && <ChevronDown size={14} aria-hidden="true" />}
                  </button>
                  {st.next && st.state !== 'pushed' && (
                    <button type="button" className="ama-undo" onClick={() => edit.setField(line.key, f.key, null)} aria-label={`Undo the ${f.label} change`}><Undo2 size={14} aria-hidden="true" /> Undo</button>
                  )}
                </>
              ) : <span className="ama-still">{st.next || 'No change'}</span>}
            </div>
          </div>
        );
      })}
      {locked && !pushed && <p className="ama-note">{locked}.</p>}
    </div>
  );
}

/** Save, preview, push - AMA's own steps, for one line or a whole entry. */
export function ChangeBar({ edit: all, only = null, isBookkeeper, live, lead = '' }) {
  const edit = all.scope(only);
  const nothing = !edit.dirty && !edit.waitingCount;
  if (nothing && !lead) return null;
  const many = edit.pushCount > 1;
  const label = edit.busy === 'push' ? 'Pushing...' : `${live ? 'Approve & Push To Intacct' : 'Approve & Record Dry Run'}${many ? ` (${edit.pushCount})` : ''}`;
  return (
    <div className="ama-bar">
      <span className="ama-bar-words">{lead ? `${lead} ` : ''}{isBookkeeper ? 'Nothing changes in Intacct until you push.' : 'A bookkeeper reviews the change and makes it in Intacct.'}</span>
      <span className="ama-bar-do">
      {edit.dirty && <button type="button" className="ama-quiet" disabled={!!edit.busy} onClick={edit.discard}>Discard</button>}
      <button type="button" className={`${isBookkeeper ? 'secondary-btn' : 'primary-btn'} ama-btn`} disabled={!edit.dirty || !!edit.busy} onClick={edit.save}>
        {edit.busy === 'save' ? 'Saving...' : isBookkeeper ? 'Save Change' : 'Send To Bookkeeper'}
      </button>
      {isBookkeeper && (
        <>
          <button type="button" className="secondary-btn ama-btn" disabled={nothing || !!edit.busy} onClick={edit.preview} title="Reads the entry from Intacct and shows exactly what a push would change">
            {edit.busy === 'preview' ? 'Reading The Entry...' : 'Preview Change'}
          </button>
          <button type="button" className="primary-btn ama-btn" disabled={!edit.pushCount || edit.dirty || !!edit.busy} onClick={() => (live ? holdPush(edit.pushCount, edit.push) : edit.push())}
            title={!edit.pushCount ? 'Preview the change first' : live ? 'Edits the original entry in Intacct exactly as previewed' : 'The Intacct push is switched off on this server - records what it would send'}>
            <Send size={13} aria-hidden="true" /> {label}
          </button>
        </>
      )}
      </span>
    </div>
  );
}

function Outcome({ edit }) {
  const [box, setBox] = useState(null);
  const shown = !!(edit.error || edit.pushing || edit.result || edit.previews.length);
  // What came back is brought into view: a long entry ends below the fold.
  useEffect(() => { if (box && shown) box.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [box, shown, edit.previews, edit.result, edit.error]);
  return (
    <div ref={setBox}>
      {edit.error && <p role="alert" className="ama-note is-bad">{edit.error}</p>}
      {edit.pushing > 0 && <div className="ama-note"><PushProgress busy progress={{ done: 0, total: edit.pushing }} /></div>}
      {edit.result && <div className="ama-note"><PushResult result={edit.result} /></div>}
      {!edit.dirty && edit.previews.map((p, i) => <div key={p.previewId || i} style={{ marginTop: 12 }}><PreviewTable preview={p} /></div>)}
    </div>
  );
}

/** Who changed it and when, and the bookkeeper's Send Back. */
function ReviewWords({ rv, edit, lineKey, isBookkeeper }) {
  const [back, setBack] = useState(null);        // null | the note being typed
  if (!rv?.status) return null;
  return (
    <div className="ama-hist">
      {rv.status === 'Sent Back' && rv.reviewNote && <p role="note" className="ama-note is-bad" style={{ marginTop: 0 }}>Sent back: {rv.reviewNote}</p>}
      {rv.pushError && (rv.status === AWAITING || rv.status === CHECK) && !edit.error && !edit.result && <div role="alert" className="ama-note" style={{ marginTop: 0 }}><PushHelp help={rv.pushHelp} error={rv.pushError} lead={rv.status === CHECK ? '' : 'The last push did not go through. '} /></div>}
      {isBookkeeper && rv.status === CHECK && (
        <button type="button" className="secondary-btn ama-btn" disabled={!!edit.busy} onClick={() => edit.markChecked(lineKey)} style={{ margin: '4px 0 8px' }}>{edit.busy === 'check' ? 'Marking...' : 'Checked In Intacct'}</button>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span>Changed by <AvatarName email={rv.proposedBy} name={person(rv.proposedByName, rv.proposedBy)} size={18}><strong>{person(rv.proposedByName, rv.proposedBy)}</strong></AvatarName>{rv.proposedAt ? ` ${formatDateTime(rv.proposedAt)}` : ''}</span>
        {rv.status === 'Pushed' && <span>, approved by <AvatarName email={rv.approvedBy} name={person(rv.approvedByName, rv.approvedBy)} size={18}><strong>{person(rv.approvedByName, rv.approvedBy)}</strong></AvatarName>{rv.approvedAt ? ` ${formatDateTime(rv.approvedAt)}` : ''}</span>}
        {rv.reclassRef && <span>- Reference {rv.reclassRef}</span>}
        {isBookkeeper && rv.status === AWAITING && !rv.readyToPush && back === null && !edit.dirty && <button type="button" className="ama-undo" onClick={() => setBack('')}><RotateCcw size={13} aria-hidden="true" /> Send Back</button>}
      </div>
      {back !== null && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
          <input type="text" autoFocus value={back} maxLength={1000} onChange={(e) => setBack(e.target.value)} aria-label="Why It Goes Back" placeholder="Why it goes back, e.g. This is rent income, not repairs" style={{ ...control, flex: 1, minWidth: 220 }} />
          <button type="button" className="primary-btn ama-btn" disabled={!!edit.busy} onClick={() => edit.sendBack(lineKey, back.trim()).then((r) => { if (r) setBack(null); })}>Send Back</button>
          <button type="button" className="ama-quiet" onClick={() => setBack(null)}>Cancel</button>
        </div>
      )}
    </div>
  );
}

function Messages({ thread }) {
  return (
    <ol aria-label="Thread" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid' }}>
      {(thread.messages || []).map((m) => {
        const who = person(m.authorName, m.author);
        const role = m.author && m.author === thread.accountant ? 'Accountant' : m.kind === 'question' ? 'asked' : '';
        return m.kind === 'event' ? (
          <li key={m.id} className="tsk-ev" style={{ padding: '6px 0', alignItems: 'center' }}>
            <Avatar email={m.author} name={who} size={18} />
            <span className="tsk-ev-words"><b>{who}</b> - {m.body} <span className="tsk-ev-when">{formatDateTime(m.at)}</span></span>
          </li>
        ) : (
          <li key={m.id} style={{ display: 'grid', gridTemplateColumns: '28px minmax(0, 1fr)', gap: 10, padding: '8px 0' }}>
            <Avatar email={m.author} name={who} size={28} />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 12, color: 'var(--nx-faint)', flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 13, color: 'var(--nx-ink)' }}>{who}</strong>{role && <span>{role}</span>}<span>{formatDateTime(m.at)}</span>
              </div>
              <div style={{ fontSize: 14, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.body}</div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** The question box at the foot: a new question with its accountant, or a reply. */
function Composer({ row, thread, me, people, words, setWords, onSend, busy }) {
  const [settings, setSettings] = useState(null);
  const [picked, setPicked] = useState(null);
  useEffect(() => {
    if (thread) return undefined;
    let alive = true;
    api.getAskSettings().then((s) => { if (alive) setSettings(s || {}); }).catch(() => { if (alive) setSettings({}); });
    return () => { alive = false; };
  }, [thread]);
  const accountant = picked ?? defaultAccountant(settings, row.entityCode);
  const send = () => (words.trim() && (thread || accountant) ? onSend(accountant) : false);
  return (
    <div className="tsk-comp">
      <textarea className="ama-words" value={words} onChange={(e) => setWords(e.target.value)} rows={2} maxLength={4000} aria-label={thread ? 'Reply' : 'Question'}
        placeholder={!thread ? 'Ask a question about this line' : same(me, thread.accountant) ? 'Answer the question' : 'Write a reply'}
        style={{ display: 'block', width: '100%', boxSizing: 'border-box', border: 0, background: 'transparent', color: 'var(--nx-ink)', resize: 'none', padding: '12px 14px 4px', font: 'inherit', fontSize: 14, lineHeight: 1.55 }} />
      <div className="tsk-crow">
        {!thread && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--nx-dim)' }}>
            <label htmlFor="ama-to">Accountant</label> <span style={{ width: 230 }}><PersonSelect id="ama-to" people={people} value={accountant} onChange={setPicked} extra={accountant === settings?.lastAccountant ? settings?.lastAccountantName : null} /></span>
          </span>
        )}
        <span className="tsk-grow" />
        <LoadingButton onClick={send} disabled={!words.trim() || !!busy || (!thread && !accountant)} busyLabel="Sending…" doneLabel="Sent" style={{ fontSize: 13, height: 32, padding: '0 12px' }}>
          {thread ? 'Reply' : 'Ask My Accountant'}
        </LoadingButton>
      </div>
    </div>
  );
}

/** The entry's ledger line a list row stands on: by its id, else the one line on the same account for the same amount. */
export function matchLine(lines, row) {
  const hit = lines.find((l) => String(l.id) === row.lineId);
  if (hit) return hit;
  // One charge of a combined line: the ledger holds only the line they make up.
  if (row.summaryLineId && lines.some((l) => String(l.id) === row.summaryLineId)) return null;
  const amt = Math.round((Number(row.amount) || 0) * 100);
  const like = lines.filter((l) => String(l.gl_code) === row.accountNo && Math.round(((Number(l.debit) || 0) - (Number(l.credit) || 0)) * 100) === amt);
  return like.length === 1 ? like[0] : null;
}

/** The whole entry, in this same sheet. */
function WholeEntry({ row, status, data, error, edit, lines, isBookkeeper, anyGl, amaCodes, live, onBack, onClose, onAsk }) {
  const facts = useMemo(() => entryFacts(data), [data]);
  const byLedger = useMemo(() => new Map(lines.map((l) => [l.ledgerId, l])), [lines]);
  const keys = lines.map((l) => l.key);
  const words = changeWords(edit, keys);
  const totals = data?.totals || { debit: facts.lines.reduce((t, l) => t + (Number(l.debit) || 0), 0), credit: facts.lines.reduce((t, l) => t + (Number(l.credit) || 0), 0) };
  const even = Math.abs(totals.debit - totals.credit) < 0.01;
  return (
    <>
      <div className="ama-entry-top">
        <div className="tsk-meta">
          <button type="button" className="ama-quiet" onClick={onBack} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, paddingLeft: 0 }}><ArrowLeft size={15} aria-hidden="true" /> Back to {lineTitle(row)}</button>
          <span style={{ flex: 1 }} />
          <button type="button" className="tsk-ico" onClick={onClose} title="Close" aria-label="Close"><X size={19} /></button>
        </div>
        <h3 className="tsk-title ama-title">Journal Entry {row.entryNo}</h3>
        <p className="tsk-sentence" style={{ marginTop: 4 }}>
          {facts.entry?.entry_date ? `${amountText({ debit: totals.debit })} on ${formatDate(facts.entry.entry_date)}, ` : ''}
          <span style={TONE.now}>{words ? words : 'click a field to change it'}</span>.
        </p>
      </div>
      {facts.entry && <div className="ama-entry-top"><EntryHead facts={facts} /><div style={{ marginTop: 10 }}><EntryStatus {...status} numbers={Object.fromEntries(facts.lines.map((l, i) => [l.intacct_record_no, i + 1]))} /></div></div>}
      <div className="ama-entry-body">
        {error && <p role="alert" className="ama-note is-bad">{error}</p>}
        {!data && !error && <SkeletonBlocks count={6} />}
        {data && <EntryGrid lines={facts.lines} intacct={facts.intacct} totals={totals} edit={edit} lineOf={(l) => byLedger.get(String(l.id)) || null} isBookkeeper={anyGl} amaCodes={amaCodes} onAsk={onAsk} marks={status.st?.lines} />}
        {data && !even && <p className="ama-note is-bad">This entry is out of balance by {amountText({ debit: totals.debit, credit: totals.credit })}.</p>}
        <Outcome edit={edit} />
      </div>
      <div className="ama-entry-foot"><ChangeBar edit={edit} isBookkeeper={isBookkeeper} live={live} lead={data && even ? `Debits equal credits, ${amountText({ debit: totals.debit })}.` : ' '} /></div>
    </>
  );
}

const UUID = /^[0-9a-f-]{36}$/i;
const CHARGE = /^cc:(\d+)$/;      // one card charge of a combined line (backend ama_review.CHARGE)

export default function AmaLineSheet({
  row: given, rows = [], me, people = [], canEdit = false, isBookkeeper = false, pushToIntacct = false, amaCodes, onClose, onChanged, onReviewSaved, onNoteSaved, onAnswerSaved, onAsked, splitCharges = null, reclassed = null,
}) {
  const isThread = given.kind === 'thread';
  const [thread, setThread] = useState(null);
  // A question opened from its bell is only its id until it is read.
  const row = useMemo(() => (given.accountNo || !thread ? given : { ...given, ...thread }), [given, thread]);
  const [error, setError] = useState('');
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState('');
  const [resolving, setResolving] = useState(null);      // null | the account being typed
  const [whole, setWhole] = useState(false);
  const [entry, setEntry] = useState({ data: null, error: '' });
  const [kept, setKept] = useState({ changes: [], mayStage: false });
  const [asking, setAsking] = useState(null);            // another line of the entry, in the Ask dialog
  const t = thread || row;
  const canClose = canEdit || same(me, t.askedBy) || same(me, t.accountant);

  useEffect(() => {
    if (!isThread) return undefined;
    // The sheet is keyed by the row, so a new row starts it afresh.
    let alive = true;
    api.getAskThread(row.id).then((x) => { if (alive) setThread(x); }).catch((e) => { if (alive) setError(e?.message || 'Could not open the question.'); });
    return () => { alive = false; };
  }, [row.id, isThread]);
  // What Nexus keeps on the entry's lines - with what a pushed line held.
  const entryId = UUID.test(row.entryId || '') ? row.entryId : '';
  useEffect(() => {
    if (!entryId || !api.getAskEntryChanges) return undefined;
    let alive = true;
    Promise.resolve(api.getAskEntryChanges(entryId)).then((d) => { if (alive && d?.changes) setKept({ changes: d.changes, mayStage: !!d.mayStage }); }).catch(() => { /* the row's own change still shows */ });
    return () => { alive = false; };
  }, [entryId]);
  // Reconciled? Closed? (Neil, 12/24/2026) Said before anyone types a change.
  const status = useEntryStatus({ entryId, entryNo: row.entryNo, chargeLine: CHARGE.exec(row.lineId || '')?.[1] || '' });
  // The entry is read the first time it is opened.
  const wantEntry = whole && !entry.data && !(isBookkeeper && entryId);
  useEffect(() => {
    if (!wantEntry || !row.entryId) return undefined;
    let alive = true;
    api.getAccountingEntry(row.entryId).then((d) => { if (alive) setEntry({ data: { ...d, lines: d?.lines || [] }, error: '' }); })
      .catch((e) => { if (alive) setEntry({ data: null, error: e?.message || 'Could not load the entry.' }); });
    return () => { alive = false; };
  }, [wantEntry, row.entryId]);

  // One list of lines for both views. Until the entry is read it is this line alone.
  const lines = useMemo(() => {
    const own = { key: row.lineId || row.id, row, ama: !!amaCodes?.has(row.accountNo), asked: true, source: false, ledgerId: '' };
    if (!entry.data) return [own];
    const { intacct, journal } = entryFacts(entry.data);
    const ledger = entry.data.lines;
    const mine = matchLine(ledger, row);
    const money = row.otherSide?.all?.length === 1 ? row.otherSide.all[0].accountNo : '';
    // The list's own rows on this entry carry the card's words and any change saved on them.
    const listed = new Map();
    const apart = new Set();                              // accounts whose charges the ledger keeps as one line
    rows.filter((r) => r.entryId === row.entryId && r.lineId).forEach((r) => { const m = matchLine(ledger, r); if (m) listed.set(String(m.id), r); else apart.add(r.accountNo); });
    const all = ledger.map((l) => {
      if (l === mine) return { ...own, ledgerId: String(l.id) };
      const g = intacct.find((x) => x.record_no && x.record_no === l.intacct_record_no);
      const made = lineFromEntry(l, g, { ...(entry.data.entry || {}), id: row.entryId }, journal);
      const known = listed.get(String(l.id));
      const r = known || { ...made, amount: (Number(l.debit) || 0) - (Number(l.credit) || 0), departmentId: l.department || '', memo: l.description && l.description !== entry.data.entry?.narration ? l.description : made.memo };
      return { key: String(l.id), ledgerId: String(l.id), row: r, ama: !!amaCodes?.has(String(l.gl_code)), asked: false, source: !!money && String(l.gl_code) === money, split: !known && apart.has(String(l.gl_code)) };
    });
    // A charge the ledger has no line for is still the line this sheet is about.
    return mine ? all : [own, ...all];
  }, [row, rows, entry.data, amaCodes]);
  const reviews = useMemo(() => {
    const out = Object.fromEntries(lines.filter((l) => l.row.reclass?.status).map((l) => [l.key, l.row.reclass]));
    kept.changes.forEach((c) => { const l = lines.find((x) => x.row.lineId === c.lineId); if (l) out[l.key] = c; });
    return out;
  }, [lines, kept]);
  // A bookkeeper without Accounting at Full still works the Ask My Accountant lines.
  const stages = isBookkeeper && kept.mayStage;
  const tell = useCallback((key, rv) => onReviewSaved?.(key, rv), [onReviewSaved]);
  const all = useLineEdits({ lines, reviews, isBookkeeper: stages, onSaved: tell });
  const edit = { ...all, locked: (l) => (l.ama || l.asked || l.split ? lockedFor(l, all.reviews[l.key], isBookkeeper) : all.locked(l)) };
  const own = lines.find((l) => l.key === (row.lineId || row.id)) || lines[0];

  // A preview is what THIS view would push: the other view starts without it.
  const [seed, setSeed] = useState(null);
  const show = (entire) => {
    // What is picked on this line, or waits on it, goes into the whole entry with it.
    const set = edit.drafts[own.key] || (all.reviews[own.key]?.status === AWAITING ? changeSetOf(all.reviews[own.key]) : null);
    if (entire) setSeed(set && Object.keys(set).length ? { ledgerId: String(row.lineId || ''), fields: set } : null);
    edit.clear();
    setWhole(entire);
  };

  // What is typed is asked about before the sheet goes (click off, Escape, X).
  const [leaving, setLeaving] = useState(false);
  const tryClose = () => {
    if (leaving) return;
    const typed = words.trim();
    if ((!typed && !edit.dirty) || isBypassing()) { onClose(); return; }
    setLeaving(true);
    dialog.confirm(edit.dirty ? 'Your changes have not been saved. Discard them?' : isThread ? 'Your reply has not been sent. Discard it?' : 'Your question has not been sent. Discard it?',
      { title: edit.dirty ? 'Unsaved Changes' : isThread ? 'Unsent Reply' : 'Unsent Question', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true })
      .then((ok) => { setLeaving(false); if (ok) onClose(); });
  };
  const closeRef = useRef(tryClose);
  useEffect(() => { closeRef.current = () => (whole ? show(false) : tryClose()); });
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !asking && !document.querySelector('[data-ee-card]')) closeRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [asking]);

  const act = (key, call) => {
    setBusy(key);
    setError('');
    return call().then((next) => { setThread(next); onChanged?.(next); return next; })
      .catch((e) => { setError(e?.message || 'Could not save.'); })
      .finally(() => setBusy(''));
  };
  // For the button: resolves once it went, rejects when it did not (`error` has already said why).
  const send = (accountant) => {
    // Crisis support (11/02/2026): resources card first; the message still goes out.
    if (isThread) {
      return act('reply', () => crisisCheck(words).then(() => api.replyAskThread(t.id, words.trim())))
        .then((next) => { if (!next) throw new Error('The reply was not sent.'); setWords(''); });
    }
    setError('');
    return crisisCheck(words).then(() => api.askAccountant({ ...row, question: words.trim(), accountant }))
      .then((made) => { setWords(''); return () => onAsked?.(made); })
      .catch((e) => { setError(e?.message || 'Could not send the question.'); throw e; });
  };
  const resolve = (moved = '') => act('resolve', () => api.resolveAskThread(t.id, { movedToAccount: moved.trim() })).then((next) => { if (next) setResolving(null); });

  const blank = isThread && !thread && !row.accountNo;
  const where = standing({ row: t, thread: isThread ? t : null, edit, keys: [own.key], me });
  const outline = { height: 30, padding: '0 10px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', marginRight: 6 };
  const counts = changeWords(edit, [own.key]);

  const line = (
    <div className="tsk" data-testid="ama-line">
      <div className="tsk-head">
        <div className="tsk-meta">
          <span className="tsk-meta-words">{['Ask My Accountant', t.entryNo].filter(Boolean).join(' · ')}</span>
          {t.entryId && <button type="button" className="secondary-btn" onClick={() => show(true)} style={outline}><BookOpen size={15} aria-hidden="true" /> Open Journal Entry</button>}
          {isThread && thread && canClose && (thread.status === 'Resolved'
            ? <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => act('reopen', () => api.reopenAskThread(thread.id))} style={outline}><CheckCircle2 size={15} style={{ color: 'var(--ok-fg)' }} aria-hidden="true" /> Reopen</button>
            : <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => setResolving('')} style={outline}><Circle size={15} aria-hidden="true" /> Resolve</button>)}
          <button type="button" className="tsk-ico" onClick={tryClose} title="Close" aria-label="Close"><X size={19} /></button>
        </div>
        <h3 className="tsk-title ama-title">{blank ? 'Question' : lineTitle(row)}</h3>
        <p className="tsk-sentence" data-testid="ama-sentence" style={{ marginTop: 8 }}>{blank ? (error ? '' : 'Opening the question...') : <>{amountText(t)}{t.date ? ` on ${formatDate(t.date)}` : ''}, <span style={TONE[where.tone]}>{where.text}</span>.</>}</p>
        {!blank && <div style={{ marginTop: 8 }}><EntryStatus {...status} /></div>}
      </div>
      <div className="tsk-body">
        <div className="tsk-conv">
          <div className="tsk-scroll nx-scroll">
            {error && <p role="alert" className="ama-note is-bad" style={{ margin: '0 0 12px' }}>{error}</p>}
            {resolving !== null && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 14 }}>
                <label htmlFor="ama-moved" style={{ fontSize: 13, color: 'var(--nx-dim)' }}>Moved To Account</label>
                <input id="ama-moved" type="text" autoFocus value={resolving} maxLength={40} onChange={(e) => setResolving(e.target.value)} placeholder="Optional, e.g. 61000" style={{ ...control, width: 180 }} />
                <button type="button" className="primary-btn ama-btn" disabled={!!busy} onClick={() => resolve(resolving)}>{busy === 'resolve' ? 'Saving...' : 'Mark Resolved'}</button>
                <button type="button" className="ama-quiet" onClick={() => setResolving(null)}>Cancel</button>
              </div>
            )}
            {isThread && splitCharges?.({ row, canMove: canClose, busy, onMove: (c) => act(`relink:${c.lineId}`, () => api.relinkAskThread(t.id, c)) })}
            {reclassed?.({ thread: t, isThread, canClose, busy, onResolve: () => resolve('') })}
            {!blank && <section className="tsk-sec" aria-label="Line Details">
              <h3 className="tsk-h">Line Details{counts && <span className="tsk-count">{counts}</span>}</h3>
              <LineFields line={own} edit={edit} isBookkeeper={stages} amaCodes={amaCodes} />
              <div style={{ marginTop: 12 }}><ChangeBar edit={edit} only={[own.key]} isBookkeeper={isBookkeeper} live={pushToIntacct} /></div>
              <Outcome edit={edit} />
              <ReviewWords rv={edit.reviews[own.key]} edit={edit} lineKey={own.key} isBookkeeper={isBookkeeper} />
            </section>}
            <section className="tsk-sec is-thread" aria-label="Question and Replies">
              <h3 className="tsk-h">Question and Replies</h3>
              {!isThread ? <p className="ama-note" style={{ margin: 0, color: 'var(--nx-faint)' }}>No question yet.</p>
                : thread ? <Messages thread={thread} /> : !error && <SkeletonBlocks count={2} />}
            </section>
          </div>
          {(!isThread || thread) && (
            <div className="tsk-compw"><Composer row={row} thread={isThread ? thread : null} me={me} people={people} words={words} setWords={setWords} onSend={send} busy={busy} /></div>
          )}
        </div>
        <aside className="tsk-det" aria-label="Line Facts">
          <div className="tsk-props">
            {!blank && <Fact label="Amount" Icon={Banknote}>{amountText(t)}</Fact>}
            {t.date && <Fact label="Date" Icon={CalendarDays}>{formatDate(t.date)}</Fact>}
            {t.entryNo && <Fact label="Entry" Icon={Hash}>{t.entryNo}</Fact>}
            {row.otherSide?.all?.length > 0 && <Fact label="Source Account" Icon={CreditCard}><OtherSideCell side={{ ...row.otherSide, shown: row.otherSide.all }} /></Fact>}
            {t.description && <Fact label="Description" Icon={FileText}>{t.description}</Fact>}
            {t.custom && <Fact label="Custom" Icon={Tag}>{t.custom}</Fact>}
            {isThread && <Fact label="Asked By" Icon={UserRound}>{person(t.askedByName, t.askedBy) || '-'}</Fact>}
            {isThread && <Fact label="Accountant" Icon={UserRound}>{person(t.accountantName, t.accountant) || '-'}</Fact>}
            {onNoteSaved && <Fact label="Note" Icon={StickyNote}><span className="ama-own"><NoteCell key={`${row.id}:${row.note}`} row={row} onSaved={onNoteSaved} /></span></Fact>}
            {onAnswerSaved && <Fact label="Who Should Answer" Icon={UserCheck} tall={!!row.answerBy}><span className="ama-own"><AnswerByCell row={row} people={people} onSaved={onAnswerSaved} /></span></Fact>}
          </div>
        </aside>
      </div>
    </div>
  );

  const body = (
    <div className="modal-overlay" role="presentation" onClick={tryClose}>
      <aside className="modal-content nx-popup ama-sheet" role="dialog" aria-modal="true" aria-label={whole ? `Journal Entry ${row.entryNo || ''}`.trim() : 'Ask My Accountant Question'} onClick={(e) => e.stopPropagation()}
        style={{ width: whole ? 'max(85vw, min(1200px, 100vw))' : amaSheetWidth(), maxWidth: '100vw' }}>
        {whole && isBookkeeper && entryId ? (
          <EntryEditor entryId={entryId} entryNo={row.entryNo} chargeLine={CHARGE.exec(row.lineId || '')?.[1] || ''} seed={seed} backTo={lineTitle(row)} onClose={() => show(false)} onPosted={() => { edit.discard(); onChanged?.(); }} />
        ) : whole ? (
          <WholeEntry row={row} status={status} data={entry.data} error={entry.error} edit={edit} lines={lines} isBookkeeper={isBookkeeper} anyGl={stages} amaCodes={amaCodes} live={pushToIntacct}
            onBack={() => show(false)} onClose={tryClose} onAsk={(l, g) => setAsking(lineFromEntry(l, g, { ...(entry.data?.entry || {}), id: row.entryId }, entryFacts(entry.data).journal))} />
        ) : line}
      </aside>
      {/* Its own clicks stay inside it: the sheet behind must not close. */}
      {asking && <div onClick={(e) => e.stopPropagation()} role="presentation"><AskAccountantDialog line={asking} onClose={() => setAsking(null)} onAsked={() => { setAsking(null); onChanged?.(); }} /></div>}
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}

/** An Ask My Accountant line, or one a question stands on: AMA's own rule for who may change it. */
function lockedFor(line, rv, isBookkeeper) {
  if (line.source) return 'The bank or card side of the entry - it follows the charge';
  if (line.row.readOnly) return line.row.readOnly;
  if (line.split) return 'Several card charges in one line - change each charge from the list';
  if (!line.row.entryId && !line.row.entryNo) return 'This line has no journal entry';
  if (!Number(line.row.amount)) return 'This line holds no amount';
  if (rv?.status === 'Pushed' && rv.toAccount) return 'Already changed in Intacct';
  if (rv?.status === CHECK) return 'Check this line in Intacct first';
  if (rv?.status === 'Pushing') return 'Being pushed right now';
  if (rv?.status === AWAITING && !isBookkeeper) return 'With the bookkeeper - only a bookkeeper can change it now';
  return '';
}
