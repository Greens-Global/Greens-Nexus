import { useEffect, useMemo, useState } from 'react';
import { ClipboardCheck, Download } from 'lucide-react';
import SidePanel from './SidePanel';
import { WarnMark } from './warnMark';
import { formatDate } from '../../lib/datetime';
import { frequencyLabel } from './recurringShared';
import { openTaskAnywhere } from '../../tasks/openTask';
import {
  REASONS, REASON, exceptionsSentence, fixButton, fixText, itemText, kindLabel, money, monthText, monthsText, reasonHeadline, taskText, waitingText,
} from './mreExceptionsModel';

// MRE > Exceptions, the screen (Neil, 12/02/2026). The rules are
// mreExceptionsModel.js; this draws them, by the 11/17 design rule: type and
// hairlines, a state as plain colored words on the row's own line - no boxes
// around the groups, no pills, no colored bars, no eyebrows.
//
//   ExceptionsButton   the control bar's count: the months to review
//   ExceptionsPanel    the list in the right-side panel, in three groups
//   NoteEditor         the note on a month (also used by the month panel)
//   MonthFacts         "Note by ...", "Task open, due ..." under a month
//
// A click on a month's line opens that month (its ledger lines, its note);
// Back to Exceptions returns here.

const BAD = 'var(--bad-fg, #dc2626)';
const OK = 'var(--ok-fg, #15803d)';
const WARN = 'var(--warn-fg)';
// Brand as TEXT: the brand in light mode, lifted to read on the dark card (style.css --wk-brand-ink).
const BRAND_INK = 'var(--wk-brand-ink)';
const TONE = { over: BAD, missed: BAD, overdue: BAD, short: WARN };
const link = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontWeight: 600, color: BRAND_INK, cursor: 'pointer', textAlign: 'left' };
const quiet = { fontSize: 12, color: 'var(--text-muted)' };
const field = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', display: 'block', marginBottom: 4 };
const day = (stamp) => (stamp ? formatDate(String(stamp).slice(0, 10)) : '');

/** The control bar's count. */
export function ExceptionsButton({ count = 0, fix = 0, open = false, onClick }) {
  const clean = !count && !fix;
  const text = count ? `${count.toLocaleString('en-US')} To Review` : fix ? `${fix.toLocaleString('en-US')} To Fix` : 'Nothing To Review';
  return (
    <button type="button" className="secondary-btn" onClick={onClick} aria-pressed={open} aria-label={`Exceptions: ${text}`}
      title={clean ? 'Exceptions: nothing is off in what is shown' : 'Exceptions: the months that are Over, Short or Missed, what to do about each - click for the list'}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, height: 30, padding: '0 10px', whiteSpace: 'nowrap' }}>
      <ClipboardCheck size={14} /> <span className="acct-bar-label">Exceptions</span>
      <span data-testid="exceptions-count" style={{ fontSize: 12, fontWeight: 600, display: 'inline-flex', alignItems: 'center', color: clean ? OK : WARN }}>
        {!clean && <WarnMark size={12} />}{text}
      </span>
    </button>
  );
}

/** "Note by Charmi Patel, 12/03/2026: ...", "Task open, due 12/09/2026 - Open Task". Plain lines. */
export function MonthFacts({ note, showNote = true, showTask = true }) {
  if (!note) return null;
  const words = (note.note || '').trim();
  const task = showTask ? taskText(note, formatDate) : '';
  if (!(showNote && (words || note.reason)) && !task && !note.reviewedAt) return null;
  return (
    <span data-testid="month-facts" style={{ display: 'grid', gap: 2, fontSize: 12, color: 'var(--text-secondary)' }}>
      {showNote && (words || note.reason) && (
        <span>
          <span style={{ color: 'var(--text-muted)' }}>{note.reason && REASON[note.reason] ? `${REASON[note.reason]}. ` : ''}Note by {note.noteBy || 'someone'}{note.noteAt ? `, ${day(note.noteAt)}` : ''}{words ? ': ' : ''}</span>{words}
        </span>
      )}
      {task && (
        <span>
          <span style={{ color: note.task.done ? OK : 'var(--text-secondary)', fontWeight: 600 }}>{task}</span>
          {' '}<button type="button" style={link} onClick={() => openTaskAnywhere(note.task.id)}>Open Task</button>
        </span>
      )}
      {note.reviewedAt && <span style={{ color: 'var(--text-muted)' }}>Reviewed by {note.reviewedBy || 'someone'}, {day(note.reviewedAt)}</span>}
    </span>
  );
}

// What was typed and not saved, kept while the page is open (memory only):
// a panel closed by Escape or another click loses nothing.
const DRAFTS = new Map();
export const clearNoteDrafts = () => DRAFTS.clear();

/**
 * The note on a month. `choices` are the months it may go on - [{ month, text,
 * on }], more than one shows them as checkboxes ("also the other months that
 * are Over"). onSave({ months, note, reason }) returns a promise.
 */
export function NoteEditor({ draftKey, choices, note = null, onSave, onCancel = null, autoFocus = false }) {
  const saved = useMemo(() => ({ text: note?.note || '', reason: note?.reason || '' }), [note]);
  const kept = DRAFTS.get(draftKey);
  const [text, setText] = useState(kept?.text ?? saved.text);
  const [reason, setReason] = useState(kept?.reason ?? saved.reason);
  const [picked, setPicked] = useState(() => choices.filter((c) => c.on).map((c) => c.month));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty = text.trim() !== saved.text.trim() || reason !== saved.reason;
  useEffect(() => {
    if (!draftKey) return;
    if (dirty) DRAFTS.set(draftKey, { text, reason }); else DRAFTS.delete(draftKey);
  }, [draftKey, dirty, text, reason]);
  const removing = !text.trim() && !reason && !!(saved.text || saved.reason);
  const ready = picked.length > 0 && (dirty || (picked.length > 1 && (text.trim() || reason))) && (text.trim() || reason || removing);
  const save = () => {
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    Promise.resolve(onSave({ months: picked, note: text.trim(), reason }))
      .then(() => { DRAFTS.delete(draftKey); setBusy(false); })
      .catch((e) => { setError(e?.message || 'Could not save the note.'); setBusy(false); });
  };
  const cancel = () => { DRAFTS.delete(draftKey); setText(saved.text); setReason(saved.reason); onCancel?.(); };
  const id = `mre-note-${String(draftKey || 'x').replace(/[^a-z0-9]+/gi, '-')}`;
  return (
    <div data-testid="month-note-editor" style={{ display: 'grid', gap: 8 }}>
      <div>
        <label htmlFor={id} style={field}>Note</label>
        <textarea id={id} value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} rows={3} autoFocus={autoFocus}
          placeholder="Why was this month higher or lower?" style={{ width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: 13, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-card)', color: 'var(--text-primary)', resize: 'vertical' }} />
      </div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <div>
          <label htmlFor={`${id}-reason`} style={field}>Reason (Optional)</label>
          <select id={`${id}-reason`} value={reason} onChange={(e) => setReason(e.target.value)} style={{ font: 'inherit', fontSize: 13, height: 32, borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-card)', color: 'var(--text-primary)', padding: '0 8px' }}>
            <option value="">No Reason</option>
            {REASONS.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
        </div>
        <span style={{ flex: 1 }} />
        {(dirty || onCancel) && <button type="button" className="secondary-btn" onClick={cancel} disabled={busy}>{dirty ? 'Discard' : 'Cancel'}</button>}
        <button type="button" className="primary-btn" onClick={save} disabled={!ready || busy}>{busy ? 'Saving...' : removing ? 'Remove Note' : 'Save Note'}</button>
      </div>
      {choices.length > 1 && (
        <fieldset style={{ border: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
          <legend style={{ ...field, padding: 0 }}>This note goes on</legend>
          {choices.map((c) => (
            <label key={c.month} style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 13, cursor: 'pointer' }}>
              <input type="checkbox" checked={picked.includes(c.month)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, c.month].sort() : p.filter((m) => m !== c.month)))} />
              <span>{c.text}</span>
            </label>
          ))}
        </fieldset>
      )}
      {error && <span role="alert" style={{ fontSize: 12, color: BAD }}>{error}</span>}
    </div>
  );
}

function Group({ title, count, caption, children }) {
  return (
    <section aria-label={title} style={{ display: 'grid', gap: 2 }}>
      <h4 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>{title}{count ? <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}> - {count}</span> : null}</h4>
      {caption && <p style={{ margin: '2px 0 4px', fontSize: 12, color: 'var(--text-muted)' }}>{caption}</p>}
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>{children}</ul>
    </section>
  );
}

const rowStyle = { display: 'grid', gap: 4, padding: '10px 0', borderTop: '1px solid var(--border-color)' };

function Head({ entry, onShow }) {
  const l = entry.line;
  return (
    <span style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
      <button type="button" style={{ ...link, fontWeight: 700, fontSize: 13, color: 'var(--text-primary)' }} onClick={() => onShow(entry)} title="Show this line in the table"
        aria-label={`Show ${l.vendorName || l.vendorId} in the table`}>{l.vendorName || l.vendorId}</button>
      <span style={quiet}>{l.entityName || l.entityCode} · {frequencyLabel(l)} {money(l.expectedAmount)}</span>
    </span>
  );
}

/** One month's line: what it reads, in its own color; a click opens the month. */
function Item({ entry, item, onMonth, showNote = true, showTask = true }) {
  return (
    <span style={{ display: 'grid', gap: 2 }}>
      <button type="button" style={{ ...link, fontWeight: 500, fontSize: 13, color: TONE[item.kind] || 'inherit' }} onClick={() => onMonth(entry, item)}
        title="Open this month: its ledger lines and its note" aria-label={`Open ${monthText(item.month)} of ${entry.line.vendorName || entry.line.vendorId}: ${kindLabel(item.kind)}`}>{itemText(item)}</button>
      <MonthFacts note={item.note} showNote={showNote} showTask={showTask} />
    </span>
  );
}

function LookRow({ entry, canEdit, busy, onMonth, onShow, onNote, onTask, onReview }) {
  const [writing, setWriting] = useState(false);
  const months = entry.items.map((i) => i.month);
  const first = entry.items.find((i) => (i.note?.note || '').trim() || i.note?.reason)?.note || null;
  const open = entry.items.some((i) => i.note?.task && !i.note.task.done);
  const key = `x|${entry.id}|${months.join(',')}`;
  // One note or one task on every month of the line is said once, under the months.
  const lead = entry.items[0].note;
  const said = (n) => `${n?.reason || ''}|${(n?.note || '').trim()}`;
  const many = entry.items.length > 1;
  const oneNote = many && said(lead) !== '|' && entry.items.every((i) => said(i.note) === said(lead));
  const oneTask = many && !!lead?.task && entry.items.every((i) => i.note?.task?.id === lead.task.id);
  return (
    <li data-exception={entry.id} style={rowStyle}>
      <Head entry={entry} onShow={onShow} />
      {entry.items.map((i) => <Item key={i.month} entry={entry} item={i} onMonth={onMonth} showNote={!oneNote} showTask={!oneTask} />)}
      {(oneNote || oneTask) && <MonthFacts note={{ ...lead, reviewedAt: null }} showNote={oneNote} showTask={oneTask} />}
      {entry.insight && <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{entry.insight}</span>}
      {canEdit && (writing ? (
        <NoteEditor draftKey={key} autoFocus note={first} choices={entry.items.map((i) => ({ month: i.month, text: `${monthText(i.month)} - ${kindLabel(i.kind)}`, on: true }))}
          onSave={(body) => onNote(entry, body).then(() => setWriting(false))} onCancel={() => setWriting(false)} />
      ) : (
        <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
          <button type="button" className="secondary-btn" onClick={() => setWriting(true)} disabled={busy}>{first ? 'Edit Note' : 'Add Note'}</button>
          {!open && <button type="button" className="secondary-btn" onClick={() => onTask(entry)} disabled={busy}>Create Task</button>}
          <button type="button" className="secondary-btn" onClick={() => onReview(entry, true)} disabled={busy}>Mark Reviewed</button>
        </span>
      ))}
    </li>
  );
}

function FixRow({ entry, canEdit, busy, onMonth, onShow, onFix, onEdit }) {
  const [open, setOpen] = useState(false);
  const fix = entry.fix;
  return (
    <li data-exception={entry.id} style={rowStyle}>
      <Head entry={entry} onShow={onShow} />
      <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        Over or Short in {monthsText(entry.items.map((i) => i.month))}.{' '}
        <button type="button" style={{ ...link, fontWeight: 500 }} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Hide the Months' : 'Show the Months'}</button>
      </span>
      {open && entry.items.map((i) => <Item key={i.month} entry={entry} item={i} onMonth={onMonth} />)}
      {entry.insight && <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{entry.insight}</span>}
      <span style={{ fontSize: 13, fontWeight: 600 }}>{fixText(fix, entry.line)}</span>
      {canEdit && (
        <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
          {fix.kind === 'edit'
            ? <button type="button" className="secondary-btn" onClick={() => onEdit(entry)} disabled={busy}>Edit Line</button>
            : <>
              <button type="button" className="primary-btn" onClick={() => onFix(entry)} disabled={busy} aria-label={`${fixButton(fix)} for ${entry.line.vendorName || entry.line.vendorId}`}>{fixButton(fix)}</button>
              <button type="button" className="secondary-btn" onClick={() => onEdit(entry)} disabled={busy}>Edit Line</button>
            </>}
        </span>
      )}
    </li>
  );
}

/**
 * The Exceptions list in the right-side panel.
 *   ex        buildExceptions(...)
 *   summary   summarizeNotes(...)
 *   onMonth(entry, item)  open that month      onShow(entry)  show the line in the table
 *   onNote(entry, { months, note, reason })    onReview(entry, reviewed)
 *   onTask(entry)   onFix(entry)   onEdit(entry)   onExport()
 */
export function ExceptionsPanel({ caption, ex, summary, canEdit = false, busy = false, status = '', error = '', notesError = '', onMonth, onShow, onNote, onReview, onTask, onFix, onEdit, onExport, onClose }) {
  const [showDone, setShowDone] = useState(false);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !/^(TEXTAREA|INPUT|SELECT)$/.test(e.target?.tagName || '')) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const c = ex.counts;
  const nothing = !c.fix && !c.look && !c.waiting;
  const act = { canEdit, busy, onMonth, onShow };
  return (
    <SidePanel label="Exceptions" title="Exceptions" caption={caption} onClose={onClose}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <p data-testid="exceptions-sentence" style={{ margin: 0, flex: 1, minWidth: 220, fontSize: 14, fontWeight: 600, color: nothing ? OK : 'var(--text-primary)' }}>{exceptionsSentence(ex)}</p>
        <button type="button" className="secondary-btn" onClick={onExport} disabled={busy || (nothing && !c.reviewed)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}><Download size={13} /> Export to Excel</button>
      </div>
      {status && <div role="status" style={{ fontSize: 13, color: OK }}>{status}</div>}
      {error && <div role="alert" style={{ fontSize: 13, color: BAD }}>{error}</div>}
      {notesError && <div role="status" style={{ fontSize: 13, color: WARN }}><WarnMark />{notesError}</div>}

      {summary && (summary.groups.length > 0) && (
        <section aria-label="What The Notes Say" style={{ display: 'grid', gap: 4 }}>
          <h4 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>What The Notes Say</h4>
          {summary.groups.map((g) => (
            <div key={g.key} style={{ display: 'grid', gap: 2 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>{reasonHeadline(g)}</span>
              {g.entries.map((e) => (
                <span key={`${e.id}|${e.months}|${e.text}`} style={{ fontSize: 12, color: 'var(--text-secondary)', paddingLeft: 12 }}>
                  {e.vendor}, {e.months}: {e.text}{e.by ? <span style={{ color: 'var(--text-muted)' }}> ({e.by})</span> : null}
                </span>
              ))}
            </div>
          ))}
          {summary.unexplained > 0 && <span style={quiet}>{summary.unexplained.toLocaleString('en-US')} {summary.unexplained === 1 ? 'month' : 'months'} to review {summary.unexplained === 1 ? 'has' : 'have'} no note yet.</span>}
        </section>
      )}

      {c.fix > 0 && (
        <Group title="Fix The Line" count={`${c.fix} ${c.fix === 1 ? 'line' : 'lines'}`}
          caption="Most months on these lines are off because the line's own amount or variance is out of date. Nothing changes until you press the button.">
          {ex.fix.map((e) => <FixRow key={e.id} entry={e} {...act} onFix={onFix} onEdit={onEdit} />)}
        </Group>
      )}
      {c.look > 0 && (
        <Group title="Needs A Look" count={`${c.look} ${c.look === 1 ? 'month' : 'months'}`}
          caption="One-offs. Say why in a note, or create a task to find out; then mark the line reviewed.">
          {ex.look.map((e) => <LookRow key={e.id} entry={e} {...act} onNote={onNote} onTask={onTask} onReview={onReview} />)}
        </Group>
      )}
      {c.waiting > 0 && (
        <Group title="Waiting On The Books" count={`${c.waiting}`} caption={waitingText(ex)}>
          {ex.waiting.map((e) => (
            <li key={e.id} data-exception={e.id} style={{ ...rowStyle, padding: '6px 0' }}>
              <span style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <button type="button" style={{ ...link, fontWeight: 600, fontSize: 13, color: 'var(--text-primary)' }} onClick={() => onMonth(e, e.items[0])}
                  aria-label={`Open ${monthText(e.items[0].month)} of ${e.line.vendorName || e.line.vendorId}`}>{e.line.vendorName || e.line.vendorId}</button>
                <span style={quiet}>{e.line.entityName || e.line.entityCode} · {money(e.items[0].expected)} expected</span>
              </span>
            </li>
          ))}
        </Group>
      )}
      {c.reviewed > 0 && (
        <section aria-label="Reviewed" style={{ display: 'grid', gap: 2 }}>
          <button type="button" style={{ ...link, fontSize: 13 }} aria-expanded={showDone} onClick={() => setShowDone((s) => !s)}>
            {showDone ? 'Hide' : 'Show'} Reviewed - {c.reviewed} {c.reviewed === 1 ? 'month' : 'months'}
          </button>
          {showDone && (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {ex.reviewed.map((e) => (
                <li key={e.id} data-exception={e.id} style={rowStyle}>
                  <Head entry={e} onShow={onShow} />
                  {e.items.map((i) => <Item key={i.month} entry={e} item={i} onMonth={onMonth} />)}
                  {canEdit && <span><button type="button" className="secondary-btn" onClick={() => onReview(e, false)} disabled={busy}>Back To Review</button></span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <p style={{ ...quiet, margin: 0 }}>
        A month is listed when it reads Over, Short or Missed, or when an annual or periodic amount is past due with nothing posted. Ended lines are left out. A reviewed month comes back by itself if the ledger figure changes.
      </p>
    </SidePanel>
  );
}

/**
 * Above the ledger lines of one month (LinesPanel's children): where the
 * person came from, what the month reads, the note, and Create Task.
 *   item      the month as Exceptions reads it, or null for a month that is fine
 *   others    the line's other open months, offered for the same note
 */
export function MonthNotePanel({ line, month, cell, statusText = '', note = null, others = [], canEdit = false, canTask = false, onBack = null, onSave, onTask }) {
  const open = note?.task && !note.task.done;
  const choices = [{ month, text: monthText(month), on: true }, ...others.map((o) => ({ month: o.month, text: `Also ${monthText(o.month)} - ${kindLabel(o.kind)}`, on: false }))];
  return (
    <div data-testid="month-note" style={{ display: 'grid', gap: 10, paddingBottom: 12, borderBottom: '1px solid var(--border-color)' }}>
      {onBack && <span><button type="button" style={{ ...link, fontSize: 13 }} onClick={onBack}>&larr; Exceptions</button></span>}
      {statusText && <span style={{ fontSize: 13, color: TONE[cell?.status] || 'var(--text-secondary)', fontWeight: 600 }}>{statusText}</span>}
      <MonthFacts note={note} showNote={!canEdit} />
      {canEdit && note?.noteBy && (note.note || note.reason) && <span style={quiet}>Note by {note.noteBy}{note.noteAt ? `, ${day(note.noteAt)}` : ''}</span>}
      {canEdit
        ? <NoteEditor key={`${line.id}|${month}|${note?.noteAt || ''}`} draftKey={`m|${line.id}|${month}`} note={note} choices={choices} onSave={onSave} />
        : !(note?.note || note?.reason) && <span style={quiet}>No note on this month.</span>}
      {canEdit && canTask && !open && <span><button type="button" className="secondary-btn" onClick={onTask}>Create Task</button></span>}
    </div>
  );
}
