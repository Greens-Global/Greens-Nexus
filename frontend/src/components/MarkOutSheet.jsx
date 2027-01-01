// Mark Out (Neil, 12/13/2026: "Can a manager or HR mark someone sick or
// unavailable for a day or a few hours easily if the employee fails to?").
//
// ONE sheet for every place a manager or HR sees a person: My Team on the
// Dashboard, the person's Time tab in People and the Time Off desk. Three
// questions with the likely answer already picked - why (Sick), when (Today),
// how long (All Day, or a few hours) - and one button. ONE call,
// POST /timeclock/timeoff/on-behalf with mark_out: the time off is filed in
// the person's name and is FINAL - approved at once, never sent on to HR's
// second approval (HR gets a copy), only by a manager or HR, never yourself.
// It never pays (Neil, 12/13/2026: "Time off should never pay itself out
// without manually putting it in") - the sheet says so.
//
// Did Not Show (Neil, 12/31/2026): they never came and nobody knows why. It is
// on their Time Sheet like any Mark Out, but attendance still counts a no-show;
// today or a day that has passed, always the whole day.
//
// The schedule, My Team's On Leave, the no-show scan and the Daily Briefing
// already read approved time off, so a person marked out stops reading as
// Late or as a no-show.
import { useEffect, useMemo, useState } from 'react';
import { Lock } from 'lucide-react';

import { api } from '../api';
import { Modal, DateField, TimeField } from '../tasks/components';
import LoadingButton from '../ui/LoadingButton';
import { formatDate, formatTime } from '../lib/datetime';
import { timeOffLabel } from './shiftScheduleLib';

export const DID_NOT_SHOW = 'Did Not Show';
const pad = (n) => String(n).padStart(2, '0');
export const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return isoDay(new Date(y, m - 1, d + n)); };
// The next half hour from now, as HH:MM - where "the rest of today" starts.
export function nextHalfHour(now = new Date()) {
  const m = now.getHours() * 60 + now.getMinutes();
  const t = Math.min(23 * 60 + 30, Math.ceil(m / 30) * 30);
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
}
const firstName = (name, email) => (name || email || 'them').split(/[\s@]/)[0];
const hhmmToIso = (day, hhmm) => `${day}T${hhmm}:00`;

// The sentence under the form - what pressing Mark Out does, in words.
export function markOutSentence({ name, type, start, end, partial, from, to }) {
  const who = firstName(name);
  if (type === DID_NOT_SHOW) {
    const day = start === end ? formatDate(start) : `${formatDate(start)} through ${formatDate(end)}`;
    return `${who} is marked Did Not Show ${day}. It shows on ${who}'s Time Sheet, ${who} gets a notification, and attendance counts a no-show. Nothing is paid.`;
  }
  const why = String(timeOffLabel(type) || 'time off').toLowerCase();
  const when = start === end
    ? (partial ? `${formatDate(start)} from ${formatTime(hhmmToIso(start, from))} to ${formatTime(hhmmToIso(start, to))}` : formatDate(start))
    : `${formatDate(start)} through ${formatDate(end)}`;
  return `${who} is marked out ${why === 'sick' ? 'sick' : `for ${why}`} ${when}. ${who} gets a notification, and the schedule stops counting ${who} as late or a no-show. Nothing is paid - put the hours on ${who}'s Time Sheet if they should be paid.`;
}

const LBL = { fontSize: 12, fontWeight: 600, color: 'var(--muted)', marginBottom: 6 };
const segWrap = { display: 'flex', flexWrap: 'wrap', gap: 6 };

function Choice({ options, value, onChange, label }) {
  return (
    <div role="radiogroup" aria-label={label} style={segWrap}>
      {options.map(([k, text]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k}
          className={value === k ? 'primary-btn' : 'secondary-btn'}
          onClick={() => onChange(k)} style={{ fontSize: 13, padding: '7px 14px' }}>{text}</button>
      ))}
    </div>
  );
}

/**
 * person:  { email, name } - who is out; null shows a person picker over `people`.
 * people:  [{ email, name }] for the picker (the Time Off desk).
 * initial: { type, partial, from, to } - e.g. someone in My Team's In list who
 *          went home: part of today from the next half hour.
 */
export default function MarkOutSheet({ person, people = [], initial = {}, onClose, onDone }) {
  const today = useMemo(() => isoDay(new Date()), []);
  const [types, setTypes] = useState(null);
  useEffect(() => {
    let live = true;
    api.timeOffTypes().then((r) => { if (live) setTypes(r); })
      .catch(() => { if (live) setTypes({ builtIn: ['sick', 'vacation', 'personal', 'other'], custom: [] }); });
    return () => { live = false; };
  }, []);
  const [email, setEmail] = useState(person?.email || '');
  const [f, setF] = useState(() => ({
    type: initial.type || 'sick',
    when: 'today', start: today, end: today,
    partial: !!initial.partial, from: initial.from || nextHalfHour(), to: initial.to || '17:00',
    note: '', confidential: true,
  }));
  const set = (patch) => setF((p) => ({ ...p, ...patch }));
  const name = person?.name || people.find((p) => p.email === email)?.name || email;

  const pickWhen = (when) => {
    if (when === 'today') set({ when, start: today, end: today });
    else if (when === 'tomorrow') set({ when, start: addDays(today, 1), end: addDays(today, 1) });
    else set({ when, partial: false });
  };
  // Some hours are on one day only.
  const oneDay = f.start === f.end;
  const noShow = f.type === DID_NOT_SHOW;
  const problem = !email ? 'Pick who is out.'
    : !f.start || !f.end ? 'Pick the days.'
      : f.end < f.start ? 'The last day is before the first.'
        : f.partial && !oneDay ? 'Some hours have to be on one day.'
          : noShow && f.end > today ? 'Did Not Show is for today or a day that has passed.'
          : f.partial && f.to <= f.from ? 'The end time has to be after the start time.' : '';

  const builtIn = (types?.builtIn || ['sick', 'vacation', 'personal', 'other']).filter((t) => t !== 'unpaid');
  const typeOpts = [...builtIn.map((t) => [t, timeOffLabel(t)]), ...(types?.custom || []).map((t) => [t, t])];
  const main = [...typeOpts.slice(0, 4), [DID_NOT_SHOW, DID_NOT_SHOW]];
  const more = typeOpts.slice(4);

  async function save() {
    if (problem) return false;
    const r = await api.timeOffOnBehalf({
      employee_email: email, type: f.type, start_date: f.start, end_date: f.end,
      start_time: f.partial ? f.from : '', end_time: f.partial ? f.to : '',
      note: f.note.trim(), confidential: f.confidential, mark_out: true,
    });
    return () => onDone?.({ ...r, name });
  }

  const footer = (
    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <LoadingButton onClick={save} disabled={!!problem || !types} busyLabel="Marking…" doneLabel="Marked Out">Mark Out</LoadingButton>
    </div>
  );

  return (
    <Modal title={person ? `Mark ${firstName(person.name, person.email)} Out` : 'Mark Someone Out'} onClose={onClose} footer={footer} minHeight="0">
      <div data-testid="mark-out" style={{ display: 'grid', gap: 18, alignContent: 'start', padding: '4px 2px' }}>
        {!person && (
          <label><div style={LBL}>Who</div>
            <select className="form-input" aria-label="Who is out" value={email} onChange={(e) => setEmail(e.target.value)} style={{ width: '100%' }}>
              <option value="">Choose a person…</option>
              {people.map((p) => <option key={p.email} value={p.email}>{p.name || p.email}</option>)}
            </select>
          </label>
        )}
        <div><div style={LBL}>Why</div>
          <Choice label="Why" options={main} value={main.some(([k]) => k === f.type) ? f.type : ''} onChange={(type) => set({ type, ...(type === DID_NOT_SHOW ? { partial: false } : {}) })} />
          {more.length > 0 && (
            <select className="form-input" aria-label="Another reason" value={more.some(([k]) => k === f.type) ? f.type : ''}
              onChange={(e) => e.target.value && set({ type: e.target.value })} style={{ marginTop: 8, maxWidth: 260 }}>
              <option value="">Another reason…</option>
              {more.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          )}
        </div>
        <div><div style={LBL}>When</div>
          <Choice label="When" value={f.when} onChange={pickWhen}
            options={[['today', `Today, ${formatDate(today)}`], ['tomorrow', 'Tomorrow'], ['days', 'Pick Days']]} />
          {f.when === 'days' && (
            <div style={{ display: 'flex', gap: 10, marginTop: 10, maxWidth: 420 }}>
              <label style={{ flex: 1 }}><div style={LBL}>First Day</div>
                <DateField value={f.start} title="First day" onChange={(v) => set({ start: v || '', end: f.end && v && f.end < v ? v : f.end })} /></label>
              <label style={{ flex: 1 }}><div style={LBL}>Last Day</div>
                <DateField value={f.end} title="Last day" onChange={(v) => set({ end: v || '' })} /></label>
            </div>
          )}
        </div>
        {oneDay && !noShow && (
          <div><div style={LBL}>How Long</div>
            <Choice label="How long" value={f.partial ? 'hours' : 'day'} onChange={(k) => set({ partial: k === 'hours' })}
              options={[['day', 'All Day'], ['hours', 'Some Hours']]} />
            {f.partial && (
              <div style={{ display: 'flex', gap: 10, marginTop: 10, maxWidth: 420 }}>
                <label style={{ flex: 1 }}><div style={LBL}>From</div>
                  <TimeField ariaLabel="From" value={f.from} onChange={(v) => set({ from: v })} style={{ width: '100%' }} /></label>
                <label style={{ flex: 1 }}><div style={LBL}>To</div>
                  <TimeField ariaLabel="To" value={f.to} onChange={(v) => set({ to: v })} style={{ width: '100%' }} /></label>
              </div>
            )}
          </div>
        )}
        <label><div style={LBL}>Note (optional)</div>
          <input className="form-input" aria-label="Note" placeholder="e.g. called in sick at 7:40 AM" value={f.note} maxLength={400}
            onChange={(e) => set({ note: e.target.value })} style={{ width: '100%' }} /></label>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={f.confidential} onChange={(e) => set({ confidential: e.target.checked })} style={{ marginTop: 2 }} />
          <span><span style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Lock size={12} /> Keep the note private</span>
            <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>Others see {timeOffLabel(f.type) || 'the type'} and the dates; only {firstName(name)}, their manager and you read the note.</span></span>
        </label>
        <div style={{ fontSize: 13, color: problem ? 'hsl(var(--color-red))' : 'var(--muted)', lineHeight: 1.5 }}>
          {problem || markOutSentence({ name, type: f.type, start: f.start, end: f.end, partial: f.partial && oneDay, from: f.from, to: f.to })}
        </div>
      </div>
    </Modal>
  );
}
