// The schedule's editor (Oct 2026): one editor for a person's shift, an open
// shift and time off, with a Shift | Time Off switch at the top. Save with
// Ctrl+Enter.
// 12/29/2026: it is the app's sheet from the right (PlannerSheet) - it was a
// hand-built 460px panel with its own slide and its own dimming. What people
// came to do comes first: on an open shift, Assign To A Person; otherwise the
// times, with the keyboard already in the start time. The sheet's width holds
// two columns - the shift on the left, its activities and history on the
// right - and folds to one where there is no room.
// How it closes (12/29/2026, the integration pass): Save, Delete, Assign,
// Move To Open Shifts and Copy are instant changes - the grid shows them the
// moment they are made (Neil, 11/04/2026) - so the editor leaves at once,
// sliding out, and the change is seen where it stood; the toast and the Undo
// bar are the answer, and a refusal opens the editor again with what was
// typed. Discard Changes and Add Time Off wait for the server: their button
// carries its own answer (the Roll) and the sheet leaves once the check has
// been seen. The planner's handlers never close the editor themselves.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Plus, Trash2, Copy, CalendarRange, RotateCcw, AlertTriangle, Lock, Check, MapPin } from 'lucide-react';
import { api } from '../../api';
import { zoneOptionLabel } from '../../lib/worldClockZones';
import { formatDate, formatWeekday, formatHHMM, formatDateTime } from '../../lib/datetime';
import { useIsMobile } from '../../lib/useIsMobile';
import { FS } from '../../lib/typeScale';
import { TIMEOFF_LABELS, timeOffLabel } from '../shiftScheduleLib';
import WorkSiteLinkPanel from '../WorkSiteLinkPanel';
import LoadingButton from '../../ui/LoadingButton';
import { DateField, PersonSelect } from '../../tasks/components';
import { PlannerSheet, useSheetLeave, useRefusal, answeredThen, typeChoiceText, LBL, CHECK, DATE_BOX } from './ScheduleToolbar';
import { SHIFT_COLORS, DEFAULT_SHIFT_COLOR, alpha, durMin, sameTime, fmtHrs, minutesText, shiftTimeText, shiftColorName } from './shiftLib';

const SAME_TIME_MSG = "Start and end can't be the same time.";
const INPUT = { width: '100%', fontSize: FS.body };
const LINK_BTN = { background: 'none', border: 'none', cursor: 'pointer', fontSize: FS.body, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5, padding: 0, fontFamily: 'inherit' };
const HEAD = { fontSize: FS.body, fontWeight: 700, color: 'var(--ink)' };   // a section inside the editor: Activities, History
const HINT = { fontSize: FS.label, color: 'var(--muted)' };
// Two columns where the sheet has the room, one where it has not (a phone).
const COLUMNS = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(380px, 100%), 1fr))', gap: '18px 36px', alignItems: 'start' };
const COLUMN = { display: 'grid', gap: 14, alignContent: 'start', minWidth: 0 };

// The keyboard starts in the form on a computer - in `first` (a selector
// inside the form): the start time, or the person picker of an open shift -
// so Enter, type, Ctrl+Enter needs no mouse. A touch screen waits for a tap:
// the sheet does not open with the keyboard over it. From an effect, after
// the sheet has taken the focus for itself, so it lands here every time.
function useKeysFirst(first) {
  const phone = useIsMobile();
  const coarse = useIsMobile('(pointer: coarse)');
  const root = useRef(null);
  const touch = phone || coarse;
  useEffect(() => { if (!touch) root.current?.querySelector(first)?.focus?.(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  return root;
}
// A save from the keys (Ctrl+Enter): the answer is the toast's, and a sheet
// that closes on its answer closes at once - the check is the button's.
const quiet = (p) => { Promise.resolve(p).then((close) => { if (typeof close === 'function') close(); }, () => {}); };

export default function ShiftPanel({ cell, initialMode = 'shift', presets = [], quickPicks = [], groups = [], people = [], nameOf, teamZone = '', busy = false,
  canTimeOff = true, jobsites = [], onSave, onAssign, onDelete, onDiscard, onCopy, onToOpen, onSaveTimeOff, onClose }) {
  const ex = cell.existing || null;
  const isOpen = !cell.email;
  const [mode, setMode] = useState(initialMode === 'timeoff' && !isOpen ? 'timeoff' : 'shift');
  const who = cell.email ? (nameOf ? nameOf(cell.email) : cell.email) : 'Open Shift';
  const heading = mode === 'timeoff' ? 'Add Time Off' : ex ? (isOpen ? 'Edit Open Shift' : 'Edit Shift') : (isOpen ? 'Add Open Shift' : 'Add Shift');
  // The sheet's foot is ONE row for both forms: each draws its own buttons
  // into these two places (its links on the left, its main button on the
  // right), and Cancel between them leaves the way the X does.
  const [left, setLeft] = useState(null);
  const [right, setRight] = useState(null);
  // What the shift form holds that a save has not taken, and how to save it.
  const [work, setWork] = useState({ dirty: false, save: null });
  // Why the server refused, said in the sheet (the page's toast sits under
  // it): what a refused Save, Delete or Assign came back with (`cell.error`,
  // the editor having been opened again), or a Discard / Add Time Off that
  // did not go through.
  const [error, said, setError] = useRefusal(cell.error || '');
  const pick = (k) => { if (k !== mode) { setWork({ dirty: false, save: null }); setError(''); setMode(k); } };

  return (
    <PlannerSheet label={heading} onClose={onClose} isDirty={work.dirty} onSave={work.save || undefined} saveText="Save" error={error}
      sub={`${formatWeekday(cell.date)}, ${formatDate(cell.date)}${cell.email ? ` · ${who}` : ''}`}
      tabs={cell.email && canTimeOff && !ex ? (
        <div role="tablist" aria-label="What to add" style={{ display: 'inline-flex', marginTop: 10, border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden' }}>
          {[['shift', 'Shift'], ['timeoff', 'Time Off']].map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => pick(k)}
              style={{ border: 'none', padding: '5px 14px', fontSize: FS.body, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit',
                background: mode === k ? 'var(--wk-brand-tint)' : 'transparent', color: mode === k ? 'var(--wk-brand-ink)' : 'var(--muted)' }}>{label}</button>
          ))}
        </div>
      ) : null}
      footer={(exit) => (
        <>
          <span ref={setLeft} style={{ display: 'contents' }} />
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary-btn" onClick={exit}>Cancel</button>
          <span ref={setRight} style={{ display: 'contents' }} />
        </>
      )}>
      {mode === 'timeoff' ? (
        <TimeOffForm email={cell.email} name={who} date={cell.date} busy={busy} onSave={onSaveTimeOff} foot={right} said={said} />
      ) : (
        <ShiftForm cell={cell} ex={ex} isOpen={isOpen} presets={presets} quickPicks={quickPicks} groups={groups} people={people} nameOf={nameOf} teamZone={teamZone} busy={busy}
          jobsites={jobsites} onSave={onSave} onAssign={onAssign} onDelete={onDelete} onDiscard={onDiscard} onCopy={onCopy} onToOpen={onToOpen}
          onTimeOff={cell.email && canTimeOff ? () => pick('timeoff') : undefined} links={left} foot={right} onWork={setWork} said={said} />
      )}
    </PlannerSheet>
  );
}

// Shift type chips: the presets, then Custom.
function TypeChips({ presets, value, onPick, quickPicks = [], pickedQuick = '', onQuick, groups = [] }) {
  const chip = (on, color, label, onClick, key, title) => (
    <button key={key} type="button" aria-pressed={on} onClick={onClick} title={title}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: FS.label, fontWeight: 700, padding: '5px 10px', borderRadius: 8, cursor: 'pointer', fontFamily: 'inherit',
        border: `1.5px solid ${on ? color : 'var(--line)'}`, background: on ? alpha(color, 0.14) : 'var(--card)', color: 'var(--ink)' }}>
      <span style={{ width: 9, height: 9, borderRadius: 3, background: color, flexShrink: 0 }} /> {label}
    </button>
  );
  return (
    <div>
      <div style={LBL}>Shift Type</div>
      <div role="group" aria-label="Shift type" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {/* The hours once (12/29/2026): "Construction Team 8:30 AM - 5:00 PM", never the name's hours and then the hours. */}
        {presets.map((p) => chip(value === p.id, p.color || DEFAULT_SHIFT_COLOR, typeChoiceText(p, groups), () => onPick(p.id), p.id, p.name || p.code || undefined))}
        {quickPicks.map((q) => chip(!value && pickedQuick === q.key, q.color || DEFAULT_SHIFT_COLOR, `${q.label} ${formatHHMM(q.start)} - ${formatHHMM(q.end)}`, () => onQuick(q), `q|${q.key}`))}
        {chip(!value && !pickedQuick, DEFAULT_SHIFT_COLOR, 'Custom', () => onPick(''), '__custom')}
      </div>
    </div>
  );
}

// The colors by name (shiftLib.shiftColorName): a screen reader used to hear "Color #2563eb" (12/29/2026).
function ColorPick({ value, presetColor, onChange }) {
  return (
    <div>
      <div style={LBL}>Color</div>
      <div role="group" aria-label="Color" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" onClick={() => onChange('')} aria-pressed={!value}
          style={{ fontSize: FS.label, fontWeight: 700, padding: '3px 8px', borderRadius: 6, cursor: 'pointer', fontFamily: 'inherit',
            border: !value ? '2px solid var(--ink)' : '1px solid var(--line)', background: 'var(--card)', color: 'var(--ink)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 10, height: 10, borderRadius: 3, background: presetColor || DEFAULT_SHIFT_COLOR }} /> Shift Type
        </button>
        {SHIFT_COLORS.map((c) => (
          <button key={c} type="button" onClick={() => onChange(c)} aria-label={shiftColorName(c)} aria-pressed={value === c} title={shiftColorName(c)}
            style={{ width: 22, height: 22, borderRadius: 6, cursor: 'pointer', background: c, border: value === c ? '2px solid var(--ink)' : '2px solid transparent', boxShadow: '0 0 0 1px var(--line)' }} />
        ))}
      </div>
    </div>
  );
}

// Where the shift is worked (the weather follows the jobsite - Neil,
// 10/30/2026; Pranshu, 11/02/2026): the team's own site, an active
// Construction project or a company site. "+ New Jobsite" makes a project
// from a name and an address without leaving the schedule. A jobsite with
// no address on file uses the team site's weather, and says so.
const NEW_JOBSITE = '__new';
function JobsitePick({ value, onChange, sites, onAdded }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [point, setPoint] = useState(null);   // from the pasted Google Maps link
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const picked = sites.find((o) => o.id === value);
  const projects = sites.filter((o) => o.kind === 'project'), places = sites.filter((o) => o.kind !== 'project');
  const label = (o) => `${o.name}${o.located ? '' : ' (no address yet)'}`;
  // A missing field answers at once (the line under the fields says which) and
  // the button stays as it is; a refusal from the server rolls it back.
  function add() {
    if (!name.trim() || (!point && !address.trim())) { setErr("Give the jobsite a name and paste its Google Maps link."); return false; }
    setSaving(true); setErr('');
    return api.createJobsite({ name: name.trim(), address: address.trim(), ...(point ? { latitude: point.lat, longitude: point.lng } : {}) })
      .then((row) => { onAdded(row); onChange(row.id); setAdding(false); setName(''); setAddress(''); setPoint(null); return true; },
        (e) => { setErr(e?.message || 'Could not add the jobsite.'); throw e; })
      .finally(() => setSaving(false));
  }
  return (
    <div>
      <label><div style={LBL}>Jobsite (optional)</div>
        <select className="form-input" aria-label="Jobsite" value={adding ? NEW_JOBSITE : value}
          onChange={(e) => { if (e.target.value === NEW_JOBSITE) setAdding(true); else { setAdding(false); onChange(e.target.value); } }} style={INPUT}>
          <option value="">None</option>
          {projects.length > 0 && <optgroup label="Construction Projects">{projects.map((o) => <option key={o.id} value={o.id}>{label(o)}</option>)}</optgroup>}
          {places.length > 0 && <optgroup label="Company Locations">{places.map((o) => <option key={o.id} value={o.id}>{label(o)}</option>)}</optgroup>}
          <option value={NEW_JOBSITE}>+ New Jobsite</option>
        </select>
      </label>
      {!adding && picked && !picked.located && (
        <div data-jobsite-hint="" style={{ ...HINT, marginTop: 4 }}>
          {picked.name} has no address on file yet, so this shift uses the team site's weather. Add the address on the project in Construction.
        </div>
      )}
      {!adding && picked && picked.located && picked.where && (
        <div style={{ ...HINT, marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}><MapPin size={11} /> {picked.where}</div>
      )}
      {/* Rows between two hairlines - it was a box inside the form. */}
      {adding && (
        <div role="group" aria-label="New Jobsite" style={{ marginTop: 12, padding: '12px 0', borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)', display: 'grid', gap: 8 }}>
          <div style={HEAD}>New Jobsite</div>
          <input className="form-input" aria-label="Jobsite name" placeholder="Name, e.g. Fresno Warehouse" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} style={INPUT} />
          <WorkSiteLinkPanel point={point} resolve={api.resolveJobsiteLink} what="jobsite" searchFor={address}
            onResolved={({ point: pt }) => { setPoint(pt); if (pt.address) setAddress(pt.address); if (!name.trim() && pt.placeName) setName(pt.placeName); setErr(''); }} />
          <input className="form-input" aria-label="Jobsite address" placeholder="Filled in from the Google Maps link, or type it" maxLength={300} value={address} onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); quiet(add()); } }} style={INPUT} />
          <div style={HINT}>It becomes a Construction project, and its Google Maps point gives the shift its own weather.</div>
          {err && <div role="alert" style={{ fontSize: FS.label, color: 'hsl(var(--color-red))' }}>{err}</div>}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="secondary-btn" onClick={() => { setAdding(false); setErr(''); }} disabled={saving} style={{ fontSize: FS.label }}>Cancel</button>
            <LoadingButton icon={<Plus size={12} />} onClick={add} busyLabel="Adding…" doneLabel="Added" style={{ fontSize: FS.label }}>Add Jobsite</LoadingButton>
          </div>
        </div>
      )}
    </div>
  );
}

function ShiftForm({ cell, ex, isOpen, presets, quickPicks = [], groups, people, nameOf, teamZone, busy, jobsites = [], onSave, onAssign, onDelete, onDiscard, onCopy, onToOpen, onTimeOff,
  links = null, foot = null, onWork, said = (p) => p }) {
  const rootRef = useKeysFirst(isOpen && ex && people.length > 0 ? '[aria-label^="Assign to"]' : '[aria-label="Start"]');
  const leave = useSheetLeave();   // the sheet's own exit: the slide out, then the planner's onClose
  const firstGroupOf = (email) => groups.find((g) => (g.members || []).includes(email))?.id || '';
  // What the form opens with: the shift as it is saved (`saved` - also what
  // "unsaved" is measured against), or what a refused Save held
  // (`cell.retry`, the payload it sent), so the editor comes back as it was
  // left and still counts as unsaved.
  const [saved] = useState(() => ({
    shiftId: ex ? (ex.shiftId || '') : (presets[0]?.id || ''), start: ex?.start || '', end: ex?.end || '',
    groupId: ex?.groupId ?? (cell.groupId || (isOpen ? (groups[0]?.id || '') : firstGroupOf(cell.email))),
    jobsite: ex?.jobsite || '', label: ex?.label || '', note: ex?.note || '', color: ex?.ownColor || '', slots: ex?.openSlots || 1,
    brk: ex ? String(ex.breakMin ?? 0) : '',   // '' = the shift type's
    acts: (ex?.activities || []).map((a) => ({ ...a, paid: a.paid !== false })),
  }));
  const [first] = useState(() => {
    const re = cell.retry;
    return !re ? saved : { shiftId: re.shift_id || '', start: re.start_hhmm || '', end: re.end_hhmm || '', groupId: re.group_id || '', jobsite: re.jobsite || '',
      label: re.label || '', note: re.note || '', color: re.color || '', slots: re.open_slots || saved.slots, brk: re.break_min == null ? '' : String(re.break_min),
      acts: (re.activities || []).map((a) => ({ ...a, paid: a.paid !== false })) };
  });
  const [shiftId, setShiftId] = useState(first.shiftId);
  const [start, setStart] = useState(first.start);
  const [end, setEnd] = useState(first.end);
  const [groupId, setGroupId] = useState(first.groupId);
  const [label, setLabel] = useState(first.label);
  const [note, setNote] = useState(first.note);
  const [color, setColor] = useState(first.color);
  const [slots, setSlots] = useState(first.slots);
  const [brk, setBrk] = useState(first.brk);
  const [acts, setActs] = useState(first.acts);
  const [assignee, setAssignee] = useState(cell.assignee || '');   // who a refused Assign had picked
  const [jobsite, setJobsite] = useState(first.jobsite);
  const [sites, setSites] = useState(jobsites);
  const [warnings, setWarnings] = useState(ex?.conflicts || []);
  const preset = presets.find((p) => p.id === shiftId);
  const effStart = start || preset?.start || '';
  const effEnd = end || preset?.end || '';
  const badTimes = sameTime(effStart, effEnd);
  const unpaidActs = acts.filter((a) => !a.paid && a.start && a.end);
  const unpaidFromActs = unpaidActs.reduce((n, a) => n + durMin(a.start, a.end), 0);
  const effBreak = unpaidActs.length ? unpaidFromActs : (brk === '' ? (preset?.breakMin || 0) : Math.max(0, Number(brk) || 0));
  const paid = Math.max(0, (effStart && effEnd ? durMin(effStart, effEnd) : 0) - effBreak);
  const zone = ex?.timeZone || preset?.timezone || teamZone;

  // Custom keeps the times on screen (it used to blank them when the shift
  // already had its own times); a shift type takes its own times.
  const quickKey = (q) => q.key;
  const [pickedQuick, setPickedQuick] = useState(() => {
    if (!ex || ex.shiftId || !ex.label) return '';
    return quickPicks.find((q) => q.label === ex.label && q.start === ex.start && q.end === ex.end)?.key || '';
  });
  const pickType = (id) => { setPickedQuick(''); if (id) { setShiftId(id); setStart(''); setEnd(''); setBrk(''); } else { setShiftId(''); setStart(effStart); setEnd(effEnd); } };
  // A saved custom shift (e.g. "All Properties", from Teams): no shift type,
  // its times, label and color.
  const pickQuick = (q) => { setShiftId(''); setStart(q.start); setEnd(q.end); setLabel(q.label); setColor(q.color || ''); setBrk(''); setPickedQuick(quickKey(q)); };

  // Live warnings as the day and times change (overlap, time off, holiday,
  // and since Phase 2 the schedule rules) - the same check the grid's
  // warning icon comes from. Never blocks Save. The unpaid break travels
  // with it: the daily and weekly rules count PAID minutes, so a 7:00 - 3:30
  // shift with a 30-minute lunch is 8h, not "8h 30m ... overtime".
  useEffect(() => {
    if (!cell.email || !effStart || !effEnd) return undefined;
    let live = true;
    const t = setTimeout(() => {
      api.timeSchedCheck({ email: cell.email, date: cell.date, start: effStart, end: effEnd, exclude_id: ex?.id || '', break_min: effBreak })
        .then((r) => { if (live) setWarnings(r?.warnings || []); })
        .catch(() => { if (live) setWarnings([]); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [cell.email, cell.date, effStart, effEnd, effBreak, ex?.id]);

  const payload = () => ({
    id: ex?.id, employee_email: cell.email || '', work_date: cell.date, shift_id: shiftId,
    start_hhmm: effStart, end_hhmm: effEnd, label, note, break_min: effBreak, color, group_id: groupId, jobsite,
    activities: acts.filter((a) => a.start && a.end).map((a) => ({ start: a.start, end: a.end, label: (a.label || '').trim(), paid: a.paid !== false })),
    ...(isOpen ? { open_slots: Math.max(1, Number(slots) || 1) } : {}),
  });
  const canSave = !busy && !badTimes && !!effStart && !!effEnd && !(isOpen && !groupId && groups.length);
  // An instant change: the planner shows it on the grid as it is asked for
  // and answers null only when nothing was started (the shift is still
  // saving - its toast says so). Started, the editor leaves at once.
  // Once: the sheet is still there while it slides out, and a second
  // Ctrl+Enter in that beat sent the shift again (12/29/2026).
  const gone = useRef(false);
  const instant = (start) => {
    if (gone.current) return false;
    if (start() === null) return false;
    gone.current = true; leave(); return true;
  };
  // Save - the button, Ctrl+Enter and "Save your changes?" alike. Nothing to
  // send answers false and the editor stays.
  function submit() {
    if (!canSave) return false;
    return instant(() => onSave(payload()));
  }
  // Unsaved = not what the shift holds (a fresh panel mounts per cell).
  const snap = (v) => JSON.stringify({ shiftId: v.shiftId, start: v.start, end: v.end, groupId: v.groupId, jobsite: v.jobsite, label: v.label, note: v.note, color: v.color, slots: String(v.slots), brk: v.brk, acts: v.acts });
  const [baseline] = useState(() => snap(saved));
  const dirty = snap({ shiftId, start, end, groupId, jobsite, label, note, color, slots, brk, acts }) !== baseline;
  // The sheet asks before it closes on unsaved work, and offers this save.
  // A LAYOUT effect (12/29/2026): the sheet must know in the same turn as the
  // keystroke. From a plain effect the news reached the sheet a task later,
  // and an Escape pressed right behind a key found a sheet that did not yet
  // say it asks for itself - so the app-wide guard asked its plain "Discard
  // Unsaved Changes?" in place of the sheet's "Save your changes?".
  const submitRef = useRef(submit);
  useLayoutEffect(() => { submitRef.current = submit; });
  useLayoutEffect(() => {
    onWork?.({ dirty, save: canSave ? () => { submitRef.current(); } : null });
  }, [dirty, canSave, onWork]);
  useEffect(() => () => onWork?.({ dirty: false, save: null }), [onWork]);
  const onKey = (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit(); } };
  const setAct = (i, patch) => setActs((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const groupName = (id) => groups.find((g) => g.id === id)?.name || '';
  const noPresets = presets.length === 0;
  const canAssign = isOpen && ex && people.length > 0;
  const pickable = canAssign ? people.map((p) => ({ email: p.email, name: nameOf ? nameOf(p.email, p.name) : (p.name || p.email) })) : [];

  return (
    <div ref={rootRef} onKeyDown={onKey} style={COLUMNS}>
      <div className="nx-cascade" style={COLUMN}>
        {/* The state of the shift, in words (it was a tinted box at the foot). */}
        {(ex?.pendingDelete || ex?.hasChanges) && (
          <div data-shift-state="" style={{ fontSize: FS.body, color: 'var(--muted)' }}>
            {ex.pendingDelete
              ? <><span style={{ color: 'hsl(var(--color-red))', fontWeight: 700 }}>This shift will be removed when you share.</span> Until then the team still sees it.</>
              : <><span style={{ color: 'var(--ink)', fontWeight: 700 }}>Unshared changes.</span> The team sees the previous version of this shift until you share.</>}
          </div>
        )}
        {/* An open shift: giving it to someone is what people come for, so it
            comes first, with the app's people picker (12/29/2026). */}
        {canAssign && (
          <div style={{ paddingBottom: 14, borderBottom: '1px solid var(--line)' }}>
            <div style={LBL}>Assign To A Person</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <PersonSelect value={assignee} onChange={(v) => setAssignee(v || '')} people={pickable} placeholder="Pick someone" allowNone={false} ariaLabel="Assign to"
                  style={{ borderRadius: 10, padding: '9px 13px', fontSize: FS.body }} />
              </div>
              <LoadingButton className="secondary-btn" onClick={() => { if (assignee) instant(() => onAssign(ex.id, assignee)); }} busyLabel="Assigning…" doneLabel="Assigned" disabled={!assignee || busy}>Assign</LoadingButton>
            </div>
            <div style={{ ...HINT, marginTop: 5 }}>Gives this shift to the person{groupId ? ` in ${groupName(groupId)}` : ''} and drops the open count by one.</div>
          </div>
        )}
        {noPresets && <div style={{ fontSize: FS.body, color: 'var(--muted)' }}>No shift types yet. Add them under Settings &gt; Shifts &amp; Scheduling, or set the times here.</div>}
        {(!noPresets || quickPicks.length > 0) && <TypeChips presets={presets} value={shiftId} onPick={pickType} quickPicks={quickPicks} pickedQuick={pickedQuick} onQuick={pickQuick} groups={groups} />}
        <div>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 1 }}><div style={LBL}>Start</div><input type="time" className="form-input" aria-label="Start" value={effStart} onChange={(e) => setStart(e.target.value)} style={INPUT} /></label>
            <label style={{ flex: 1 }}><div style={LBL}>End</div><input type="time" className="form-input" aria-label="End" value={effEnd} onChange={(e) => setEnd(e.target.value)} style={INPUT} /></label>
            {isOpen && <label style={{ width: 86 }}><div style={LBL}>People</div><input type="number" min={1} max={50} className="form-input" aria-label="People needed" value={slots} onChange={(e) => setSlots(e.target.value)} style={INPUT} /></label>}
          </div>
          <div style={{ ...HINT, display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 6 }}>
            <span><b style={{ color: 'var(--ink)' }}>{fmtHrs(paid)}</b> paid{effBreak ? ` · ${minutesText(effBreak)} unpaid` : ''}</span>
            {zone && <span>· Times in {zone}</span>}
          </div>
          {badTimes && <div role="alert" style={{ fontSize: FS.label, color: 'hsl(var(--color-red))', marginTop: 4 }}>{SAME_TIME_MSG}</div>}
          {/* Warnings in words, right under the times they are about (it was a
              tinted box at the foot of the form). Yellow and an icon: a warning. */}
          {warnings.length > 0 && (
            <div role="alert" data-shift-warnings="" style={{ fontSize: FS.body, marginTop: 8, display: 'grid', gap: 2 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, color: 'var(--warn-fg)' }}><AlertTriangle size={13} aria-hidden="true" /> Check before saving</div>
              {warnings.map((w) => <div key={w} style={{ color: 'var(--warn-fg)' }}>{w}</div>)}
              <div style={HINT}>You can still save this shift.</div>
            </div>
          )}
        </div>
        {(groups.length > 0) && (
          <label><div style={LBL}>Group{isOpen ? '' : ' (optional)'}</div>
            <select className="form-input" aria-label="Group" value={groupId} onChange={(e) => setGroupId(e.target.value)} style={INPUT}>
              {!isOpen && <option value="">No group</option>}
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
        )}
        <JobsitePick value={jobsite} onChange={setJobsite} sites={sites} onAdded={(row) => setSites((xs) => [...xs.filter((x) => x.id !== row.id), row])}
          teamSite={groups.find((g) => g.id === groupId)?.workSiteName || ''} />
        <label><div style={LBL}>Label</div><input className="form-input" aria-label="Label" placeholder="e.g. Front Desk" value={label} onChange={(e) => setLabel(e.target.value)} style={INPUT} /></label>
        {!isOpen && <label><div style={LBL}>Note</div><input className="form-input" aria-label="Note" placeholder="Anything they should know" value={note} onChange={(e) => setNote(e.target.value)} style={INPUT} /></label>}
        <ColorPick value={color} presetColor={preset?.color} onChange={setColor} />
      </div>

      <div style={COLUMN}>
        {/* Activities (Teams parity): named blocks inside the shift, each paid
            or unpaid. The unpaid ones set the break and come off the hours.
            Rows with a hairline between them - each was a box. */}
        <div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
            <span style={{ ...HEAD, flex: 1 }}>Activities</span>
            {unpaidActs.length > 0 && <span style={HINT}>Unpaid {minutesText(unpaidFromActs)}</span>}
          </div>
          {acts.length === 0 && <div style={{ ...HINT, padding: '8px 0' }}>None yet. A lunch or a meeting inside the shift goes here.</div>}
          {acts.map((a, i) => (
            <div key={i} data-activity={i + 1} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 6, padding: '10px 0', borderBottom: '1px solid var(--line)' }}>
              <input className="form-input" aria-label={`Activity ${i + 1} name`} placeholder="e.g. Lunch" maxLength={40} value={a.label || ''}
                onChange={(e) => setAct(i, { label: e.target.value })} style={{ fontSize: FS.body, gridColumn: '1 / -1' }} />
              <input type="time" className="form-input" aria-label={`Activity ${i + 1} start`} value={a.start || ''} onChange={(e) => setAct(i, { start: e.target.value })} style={{ fontSize: FS.body }} />
              <input type="time" className="form-input" aria-label={`Activity ${i + 1} end`} value={a.end || ''} onChange={(e) => setAct(i, { end: e.target.value })} style={{ fontSize: FS.body }} />
              <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8 }}>
                <div role="group" aria-label={`Activity ${i + 1} pay`} style={{ display: 'inline-flex', border: '1px solid var(--line)', borderRadius: 7, overflow: 'hidden' }}>
                  {[[true, 'Paid'], [false, 'Unpaid']].map(([v, text]) => (
                    <button key={text} type="button" aria-pressed={a.paid === v} onClick={() => setAct(i, { paid: v })}
                      style={{ border: 'none', padding: '3px 10px', fontSize: FS.label, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit',
                        background: a.paid === v ? 'var(--wk-brand-tint)' : 'transparent', color: a.paid === v ? 'var(--wk-brand-ink)' : 'var(--muted)' }}>{text}</button>
                  ))}
                </div>
                <span style={{ ...HINT, flex: 1 }}>{a.start && a.end ? minutesText(durMin(a.start, a.end)) : ''}</span>
                <button type="button" onClick={() => setActs((xs) => xs.filter((_, j) => j !== i))} aria-label={`Remove activity ${i + 1}`}
                  style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'inline-flex' }}><X size={14} /></button>
              </div>
            </div>
          ))}
          {acts.length < 12 && (
            <button type="button" onClick={() => setActs((xs) => [...xs, { start: effStart ? addMinutes(effStart, 180) : '12:00', end: effStart ? addMinutes(effStart, 210) : '12:30', label: '', paid: false }])}
              style={{ ...LINK_BTN, color: 'var(--wk-brand-ink)', marginTop: 10 }}><Plus size={13} /> Add Activity</button>
          )}
          {!unpaidActs.length && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, ...HINT }} title="Unpaid minutes inside the shift when there is no unpaid activity, e.g. a 30-minute lunch.">
              Unpaid break (min)
              <input type="number" min={0} max={480} step={5} className="form-input" aria-label="Unpaid break minutes" value={brk === '' ? String(preset?.breakMin || 0) : brk}
                onChange={(e) => setBrk(e.target.value)} style={{ width: 90, fontSize: FS.body }} />
            </label>
          )}
        </div>
        {ex && <ShiftHistory id={ex.id} nameOf={nameOf} groupNameOf={groupName} />}
      </div>

      {links && createPortal(
        <>
          {ex && onCopy && !ex.pendingDelete && <button type="button" onClick={() => { onCopy(ex); leave(); }} disabled={busy} title="Copy this shift to place on another person or day" style={{ ...LINK_BTN, color: 'var(--muted)' }}><Copy size={13} /> Copy</button>}
          {ex && ex.email && onToOpen && !ex.pendingDelete && <button type="button" onClick={() => { instant(() => onToOpen(ex)); }} disabled={busy} style={{ ...LINK_BTN, color: 'var(--muted)' }}><CalendarRange size={13} /> Move To Open Shifts</button>}
          {ex && !ex.pendingDelete && (
            <LoadingButton className="" icon={<Trash2 size={13} />} onClick={() => { instant(() => onDelete(ex.id)); }} busyLabel="Deleting…" doneLabel="Deleted" disabled={busy}
              style={{ ...LINK_BTN, color: 'hsl(var(--color-red))' }}>Delete</LoadingButton>
          )}
          {onDiscard && (ex?.pendingDelete || ex?.hasChanges) && (
            <LoadingButton className="" icon={<RotateCcw size={13} />} onClick={() => said(answeredThen(onDiscard(ex.id), leave))} busyLabel="Discarding…" doneLabel="Discarded" disabled={busy}
              title="Go back to the version the team sees" style={{ ...LINK_BTN, color: 'var(--muted)' }}>Discard Changes</LoadingButton>
          )}
          {!ex && onTimeOff && <button type="button" onClick={onTimeOff} style={{ ...LINK_BTN, color: 'var(--muted)' }}>Time Off Instead</button>}
        </>, links)}
      {foot && createPortal(
        <LoadingButton data-primary icon={<Check size={14} />} onClick={() => { submit(); }} disabled={!canSave}
          title={badTimes ? SAME_TIME_MSG : 'Ctrl+Enter'} style={{ opacity: badTimes ? 0.55 : 1 }}>Save</LoadingButton>, foot)}
    </div>
  );
}

// History (Shifts Phase 2, Oct 14): what happened to this shift, newest
// first, loaded only when the panel opens on a saved shift. Quiet on
// purpose - nothing while it loads, "No history yet." when there is none,
// and nothing at all when the API cannot answer.
export const HISTORY_ACTIONS = { created: 'Created', edited: 'Edited', removed: 'Removed', assigned: 'Assigned', copied: 'Copied', moved: 'Moved', cleared: 'Cleared',
  discarded: 'Discarded', shared: 'Shared', claimed: 'Claimed', swapped: 'Swapped', offered: 'Offered', weather: 'Weather Call' };
const actionWord = (a) => HISTORY_ACTIONS[a] || (a ? a.charAt(0).toUpperCase() + a.slice(1) : 'Changed');
const spanOf = (x) => (x?.start || x?.end ? `${formatHHMM(x.start, '?')} - ${formatHHMM(x.end, '?')}` : '');
// "8:00 AM - 4:30 PM -> 7:00 AM - 3:30 PM · Label: Front -> Yard · Lunch
// 30 -> 60 min · Team: Austin -> Georgetown · Zone: ... · Note changed"
// (the snapshot carries a fingerprint of the note, never its text - Oct 15).
export function historyChangeText(before, after, nameOf, groupNameOf) {
  const who = (e) => (e ? (nameOf ? nameOf(e) : e) : 'Open shift');
  const team = (g) => (g ? (groupNameOf ? groupNameOf(g) || g : g) : 'No team');
  if (!before && !after) return '';
  if (!before) return [spanOf(after), after.label].filter(Boolean).join(' · ');
  if (!after) return [spanOf(before), before.label].filter(Boolean).join(' · ');
  const parts = [];
  if (spanOf(before) !== spanOf(after) && (spanOf(before) || spanOf(after))) parts.push(`${spanOf(before) || '-'} -> ${spanOf(after) || '-'}`);
  if ((before.date || '') !== (after.date || '') && after.date) parts.push(`${formatDate(before.date, '-')} -> ${formatDate(after.date)}`);
  if ((before.email || '') !== (after.email || '')) parts.push(`${who(before.email)} -> ${who(after.email)}`);
  if ((before.label || '') !== (after.label || '')) parts.push(`Label: ${before.label || '-'} -> ${after.label || '-'}`);
  if ((before.shiftId || '') !== (after.shiftId || '') && !parts.length) parts.push('Shift type changed');
  if (before.openSlots !== undefined && after.openSlots !== undefined && before.openSlots !== after.openSlots) parts.push(`${before.openSlots} -> ${after.openSlots} open`);
  // The richer snapshot (lunch, team, zone, note fingerprint) is read only
  // when both sides carry it - a row from before it says nothing new.
  const rich = before.breakMin !== undefined && after.breakMin !== undefined;
  if (rich && Number(before.breakMin) !== Number(after.breakMin)) parts.push(`Lunch ${Number(before.breakMin) || 0} -> ${Number(after.breakMin) || 0} min`);
  if (rich && (before.groupId || '') !== (after.groupId || '')) parts.push(`Team: ${team(before.groupId)} -> ${team(after.groupId)}`);
  if (rich && (before.timezone || '') !== (after.timezone || '')) parts.push(`Zone: ${before.timezone ? zoneOptionLabel(before.timezone) : 'Team zone'} -> ${after.timezone ? zoneOptionLabel(after.timezone) : 'Team zone'}`);
  if (rich && (before.noteHash || '') !== (after.noteHash || '')) parts.push('Note changed');
  return parts.join(' · ');
}
// The rows of a history, newest first - the panel's and the empty cell's
// (ShiftSchedule's "History" on a day whose shift was removed).
export function HistoryList({ rows, nameOf, groupNameOf }) {
  if (!rows?.length) return <div style={{ fontSize: 12, color: 'var(--muted)' }}>No history yet.</div>;
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {rows.map((h, i) => {
        const change = historyChangeText(h.before, h.after, nameOf, groupNameOf);
        const warned = Array.isArray(h.after?.warnings) ? h.after.warnings : [];
        return (
          <div key={`${h.at || ''}|${h.action}|${i}`} style={{ fontSize: 12 }}>
            <div><b>{actionWord(h.action)}</b>{h.actorName || h.actor ? ` by ${h.actorName || h.actor}` : ''}{h.at ? ` · ${formatDateTime(h.at)}` : ''}</div>
            {change && <div style={{ color: 'var(--muted)' }}>{change}</div>}
            {warned.length > 0 && <div data-history-warnings="" style={{ color: 'hsl(var(--color-orange))' }}>Shared with {warned.length === 1 ? 'a warning' : `${warned.length} warnings`}: {warned.join(' ')}</div>}
            {h.reason && <div style={{ color: 'var(--muted)', fontStyle: 'italic' }}>"{h.reason}"</div>}
          </div>
        );
      })}
    </div>
  );
}
function ShiftHistory({ id, nameOf, groupNameOf }) {
  const [rows, setRows] = useState(null);    // null = loading; false = unavailable
  useEffect(() => {
    if (!id) return undefined;
    let live = true;
    Promise.resolve().then(() => api.timeSchedHistory(id))
      .then((r) => { if (live) setRows(Array.isArray(r?.entries) ? r.entries : []); })
      .catch(() => { if (live) setRows(false); });
    return () => { live = false; };
  }, [id]);
  if (rows === null || rows === false) return null;
  return (
    <div data-shift-history="">
      <div style={{ ...HEAD, paddingBottom: 6, marginBottom: 8, borderBottom: '1px solid var(--line)' }}>History</div>
      <HistoryList rows={rows} nameOf={nameOf} groupNameOf={groupNameOf} />
    </div>
  );
}

function addMinutes(hhmm, n) {
  const [h, m] = hhmm.split(':').map(Number);
  const t = ((h * 60 + m + n) % 1440 + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

// Time off on a person's behalf (the same /timeoff/on-behalf the Time Off
// screen uses, so they are told), approved right away unless unticked.
function TimeOffForm({ email, name, date, busy, onSave, foot = null, said = (p) => p }) {
  const leave = useSheetLeave();
  const rootRef = useKeysFirst('[aria-label="Time-off type"]');
  const [types, setTypes] = useState(null);
  useEffect(() => {
    let live = true;
    api.timeOffTypes().then((r) => { if (live) setTypes(r); })
      // Offline fallback. TIMEOFF_LABELS still names Unpaid so OLD requests
      // display, but it is not offered: the server refuses it (Oct 12 2026).
      .catch(() => { if (live) setTypes({ builtIn: Object.keys(TIMEOFF_LABELS).filter((k) => k !== 'unpaid'), custom: [] }); });
    return () => { live = false; };
  }, []);
  const [f, setF] = useState({ type: 'vacation', start: date, end: date, allDay: true, startTime: '09:00', endTime: '13:00', note: '', approve: true, confidential: false });
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }));
  const partial = !f.allDay;
  const problem = !f.start || !f.end ? 'Pick the days.'
    : f.end < f.start ? 'The last day is before the first.'
      : partial && f.start !== f.end ? 'Part of a day must start and end on the same day.'
        : partial && f.endTime <= f.startTime ? 'The end time has to be after the start time.' : '';
  function submit() {
    if (problem || busy || !types) return false;
    // Not instant - the server decides: the button shows "Added", then the sheet leaves.
    return said(answeredThen(onSave({ employee_email: email, type: f.type, start_date: f.start, end_date: f.end,
      start_time: partial ? f.startTime : '', end_time: partial ? f.endTime : '', note: f.note.trim(), confidential: f.confidential }, f.approve), leave));
  }
  const opts = types ? [...(types.builtIn || []).map((t) => [t, timeOffLabel(t)]), ...(types.custom || []).map((t) => [t, t])] : [];
  const onKey = (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); quiet(submit()); } };
  const FIELD = { flex: '1 1 180px', minWidth: 0 };
  return (
    <div ref={rootRef} onKeyDown={onKey} className="nx-cascade" style={{ display: 'grid', gap: 14, alignContent: 'start' }}>
      <div style={{ fontSize: FS.body, color: 'var(--muted)' }}>For {name}. They get a notification.</div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <label style={FIELD}><div style={LBL}>Type</div>
          <select className="form-input" aria-label="Time-off type" value={f.type} onChange={(e) => set('type', e.target.value)} style={INPUT}>
            {opts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        {/* The last day follows a first day picked after it; part of a day is one day. */}
        <label style={FIELD}><div style={LBL}>First Day</div>
          <DateField value={f.start} onChange={(v) => { if (v) setF((p) => ({ ...p, start: v, end: !p.allDay || p.end < v ? v : p.end })); }} placeholder="MM/DD/YYYY" title="First day" style={DATE_BOX} /></label>
        <label style={{ ...FIELD, opacity: partial ? 0.6 : 1 }}><div style={LBL}>Last Day</div>
          <DateField value={f.end} min={f.start} disabled={partial} onChange={(v) => { if (v) set('end', v); }} placeholder="MM/DD/YYYY" title="Last day" style={DATE_BOX} /></label>
      </div>
      <label style={CHECK}><input type="checkbox" checked={f.allDay} onChange={(e) => setF((p) => ({ ...p, allDay: e.target.checked, end: e.target.checked ? p.end : p.start }))} /> All day</label>
      {partial && (
        <div style={{ display: 'flex', gap: 12, maxWidth: 420 }}>
          <label style={{ flex: 1 }}><div style={LBL}>From</div><input type="time" className="form-input" aria-label="From" value={f.startTime} onChange={(e) => set('startTime', e.target.value)} style={INPUT} /></label>
          <label style={{ flex: 1 }}><div style={LBL}>To</div><input type="time" className="form-input" aria-label="To" value={f.endTime} onChange={(e) => set('endTime', e.target.value)} style={INPUT} /></label>
        </div>
      )}
      <label><div style={LBL}>Reason</div>
        <input className="form-input" placeholder="Why they are off" aria-label="Reason" value={f.note} maxLength={400} onChange={(e) => set('note', e.target.value)} style={INPUT} /></label>
      <label style={{ ...CHECK, alignItems: 'flex-start' }}>
        <input type="checkbox" checked={f.confidential} onChange={(e) => set('confidential', e.target.checked)} style={{ marginTop: 2 }} />
        <span>
          <span style={{ fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Lock size={12} /> Keep this confidential</span>
          <div style={HINT}>Only they and their approver see the type and reason. Everyone else sees plain time off.</div>
        </span>
      </label>
      <label style={CHECK}><input type="checkbox" checked={f.approve} onChange={(e) => set('approve', e.target.checked)} /> Approve it now</label>
      {problem && <div role="alert" style={{ fontSize: FS.label, color: 'hsl(var(--color-red))' }}>{problem}</div>}
      {foot && createPortal(
        <LoadingButton data-primary onClick={submit} busyLabel="Adding…" doneLabel="Added" disabled={busy || !!problem || !types} style={{ opacity: problem ? 0.55 : 1 }}>Add Time Off</LoadingButton>, foot)}
    </div>
  );
}

export { shiftTimeText };
