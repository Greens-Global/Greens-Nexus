// 1:1s (Neil, Oct 27 2026): a manager and a direct report, one-off or
// recurring, with a Teams meeting, a shared agenda either side adds to,
// shared notes, the manager's private notes (the server never sends them to
// the report) and action items that become Tasks.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Video, Plus, Check, CalendarClock, Lock, AlertTriangle } from 'lucide-react';
import { api } from '../api';
import { Modal, DateField, TimeField, PersonSelect } from '../tasks/components';
import { StatusLabel } from '../components/StatusLabel';
import { LoadingState, ErrorBanner } from '../components/AsyncState';
import { formatDate, formatDateTime } from '../lib/datetime';
import { NX } from '../tasks/theme';
import { CADENCES, localTimeZone, LBL, muted } from './lib';
import DictateButton from '../components/DictateButton';
import { confirmDiscard, dropWork, hasDirtyDialog } from '../lib/dialogGuard';
import LoadingButton from '../ui/LoadingButton';
import { EditLine, RowButtons } from './EditLine';

const MEETING_STATUS = {
  scheduled: { label: 'Scheduled', color: NX.blue },
  done: { label: 'Done', color: NX.green },
  canceled: { label: 'Canceled', color: '#64748b' },
};

export function OneOnOneList({ items, onOpen, empty = 'No 1:1s yet.' }) {
  if (!items?.length) return <div style={{ ...muted, padding: '6px 2px' }}>{empty}</div>;
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {items.map(s => (
        <button key={s.id} type="button" onClick={() => onOpen?.(s)}
          style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', textAlign: 'left', padding: '11px 12px',
            border: '1px solid var(--line)', borderRadius: 12, background: 'var(--card)', cursor: 'pointer', fontFamily: 'inherit', color: 'var(--ink)' }}>
          <span className="wkc-chip"><CalendarClock size={14} /></span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: 'block', fontSize: 13, fontWeight: 600 }}>With {s.withName}</span>
            <span style={{ display: 'block', ...muted, fontSize: 12, marginTop: 2 }}>
              {s.status === 'ended' ? 'Ended' : s.next ? `Next ${formatDateTime(s.next.at)}` : 'Nothing scheduled'} · {s.cadenceLabel}
            </span>
          </span>
          {s.status === 'active' && !s.teamsMeeting && (
            <span title={s.graphError || 'No Teams meeting'} style={{ color: NX.amber, display: 'inline-flex' }}><AlertTriangle size={15} /></span>
          )}
        </button>
      ))}
    </div>
  );
}

const field = { display: 'grid', gap: 5, minWidth: 0 };

// `people`: everyone the viewer leads (My Team), when that is more than who reports straight to them.
export function NewOneOnOneModal({ ctx, people = null, reportEmail = '', onClose, onCreated, toastOk, toastErr }) {
  const reports = useMemo(() => ((people?.length ? people : ctx?.reports) || []).map(r => ({ email: r.email, name: r.name })), [ctx, people]);
  const [who, setWho] = useState(reportEmail || (ctx?.reports || [])[0]?.email || '');
  const [day, setDay] = useState('');
  const [time, setTime] = useState('10:00');
  const [length, setLength] = useState(30);
  const [cadence, setCadence] = useState('weekly');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  async function save() {
    if (!who) { setErr('Pick who the 1:1 is with.'); return; }
    if (!day || !time) { setErr('Pick the day and time of the first one.'); return; }
    setBusy(true); setErr('');
    try {
      const out = await api.perfOneOnOneCreate({ report_email: who, start_local: `${day}T${time}`, time_zone: localTimeZone(),
        cadence, duration_min: Number(length), title });
      if (out.teamsMeeting) toastOk?.('1:1 set up - the Teams invite is on both calendars.');
      else toastErr?.(`1:1 set up in Nexus, but no Teams meeting was made: ${out.graphError || 'Microsoft did not answer.'}`);
      onCreated?.(out);
    } catch (e) { setErr(e?.message || 'Could not set up the 1:1.'); }
    finally { setBusy(false); }
  }
  return (
    <Modal title="Set Up a 1:1" onClose={onClose}
      footer={<>
        <button type="button" className="secondary-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="primary-btn" onClick={save} disabled={busy}>{busy ? 'Setting Up…' : 'Set Up 1:1'}</button>
      </>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: 1 }}>
        {err && <ErrorBanner message={err} />}
        {!reports.length ? <div style={muted}>1:1s are set up with the people who report to you - nobody reports to you in Nexus People yet.</div> : (<>
          <div style={field}>
            <span style={LBL}>With</span>
            <PersonSelect value={who} onChange={setWho} people={reports} allowNone={false} ariaLabel="With" />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12 }}>
            <div style={field}>
              <span style={LBL}>First One On</span>
              <span className="form-input" style={{ display: 'flex', alignItems: 'center' }}>
                <DateField value={day} onChange={setDay} noPast placeholder="Pick a day" style={{ width: '100%' }} />
              </span>
            </div>
            <label style={field}>
              <span style={LBL}>Time</span>
              <TimeField value={time} onChange={setTime} ariaLabel="Time" />
            </label>
            <label style={field}>
              <span style={LBL}>Length</span>
              <select className="form-input" value={length} onChange={e => setLength(e.target.value)}>
                {[15, 30, 45, 60].map(m => <option key={m} value={m}>{m} Minutes</option>)}
              </select>
            </label>
            <label style={field}>
              <span style={LBL}>Repeats</span>
              <select className="form-input" value={cadence} onChange={e => setCadence(e.target.value)}>
                {CADENCES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </label>
          </div>
          <label style={field}>
            <span style={LBL}>Title</span>
            <input className="form-input" value={title} onChange={e => setTitle(e.target.value)} placeholder="1:1 - you and them" />
          </label>
          <div style={{ ...muted, lineHeight: 1.5 }}>
            A Teams meeting goes on your calendar and theirs. Either of you can add to the agenda before each meeting; your private notes are only ever shown to you.
          </div>
        </>)}
      </div>
    </Modal>
  );
}

// A talking point reworded where it stands - by whoever added it.
function PointEdit({ item, onSave, onClose }) {
  const [text, setText] = useState(item.text);
  return (
    <EditLine label={`Edit ${item.text}`} disabled={!text.trim()} onClose={onClose} onSave={() => onSave(text.trim())}>
      <input className="form-input" autoFocus value={text} onChange={e => setText(e.target.value)} aria-label="Talking Point" />
    </EditLine>
  );
}

function Agenda({ meeting, series, onChange, toastOk, toastErr }) {
  const [text, setText] = useState('');
  const [edit, setEdit] = useState('');
  const pointRef = useRef(null);
  const open = meeting.status !== 'canceled';
  const run = (p) => p.then(onChange).catch(e => toastErr?.(e?.message || 'Could not save that.'));
  return (
    <section>
      <div style={{ ...LBL, marginBottom: 6 }}>Agenda</div>
      {!meeting.agenda.length && <div style={{ ...muted, marginBottom: 6 }}>Nothing on the agenda yet - add what you want to talk about.</div>}
      <div style={{ display: 'grid', gap: 4 }}>
        {meeting.agenda.map(a => a.id === edit ? (
          <PointEdit key={a.id} item={a} onClose={() => setEdit('')} onSave={async (t) => {
            try { onChange(await api.perfAgendaUpdate(a.id, { text: t })); toastOk?.('Talking point changed.'); }
            catch (e) { toastErr?.(e?.message || 'Could not save that.'); throw e; }
          }} />
        ) : (
          <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input type="checkbox" checked={a.done} aria-label={`Talked about: ${a.text}`}
              onChange={e => run(api.perfAgendaUpdate(a.id, { done: e.target.checked }))} />
            <span style={{ flex: 1, textDecoration: a.done ? 'line-through' : 'none', color: a.done ? 'var(--muted)' : 'var(--ink)' }}>{a.text}</span>
            <span style={{ ...muted, fontSize: 12 }}>{a.byName}</span>
            {a.mine && series.current && meeting.status !== 'canceled' && (
              <RowButtons what={a.text} onEdit={() => setEdit(a.id)} onRemove={meeting.status === 'scheduled' ? () => run(api.perfAgendaRemove(a.id)) : null} />
            )}
          </div>
        ))}
      </div>
      {open && series.current && (
        <form onSubmit={e => { e.preventDefault(); if (!text.trim()) return; run(api.perfAgendaAdd(meeting.id, text.trim())); setText(''); }}
          style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <input ref={pointRef} className="form-input" value={text} onChange={e => setText(e.target.value)} placeholder="Add a talking point" aria-label="Add a talking point" style={{ flex: 1 }} />
          <DictateButton target={pointRef} title="Say the Talking Point" />
          <button type="submit" className="secondary-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={14} /> Add</button>
        </form>
      )}
    </section>
  );
}

// The day and time boxes read the meeting on this device's clock, as the 1:1 shows it.
const two = (n) => String(n).padStart(2, '0');
function dayAndTime(iso) {
  const d = new Date(iso);
  return { day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, time: `${two(d.getHours())}:${two(d.getMinutes())}` };
}

// Change the day or time (Neil, 12/22/2026): this one meeting, or it and every
// one after. The agenda, notes and action items stay with the meeting, and the
// Teams invite moves with it - or nothing moves at all.
export function MoveOneOnOneModal({ series, meeting, onClose, onMoved, toastOk }) {
  const was = useMemo(() => dayAndTime(meeting.at), [meeting.at]);
  const repeats = series.cadence !== 'once';
  const [scope, setScope] = useState('one');
  const [day, setDay] = useState(was.day);
  const [time, setTime] = useState(was.time);
  const [length, setLength] = useState(series.durationMin || 30);
  const [cadence, setCadence] = useState(series.cadence);
  const [title, setTitle] = useState(series.title || '');
  const [err, setErr] = useState('');
  const whole = !repeats || scope === 'all';
  const changed = day !== was.day || time !== was.time
    || (whole && (Number(length) !== (series.durationMin || 30) || cadence !== series.cadence || title.trim() !== (series.title || '')));
  async function send() {
    if (!day || !time) { setErr('Pick the day and time.'); return null; }
    setErr('');
    try {
      const out = await api.perfOneOnOneMove(series.id, { meeting_id: meeting.id, start_local: `${day}T${time}`, time_zone: localTimeZone(), scope: whole ? 'all' : 'one',
        ...(whole ? { cadence, duration_min: Number(length), title: title.trim() } : {}) });
      toastOk?.(out.teamsMeeting && !out.graphError ? '1:1 changed - the Teams invite moved with it.' : '1:1 changed in Nexus.');
      return out;
    } catch (e) { setErr(e?.message || 'Could not change the 1:1.'); throw e; }
  }
  const save = async () => { const out = await send(); return out ? () => onMoved(out) : false; };
  const lengths = [...new Set([15, 30, 45, 60, series.durationMin || 30])].sort((a, b) => a - b);
  return (
    <Modal title="Change Day or Time" onClose={onClose} zIndex={4100} isDirty={changed} onSave={() => save().then((f) => typeof f === 'function' && f()).catch(() => {})}
      footer={<>
        <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
        <LoadingButton onClick={save} disabled={!changed} busyLabel="Changing…" doneLabel="Changed">Change 1:1</LoadingButton>
      </>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18, flex: 1 }}>
        {err && <ErrorBanner message={err} />}
        <div style={{ fontSize: 14 }}>With {series.withName}, now on {formatDateTime(meeting.at)}.</div>
        {repeats && (
          <div role="radiogroup" aria-label="What to Change" style={{ display: 'grid', gap: 10 }}>
            {[['one', 'Just This One', 'The ones after it stay as they are.'],
              ['all', 'This One and Every One After', 'The day, time, length and how often, from here on. Past ones stay as they were.']].map(([key, label, hint]) => (
                <label key={key} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
                  <input type="radio" name="move-scope" data-nx-noguard="" checked={scope === key} onChange={() => setScope(key)} style={{ marginTop: 3 }} />
                  <span><span style={{ display: 'block', fontSize: 14, fontWeight: 600 }}>{label}</span><span style={muted}>{hint}</span></span>
                </label>
              ))}
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12 }}>
          <div style={field}>
            <span style={LBL}>Day</span>
            <span className="form-input" style={{ display: 'flex', alignItems: 'center' }}>
              <DateField value={day} onChange={(v) => setDay(v || '')} noPast placeholder="Pick a day" title="Day" style={{ width: '100%' }} />
            </span>
          </div>
          <label style={field}><span style={LBL}>Time</span><TimeField value={time} onChange={setTime} ariaLabel="Time" /></label>
          {whole && <>
            <label style={field}>
              <span style={LBL}>Length</span>
              <select className="form-input" value={length} onChange={e => setLength(e.target.value)}>{lengths.map(m => <option key={m} value={m}>{m} Minutes</option>)}</select>
            </label>
            <label style={field}>
              <span style={LBL}>Repeats</span>
              <select className="form-input" value={cadence} onChange={e => setCadence(e.target.value)}>{CADENCES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}</select>
            </label>
          </>}
        </div>
        {whole && <label style={field}><span style={LBL}>Title</span><input className="form-input" value={title} onChange={e => setTitle(e.target.value)} /></label>}
        <div style={{ ...muted, lineHeight: 1.5 }}>The agenda, notes and action items stay with the meeting. {series.withName.split(' ')[0]} gets a notice in Nexus{series.teamsMeeting ? ' and the changed invite from Outlook' : ''}.</div>
      </div>
    </Modal>
  );
}

// An action item changed where it stands (Neil, 12/22/2026): the words, whose
// it is, the due date. One that is a Task changes there too.
function ActionEdit({ item, pair, onSave, onClose }) {
  const [text, setText] = useState(item.text);
  const [owner, setOwner] = useState(item.owner);
  const [due, setDue] = useState(item.dueOn || '');
  return (
    <EditLine label={`Edit ${item.text}`} disabled={!text.trim()} onClose={onClose}
      onSave={() => onSave({ text: text.trim(), owner_email: owner, due_on: due || '' })}>
      <input className="form-input" autoFocus value={text} onChange={e => setText(e.target.value)} aria-label="Action Item" />
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ minWidth: 170 }}><PersonSelect value={owner} onChange={setOwner} people={pair} allowNone={false} ariaLabel="Owner" /></span>
        <span className="form-input" style={{ display: 'inline-flex', alignItems: 'center', width: 160 }}>
          <DateField value={due} onChange={setDue} placeholder="No due date" style={{ width: '100%' }} />
        </span>
        {item.taskCode && <span style={{ ...muted, fontSize: 12 }}>Task {item.taskCode} changes with it.</span>}
      </div>
    </EditLine>
  );
}

function Actions({ meeting, series, onChange, toastOk, toastErr }) {
  const me = series.side === 'manager' ? series.managerEmail : series.reportEmail;
  const pair = [{ email: series.managerEmail, name: series.managerName }, { email: series.reportEmail, name: series.reportName }];
  const [text, setText] = useState('');
  const [edit, setEdit] = useState('');
  const itemRef = useRef(null);
  async function change(a, data) {
    try { onChange(await api.perfActionUpdate(a.id, data)); toastOk?.('Action item changed.'); }
    catch (err) { toastErr?.(err?.message || 'Could not change the action item.'); throw err; }
  }
  function remove(a) {
    api.perfActionRemove(a.id).then((out) => { onChange(out); toastOk?.(a.taskCode ? `Taken off this 1:1. Task ${a.taskCode} is still in Tasks.` : 'Action item removed.'); })
      .catch(err => toastErr?.(err?.message || 'Could not remove the action item.'));
  }
  const [owner, setOwner] = useState(series.reportEmail);
  const [due, setDue] = useState('');
  const [makeTask, setMakeTask] = useState(true);
  const [busy, setBusy] = useState(false);
  async function add(e) {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      onChange(await api.perfActionAdd(meeting.id, { text: text.trim(), owner_email: owner, due_on: due, make_task: makeTask }));
      setText(''); setDue('');
    } catch (err) { toastErr?.(err?.message || 'Could not add the action item.'); }
    finally { setBusy(false); }
  }
  return (
    <section>
      <div style={{ ...LBL, marginBottom: 6 }}>Action Items</div>
      {!meeting.actions.length && <div style={{ ...muted, marginBottom: 6 }}>No action items.</div>}
      <div style={{ display: 'grid', gap: 4 }}>
        {meeting.actions.map(a => a.id === edit ? (
          <ActionEdit key={a.id} item={a} pair={pair} onClose={() => setEdit('')} onSave={(data) => change(a, data)} />
        ) : (
          <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, flexWrap: 'wrap' }}>
            <input type="checkbox" checked={a.done} aria-label={`Done: ${a.text}`}
              onChange={e => api.perfActionUpdate(a.id, { done: e.target.checked }).then(onChange).catch(err => toastErr?.(err?.message || 'Could not update it.'))} />
            <span style={{ flex: 1, minWidth: 140, textDecoration: a.done ? 'line-through' : 'none' }}>{a.text}</span>
            <span style={{ ...muted, fontSize: 12 }}>{[a.owner === me ? 'You' : a.ownerName, a.dueOn ? `Due ${formatDate(a.dueOn)}` : '', a.taskCode ? `Task ${a.taskCode}` : ''].filter(Boolean).join(' · ')}</span>
            {a.canEdit && series.current && meeting.status !== 'canceled' && <RowButtons what={a.text} onEdit={() => setEdit(a.id)} onRemove={() => remove(a)} />}
          </div>
        ))}
      </div>
      {series.current && meeting.status !== 'canceled' && (
        <form onSubmit={add} style={{ display: 'grid', gap: 8, marginTop: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <input ref={itemRef} className="form-input" value={text} onChange={e => setText(e.target.value)} placeholder="Add an action item" aria-label="Add an action item" style={{ flex: 1, minWidth: 0 }} />
            <DictateButton target={itemRef} title="Say the Action Item" />
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ minWidth: 170 }}><PersonSelect value={owner} onChange={setOwner} people={pair} allowNone={false} ariaLabel="Owner" /></span>
            <span className="form-input" style={{ display: 'inline-flex', alignItems: 'center', width: 160 }}>
              <DateField value={due} onChange={setDue} noPast placeholder="No due date" style={{ width: '100%' }} />
            </span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={makeTask} onChange={e => setMakeTask(e.target.checked)} /> Make It a Task
            </label>
            <button type="submit" className="secondary-btn" disabled={busy} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={14} /> Add</button>
          </div>
        </form>
      )}
    </section>
  );
}

function MeetingPane({ meeting, series, onChange, toastOk, toastErr }) {
  const [shared, setShared] = useState(meeting.sharedNotes);
  // The saved notes the box started from. When the other person's save comes
  // in, it goes in the box unless something was typed here - and then the save
  // still carries the older stamp, so the server refuses it instead of
  // replacing theirs.
  const [base, setBase] = useState({ text: meeting.sharedNotes, at: meeting.notesAt || '' });
  if ((meeting.sharedNotes !== base.text || (meeting.notesAt || '') !== base.at) && (shared === base.text || shared === meeting.sharedNotes)) {
    setBase({ text: meeting.sharedNotes, at: meeting.notesAt || '' });
    setShared(meeting.sharedNotes);
  }
  const sharedRef = useRef(null);
  const privRef = useRef(null);
  const [priv, setPriv] = useState(meeting.privateNotes || '');
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const isManager = series.side === 'manager';
  // Left out while someone is acting as the manager (Act As).
  const hasPrivate = isManager && 'privateNotes' in meeting;
  const live = !!series.current;
  const sharedDirty = shared !== base.text;
  const dirty = sharedDirty || (hasPrivate && priv !== (meeting.privateNotes || ''));
  const notes = () => ({ ...(sharedDirty ? { shared_notes: shared } : {}), ...(hasPrivate ? { private_notes: priv } : {}) });
  async function patch(data, ok) {
    setBusy(true);
    try { onChange(await api.perfMeetingUpdate(meeting.id, { ...data, ...('shared_notes' in data ? { notes_at: base.at } : {}) })); if (ok) toastOk?.(ok); }
    catch (e) { toastErr?.(e?.message || 'Could not save.'); }
    finally { setBusy(false); }
  }
  const st = MEETING_STATUS[meeting.status] || MEETING_STATUS.scheduled;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, flex: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 15, fontWeight: 700 }}>{formatDateTime(meeting.at)}</span>
        <StatusLabel label={st.label} color={st.color} size="sm" />
        {series.joinUrl && meeting.status === 'scheduled' && (
          <a href={series.joinUrl} target="_blank" rel="noopener noreferrer" className="secondary-btn"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto', textDecoration: 'none' }}><Video size={14} /> Join Teams Meeting</a>
        )}
      </div>
      <Agenda meeting={meeting} series={series} onChange={onChange} toastOk={toastOk} toastErr={toastErr} />
      {/* A mic on each (Oct 30 2026): say the notes during or right after the 1:1. */}
      <div className="nx-fill" style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: 1 }}>
        <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={LBL}>Shared Notes</span>
          {live && <DictateButton target={sharedRef} title="Say the Shared Notes" />}
        </span>
        <textarea ref={sharedRef} aria-label="Shared Notes" className="form-input" value={shared} readOnly={!live} onChange={e => setShared(e.target.value)} placeholder="Notes you both see" style={{ fontFamily: 'inherit' }} />
      </div>
      {hasPrivate && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ ...LBL, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Lock size={12} /> Private Notes - Only You See These</span>
            {live && <DictateButton target={privRef} title="Say the Private Notes" />}
          </span>
          <textarea ref={privRef} aria-label="Private Notes" className="form-input" rows={4} value={priv} readOnly={!live} onChange={e => setPriv(e.target.value)} placeholder="Never shown to them" style={{ fontFamily: 'inherit', resize: 'vertical' }} />
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {live && dirty && <button type="button" className="primary-btn" disabled={busy}
          onClick={() => patch(notes(), 'Notes saved.')}>Save Notes</button>}
        {live && meeting.status === 'scheduled' && (
          <button type="button" className="secondary-btn" disabled={busy} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            onClick={() => patch({ status: 'done', ...(dirty ? notes() : {}) }, 'Marked as done.')}>
            <Check size={14} /> Mark as Done
          </button>
        )}
        {live && meeting.status === 'scheduled' && isManager && new Date(meeting.at) > new Date() && (
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => setMoving(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <CalendarClock size={14} /> Change Day or Time
          </button>
        )}
        {live && meeting.status === 'scheduled' && isManager && (
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => patch({ status: 'canceled' }, 'Meeting canceled in Nexus.')}>Cancel This One</button>
        )}
      </div>
      <Actions meeting={meeting} series={series} onChange={onChange} toastOk={toastOk} toastErr={toastErr} />
      {moving && <MoveOneOnOneModal series={series} meeting={meeting} toastOk={toastOk} onClose={() => setMoving(false)} onMoved={(out) => { setMoving(false); onChange(out); }} />}
    </div>
  );
}

export function OneOnOneModal({ seriesId, onClose, onChanged, toastOk, toastErr }) {
  const [s, setS] = useState(null);
  const [err, setErr] = useState('');
  const [pick, setPick] = useState('');
  useEffect(() => {
    let live = true;
    api.perfOneOnOne(seriesId).then(r => { if (live) { setS(r); setPick(r.next?.id || r.meetings?.[0]?.id || ''); } })
      .catch(e => { if (live) setErr(e?.message || 'Could not load the 1:1.'); });
    return () => { live = false; };
  }, [seriesId]);
  const update = useCallback((out) => { setS(out); onChanged?.(out); }, [onChanged]);
  async function end() {
    try { update(await api.perfOneOnOneEnd(s.id)); toastOk?.('1:1 ended - its notes stay here.'); }
    catch (e) { toastErr?.(e?.message || 'Could not end the 1:1.'); }
  }
  // Another meeting replaces what is on screen, typed notes included: ask first.
  const goTo = (id) => {
    if (id === pick) return;
    if (!hasDirtyDialog()) { setPick(id); return; }
    confirmDiscard().then((ok) => { if (ok) { dropWork(); setPick(id); } });
  };
  const meeting = s?.meetings?.find(m => m.id === pick) || null;
  const nowUtc = new Date().toISOString().slice(0, 19);
  const upcoming = (s?.meetings || []).filter(m => m.status === 'scheduled' && m.at >= nowUtc).reverse();
  const past = (s?.meetings || []).filter(m => !upcoming.includes(m));
  return (
    <Modal title={s ? `1:1 With ${s.withName}` : '1:1'} onClose={onClose} width="72vw"
      footer={<>
        {s?.side === 'manager' && s.status === 'active' && <button type="button" className="secondary-btn" onClick={end}>End This 1:1</button>}
        <button type="button" className="primary-btn" onClick={onClose}>Done</button>
      </>}>
      {err ? <ErrorBanner message={err} /> : !s ? <LoadingState size="section" label="Loading the 1:1" /> : (
        <div style={{ display: 'flex', gap: 18, flex: 1, minHeight: 0, flexWrap: 'wrap' }}>
          <nav aria-label="Meetings" style={{ flex: '0 0 210px', minWidth: 180, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ ...muted, fontSize: 12, marginBottom: 4 }}>{s.cadenceLabel}{s.status === 'ended' ? ' · Ended' : ''}</div>
            {s.status === 'active' && !s.current && (
              <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6, lineHeight: 1.4 }}>{s.reportName} no longer reports to {s.managerName} - this 1:1 is kept as history.</div>
            )}
            {!s.teamsMeeting && s.current && (
              <div style={{ fontSize: 12, color: NX.amber, marginBottom: 6, lineHeight: 1.4 }}>No Teams meeting: {s.graphError || 'Microsoft did not answer.'}</div>
            )}
            {s.teamsMeeting && s.graphError && s.current && (
              <div style={{ fontSize: 12, color: NX.amber, marginBottom: 6, lineHeight: 1.4 }}>{s.graphError}</div>
            )}
            {[['Upcoming', upcoming], ['Past', past]].map(([label, list]) => list.length > 0 && (
              <div key={label} style={{ display: 'grid', gap: 3, marginBottom: 8 }}>
                <div style={LBL}>{label}</div>
                {list.map(m => (
                  <button key={m.id} type="button" onClick={() => goTo(m.id)} aria-current={m.id === pick ? 'true' : undefined}
                    style={{ textAlign: 'left', padding: '7px 9px', borderRadius: 8, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
                      background: m.id === pick ? 'var(--wk-brand-tint)' : 'transparent', color: m.id === pick ? 'var(--wk-brand-ink)' : 'var(--ink)', fontWeight: m.id === pick ? 700 : 500 }}>
                    {formatDateTime(m.at)}{m.status !== 'scheduled' ? ` · ${MEETING_STATUS[m.status]?.label || m.status}` : ''}
                  </button>
                ))}
              </div>
            ))}
          </nav>
          <div style={{ flex: '1 1 380px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            {meeting ? <MeetingPane key={meeting.id} meeting={meeting} series={s} onChange={update} toastOk={toastOk} toastErr={toastErr} />
              : <div style={muted}>Pick a meeting.</div>}
          </div>
        </div>
      )}
    </Modal>
  );
}
