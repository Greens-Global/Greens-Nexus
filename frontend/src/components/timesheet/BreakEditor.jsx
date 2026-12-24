// Edit Breaks (Neil, 12/23/2026: "Adjusting breaks in the time card was not
// working properly and removing them. It kept bugging out"). One sheet for a
// shift's breaks: each break is a row with its start and end as they stand,
// typed over to change them, Remove on the row, Add Break under them - and
// ONE save for all of it (routers/shift_breaks.py), which moves the punches
// instead of adding more beside them. It replaced a form that asked "What
// needs fixing" and could only add a punch or void one.
//
// An employee (self) gets the same sheet; their change goes to the approver as
// ONE request, approved or rejected whole. Asking again replaces it.
//
// The sheet works on the punches as they were when it opened and sends which
// ones it showed (`seen`): one pressed on the clock meanwhile stops the save.
import { useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../api';
import { Modal } from '../../tasks/components';
import LoadingButton from '../../ui/LoadingButton';
import { inputToTyped } from '../../lib/timeTyping';
import { formatHMWords } from '../../lib/hoursText';
import { checkTypedPunches } from '../../lib/longShift';
import { addMinutes, breakIssues, breakWindow, minutesBetween, newBreakAt, rawOf, shiftBreaks, straysToShow, toInput, typedInShift } from '../../lib/shiftBreaks';
import LongShiftWarning from '../LongShiftWarning';

const REASONS_SELF = ['Forgot to punch back in', 'A customer came in', 'Took a call', "It didn't record"];
const REASONS_MANAGER = ['Confirmed with the employee', 'Forgot to punch back in', 'A customer came in'];
const CHIP = { fontSize: 12, fontWeight: 600, padding: '4px 11px', borderRadius: 999, border: '1px solid var(--wk-line2)', background: 'var(--card)', color: 'var(--ink)', cursor: 'pointer', fontFamily: 'inherit' };
const CHIP_ON = { borderColor: 'var(--wk-brand)', color: 'var(--wk-brand-ink)' };
const QUIET = { background: 'none', border: 'none', padding: '4px 0', font: 'inherit', fontSize: 13, fontWeight: 600, cursor: 'pointer' };
const LENGTHS = [30, 45, 60];
const lengthWord = (m) => (m === 60 ? '1 Hour' : `${m} Min`);
const mins = (m) => (m >= 60 ? formatHMWords(m) : `${m} min`);

let rowKey = 0;
const newKey = () => `b${rowKey += 1}`;
// A new break, with the times it suggests - `sug` tells them from typed ones.
const freshRow = (start) => { const end = addMinutes(start, 30); return { key: newKey(), start, end, startId: '', endId: '', sug: `${start}|${end}` }; };

// `onBad`: what is in the box cannot be read as a time. The row must know -
// Save would otherwise go through with the time that was there before.
function TimeBox({ label, value, onChange, onBad, near, win, autoFocus, bad }) {
  const [text, setText] = useState(null);   // what is being typed; null = the value as it reads
  // A time with no AM / PM is read against what the box held BEFORE typing:
  // "101" on the way to "1015" must not turn 10:15 PM into 10:15 AM.
  const from = useRef(value || near);
  const commit = (t) => {
    if (t === null) return;
    if (!t.trim()) { setText(null); onBad(false); if (value) onChange(''); return; }
    const v = typedInShift(t, from.current, win);
    if (!v) { onBad(true); return; }
    setText(null); onBad(false);
    if (v !== value) onChange(v);
  };
  return (
    <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--muted)' }}>{label}
      <input type="text" className="form-input" autoFocus={autoFocus} aria-invalid={bad || undefined}
        value={text ?? inputToTyped(value)} placeholder="12:00 PM" autoComplete="off"
        onFocus={(e) => { from.current = value || near; e.currentTarget.select(); }}
        onChange={(e) => {
          const t = e.target.value;
          setText(t); onBad(false);
          // Read as it is typed, so the length and the total follow without leaving the box.
          const v = typedInShift(t, from.current, win);
          if (v && /\d{3}|:\d\d|[ap]/i.test(t) && v !== value) onChange(v);
        }}
        onBlur={() => commit(text)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(text); } }}
        style={{ width: 128, fontSize: 14, fontVariantNumeric: 'tabular-nums', ...(bad ? { borderColor: 'hsl(var(--color-red))' } : {}) }} />
    </label>
  );
}

/**
 * shifts     the day's shifts (the card's segments with a clock-in)
 * at         which of them to open on
 * add        open with a new break ready (Add > Break)
 * punchMeta  the card's punches by id
 * asks       the employee's requests still waiting for approval
 * onClose    (stale) => stale is true when the card behind needs reading again
 */
export default function BreakEditor({ date, shifts, at = 0, add = false, punchMeta = {}, asks = [], name = '', self = false, onDone, onClose, toastOk }) {
  const [idx, setIdx] = useState(at);
  // As they were when it opened: the card behind may be read again meanwhile.
  const [{ days, meta, nowUtc }] = useState(() => ({ days: shifts, meta: punchMeta, nowUtc: new Date().toISOString().slice(0, 19) }));
  const seg = days[idx];
  const found = useMemo(() => shiftBreaks(seg, meta), [seg, meta]);
  const win = useMemo(() => breakWindow(seg, found.nextIn, nowUtc), [seg, found, nowUtc]);
  const shiftIn = toInput(seg.in), shiftOut = seg.out ? toInput(seg.out) : '';
  const rowsOf = (sg, withNew) => {
    const got = shiftBreaks(sg, meta);
    // A break end with no start is a break whose start never recorded: a row of
    // its own that asks for it, to finish or to remove - never dropped unasked.
    const lone = straysToShow(got).filter((x) => x.kind === 'break_end').map((x) => ({ start: '', startId: '', end: x.at, endId: x.id }));
    const read = (iso) => (iso ? toInput(iso) : '');
    const rows = [...got.breaks, ...lone].sort((x, y) => (x.start || x.end).localeCompare(y.start || y.end))
      .map((b) => ({ key: newKey(), start: read(b.start), end: read(b.end), startId: b.startId, endId: b.endId,
        was: { start: read(b.start), end: read(b.end), rawStart: b.start, rawEnd: b.end } }));
    // Only when asked for: a lunch filled in by itself is one Save away from
    // a break nobody took on a pay record.
    if (withNew) rows.push(freshRow(newBreakAt(rows, breakWindow(sg, got.nextIn, nowUtc))));
    return rows;
  };
  const [rows, setRows] = useState(() => rowsOf(seg, add));
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const [long, setLong] = useState(null);   // the AM / PM guard's question, on a shift with no clock-out
  const [tried, setTried] = useState(false);
  const saving = useRef(false);
  const stale = useRef(false);   // the card behind is out of date: closing reads it again
  const close = () => onClose(stale.current);

  const set = (key, patch) => { setErr(''); setLong(null); setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r))); };
  const live = rows.filter((r) => !r.gone);
  const issues = breakIssues(rows, win);
  const told = straysToShow(found).filter((x) => x.kind === 'break_start');
  // What the employee already asked for about these breaks, still waiting.
  const ids = new Set([...found.breaks.flatMap((b) => [b.startId, b.endId]), ...found.strays.map((x) => x.id)].filter(Boolean));
  const asked = [...asks.filter((q) => (q.status || 'pending') === 'pending' && ((q.action === 'remove' && ids.has(q.targetPunchId))
    || (q.action === 'add' && /^break/.test(q.punchKind) && q.at >= win.in && q.at.slice(0, 19) <= win.limit))),
  ...[...ids].map((id) => meta[id]).filter((m) => m?.editStatus === 'pending' && m.pendingAt)];
  const touched = rows.some((r) => (r.was ? r.gone || r.start !== r.was.start || r.end !== r.was.end : !r.gone));
  const dirty = touched || found.strays.length > 0 || (self && asked.length > 0);
  // What the person did themselves: a suggested break left as it came is not work to lose.
  const typed = rows.some((r) => (r.was ? r.gone || r.start !== r.was.start || r.end !== r.was.end : `${r.start}|${r.end}` !== r.sug));
  const total = live.reduce((n, r) => n + Math.max(0, minutesBetween(r.start, r.end)), 0);
  const span = shiftOut ? minutesBetween(shiftIn, shiftOut) : 0;
  const clean = !Object.keys(issues).length;
  const who = name ? name.split(' ')[0] : 'the employee';

  // The AM / PM guard (Charmi, Oct 21). A closed shift holds its breaks between
  // its own two punches; one still open can run past 11 hours on a typo.
  function longIssue() {
    if (win.out) return null;
    const sides = live.flatMap((r) => ['start', 'end'].filter((k) => r[k] && !(r.was && r[k] === r.was[k])).map((k) => ({ r, k })));
    const issue = checkTypedPunches([{ kind: 'in', at: shiftIn }], sides.map(({ r, k }) => ({ kind: `break_${k}`, at: r[k] })));
    return issue ? { ...issue, ...sides[issue.index] } : null;
  }
  // Said at once, before the button starts working.
  function ready(confirmed) {
    setTried(true); setErr(''); setLong(null);
    if (!dirty) { setErr('Nothing has changed yet.'); return false; }
    if (!clean) return false;
    if (self && (touched || found.strays.length) && !reason.trim()) { setErr('Add a reason so your approver can confirm it.'); return false; }
    const issue = confirmed ? null : longIssue();
    if (issue) { setLong(issue); return false; }
    return !saving.current;
  }
  async function send(confirmed) {
    saving.current = true;
    let got;
    try {
      const body = { note: reason.trim(), seen: [...ids], out_id: seg.outId || '', breaks: live.map((r) => ({
        start: rawOf(r, 'start'), end: r.end ? rawOf(r, 'end') : '', start_id: r.startId, end_id: r.end ? r.endId : '' })) };
      got = self ? await api.timeAskShiftBreaks(seg.inId, { ...body, confirm_long: !!confirmed }) : await api.timeSetShiftBreaks(seg.inId, body);
    } catch (e) {
      if (e?.status === 409 || e?.status === 404) stale.current = true;
      setErr(e?.message || 'Could not save the breaks. Nothing was changed.');
      throw e;
    } finally { saving.current = false; }
    return () => {
      toastOk?.(!self ? 'Breaks saved - the time sheet is updated.'
        : got?.withdrawn ? 'Your request was taken back. The time sheet stays as it is.'
        : 'Request sent to your approver - your time sheet changes once they approve it.');
      window.dispatchEvent(new CustomEvent('nexus:timeclock-changed'));
      onDone();
    };
  }
  const save = () => (ready(false) ? send(false) : undefined);
  const saveNow = async (confirmed = false) => { try { if (ready(confirmed)) (await send(confirmed))(); } catch { /* said in the sheet */ } };

  const day = new Date(`${date}T00:00`);
  const dayText = `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][day.getDay()]}, ${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)}`;
  const reasons = self ? REASONS_SELF : REASONS_MANAGER;

  return (
    <Modal title={self ? 'Fix Your Breaks' : 'Edit Breaks'} onClose={close} width="560px" isDirty={typed || !!reason.trim()} onSave={() => saveNow()} saveText={self ? 'Send Request' : 'Save Breaks'}
      footer={(
        <>
          <button type="button" className="secondary-btn" onClick={close}>Cancel</button>
          <LoadingButton onClick={save} busyLabel={self ? 'Sending…' : 'Saving…'} doneLabel={self ? 'Sent' : 'Saved'}>{self ? 'Send Request' : 'Save Breaks'}</LoadingButton>
        </>
      )}>
      <div data-break-editor style={{ display: 'flex', flexDirection: 'column', maxWidth: 640 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--ink)' }}>{dayText}</div>
        <div style={{ fontSize: 14, color: 'var(--muted)', margin: '2px 0 0' }}>
          {name && !self ? `${name} - shift` : 'Shift'} {inputToTyped(shiftIn)} - {shiftOut ? inputToTyped(shiftOut) : 'still on the clock'}
        </div>
        {days.length > 1 && (
          <div role="group" aria-label="Which shift" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
            {days.map((s, i) => (
              <button key={s.inId || i} type="button" aria-pressed={i === idx} disabled={i !== idx && typed} title={i !== idx && typed ? 'Save or cancel the changes to this shift first' : undefined}
                style={{ ...CHIP, ...(i === idx ? CHIP_ON : {}), ...(i !== idx && typed ? { opacity: 0.5, cursor: 'default' } : {}) }}
                onClick={() => { setIdx(i); setRows(rowsOf(s, add)); setErr(''); setLong(null); setTried(false); }}>
                {inputToTyped(toInput(s.in))} - {s.out ? inputToTyped(toInput(s.out)) : 'now'}
              </button>
            ))}
          </div>
        )}

        <div style={{ marginTop: 16, borderTop: '1px solid var(--line)' }}>
          {rows.map((r, i) => {
            const len = minutesBetween(r.start, r.end);
            const bad = (tried || (r.start && r.end) || r.badStart || r.badEnd) && issues[r.key];
            if (r.gone) return (
              <div key={r.key} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 0', borderBottom: '1px solid var(--line)', fontSize: 14, color: 'var(--muted)' }}>
                <span style={{ flex: 1 }}><s>{r.was.start ? inputToTyped(r.was.start) : 'no start'} - {r.was.end ? inputToTyped(r.was.end) : 'not ended'}</s>{self ? ' - you are asking for this break to come off' : ' - comes off when you save'}</span>
                <button type="button" style={{ ...QUIET, color: 'var(--wk-brand-ink)' }} onClick={() => set(r.key, { gone: false, start: r.was.start, end: r.was.end, badStart: false, badEnd: false })}>Put Back</button>
              </div>
            );
            return (
              <div key={r.key} role="group" aria-label={`Break ${i + 1}`} style={{ padding: '14px 0', borderBottom: '1px solid var(--line)' }}>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 14, flexWrap: 'wrap' }}>
                  <TimeBox label="Break Start" value={r.start} near={r.end || shiftIn} win={win} bad={!!bad && !r.badEnd} autoFocus={i === rows.length - 1 && !!r.sug}
                    onBad={(b) => { if (!!r.badStart !== b) set(r.key, { badStart: b }); }} onChange={(v) => set(r.key, { start: v })} />
                  <TimeBox label="Break End" value={r.end} near={r.start || shiftIn} win={win} bad={!!bad && !r.badStart}
                    onBad={(b) => { if (!!r.badEnd !== b) set(r.key, { badEnd: b }); }} onChange={(v) => set(r.key, { end: v })} />
                  <span style={{ fontSize: 14, fontWeight: 600, padding: '0 0 9px', minWidth: 74 }}>{len > 0 ? mins(len) : r.end || shiftOut ? '' : 'on break now'}</span>
                  <button type="button" style={{ ...QUIET, color: 'var(--dk-red-ink, #b91c1c)', marginBottom: 5 }} aria-label={`Remove break ${i + 1}`}
                    onClick={() => { setErr(''); if (r.was) set(r.key, { gone: true }); else setRows((rs) => rs.filter((x) => x.key !== r.key)); }}>Remove</button>
                </div>
                {r.was && !r.was.end && !r.end && shiftOut && (
                  <div style={{ fontSize: 13, color: 'var(--warn-fg, #b45309)', marginTop: 8 }}>This break was never ended, so everything after {inputToTyped(r.was.start)} counts as break.</div>
                )}
                {r.was && !r.was.start && !r.start && (
                  <div style={{ fontSize: 13, color: 'var(--warn-fg, #b45309)', marginTop: 8 }}>This break has no start, so it does not count. Type when it started, or remove it.</div>
                )}
                {!r.end && r.start && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                    {LENGTHS.map((m) => <button key={m} type="button" style={CHIP} onClick={() => set(r.key, { end: addMinutes(r.start, m) })}>Back After {lengthWord(m)}</button>)}
                  </div>
                )}
                {bad && <div role="alert" style={{ fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-red))', marginTop: 8 }}>{issues[r.key]}</div>}
              </div>
            );
          })}
          {!rows.length && <div style={{ padding: '14px 0', borderBottom: '1px solid var(--line)', fontSize: 14, color: 'var(--muted)' }}>No breaks on this shift.</div>}
        </div>

        <button type="button" style={{ ...QUIET, color: 'var(--wk-brand-ink)', display: 'inline-flex', alignItems: 'center', gap: 5, alignSelf: 'flex-start', margin: '10px 0 0' }}
          onClick={() => { setErr(''); setRows((rs) => [...rs, freshRow(newBreakAt(rs, win))]); }}>
          <Plus size={14} aria-hidden="true" /> Add Break
        </button>

        {span > 0 && clean && (
          <p data-break-total style={{ fontSize: 14, margin: '14px 0 0' }}>
            {formatHMWords(span)} on the clock, {total ? `${mins(total)} on break` : 'no break'} - <strong>{formatHMWords(span - total)} worked</strong>.
            {live.some((r) => { const m = minutesBetween(r.start, r.end); return m > 0 && m <= 10; }) && <span style={{ color: 'var(--muted)' }}> A short rest break may stay paid.</span>}
          </p>
        )}
        {asked.length > 0 && (
          <p data-break-asked style={{ fontSize: 13, color: 'var(--muted)', margin: '8px 0 0' }}>
            {self ? 'You already asked to change these breaks' : `${who === 'the employee' ? 'The employee' : who} already asked to change these breaks`}{asked.find((x) => x.fixText) ? ` from ${asked.find((x) => x.fixText).fixText}` : ''}. {self
              ? (touched ? 'Sending this replaces that request.' : 'Send without changing anything to take that request back.')
              : 'Saving here settles that request.'}
          </p>
        )}
        {told.length > 0 && (
          <p data-break-strays style={{ fontSize: 13, color: 'var(--muted)', margin: '8px 0 0' }}>
            Left over from an earlier fix and never counted: {told.map((s) => `a break start at ${inputToTyped(toInput(s.at))}`).join(', ')}. {self ? 'Your request takes' : 'Saving takes'} {told.length === 1 ? 'it' : 'them'} off.
          </p>
        )}

        <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: 'var(--muted)', marginTop: 20 }}>
          {self ? 'Reason (your approver reads it)' : `Reason (optional - ${who} sees it)`}
          <textarea className="form-input" rows={3} value={reason} onChange={(e) => { setReason(e.target.value); setErr(''); }}
            placeholder={self ? 'e.g. ended my break on my phone and it did not record' : 'e.g. confirmed with them they were back at 1:00 PM'}
            style={{ width: '100%', fontSize: 14, fontFamily: 'inherit', resize: 'vertical' }} />
        </label>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
          {reasons.map((x) => <button key={x} type="button" aria-pressed={reason === x} style={{ ...CHIP, ...(reason === x ? CHIP_ON : {}) }} onClick={() => { setReason(x); setErr(''); }}>{x}</button>)}
        </div>
        <LongShiftWarning issue={long} manager={!self} onFix={() => setLong(null)}
          onUseSuggestion={(w) => set(w.r.key, { [w.k]: w.suggest })} onConfirm={() => saveNow(true)} />
        {err && <div role="alert" style={{ marginTop: 12, color: 'hsl(var(--color-red))', fontSize: 14, fontWeight: 600 }}>{err}</div>}
      </div>
    </Modal>
  );
}
