// Copy Week, Clear Week and Fill Automatically (Oct 2026) - the three
// range actions of the schedule toolbar. Moved out of ShiftSchedule.jsx
// as they were (Sep 28 / Teams parity), with the shift-type wording and
// type="button" on every button.
// 12/29/2026: each is the app's sheet from the right (PlannerSheet), its
// dates are DateFields (MM/DD/YYYY on every computer), its button carries its
// own answer (the Roll), and Clear Shifts - many shifts, other people's - is
// confirmed by a press and hold in a question that says what goes.
// The planner's handlers no longer close these sheets: each closes itself,
// through its own exit, once the button's check has been seen - and stays
// open, the button rolled back, when the server refused or nothing was done.
import { useState } from 'react';
import { formatDate, formatHHMM, formatWeekday } from '../../lib/datetime';
import { LBL, CHECK, HELP, DATE_BOX, PlannerSheet, answeredThen, refusedBy, useRefusal, typeChoiceText } from './ScheduleToolbar';
import { addDaysIso } from './shiftLib';
import { DateField } from '../../tasks/components';
import { dialog } from '../../ui/dialog';
import { HOLD_MAJOR_MS } from '../../ui/HoldButton';
import LoadingButton from '../../ui/LoadingButton';
import { FS } from '../../lib/typeScale';

const INPUT = { width: '100%', fontSize: FS.body };
const ROW = { display: 'flex', gap: 12, flexWrap: 'wrap' };
const FIELD = { flex: '1 1 180px', minWidth: 0 };
// The switches of a range action, two across where the sheet has the room.
const CHECKS = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(340px, 100%), 1fr))', gap: '10px 20px' };
const dayText = (iso) => (iso ? `${formatWeekday(iso, 'short')} ${formatDate(iso)}` : '');

// "Everyone in view" sends no people at all - the server scopes to the
// caller's team and, unlike a group, still includes open shifts.
function GroupPick({ groups, value, onChange }) {
  return (
    <select className="form-input" value={value} onChange={(e) => onChange(e.target.value)} style={INPUT} aria-label="Apply to">
      <option value="">Everyone in view</option>
      {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.members?.length || 0})</option>)}
    </select>
  );
}

// Copy Week: lay a date range - the week on screen by default - down again
// starting on another date, as drafts, optionally several times back to back.
export function CopyModal({ groups, defaultStart, defaultEnd, busy, onApply, onClose }) {
  const [from, setFrom] = useState(defaultStart);
  const [to, setTo] = useState(defaultEnd);
  const [target, setTarget] = useState(() => addDaysIso(defaultEnd, 1));
  const [copies, setCopies] = useState(1);
  const [groupId, setGroupId] = useState('');
  const [includeOpen, setIncludeOpen] = useState(true);
  const [includeNotes, setIncludeNotes] = useState(true);
  const [includeActs, setIncludeActs] = useState(true);
  const [skipOff, setSkipOff] = useState(true);
  const [skipHol, setSkipHol] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [copyOff, setCopyOff] = useState(false);
  const span = from && to ? Math.round((new Date(to) - new Date(from)) / 86400000) + 1 : 0;
  const lastDay = span > 0 && target ? addDaysIso(target, span * copies - 1) : '';
  const overlaps = span > 0 && target && target <= to && lastDay >= from;
  const canApply = span > 0 && span <= 31 && target && !overlaps && !busy;
  const [error, said] = useRefusal();

  // "Copied 0 shifts" did nothing: the sheet stays, so the dates or Replace
  // can be changed (the toast has said what was kept or skipped).
  function submit(close) {
    const payload = { source_start: from, source_end: to, target_start: target, weeks: Number(copies),
      include_open: includeOpen && !groupId, include_notes: includeNotes, include_activities: includeActs,
      skip_timeoff: skipOff, skip_holidays: skipHol, overwrite, include_timeoff: copyOff };
    if (groupId) payload.group_id = groupId;
    return said(answeredThen(onApply(payload), close, (r) => r === true || (Number(r?.created) || 0) + (Number(r?.replaced) || 0) + (Number(r?.timeoffCopied) || 0) > 0));
  }

  return (
    <PlannerSheet label="Copy Week" sub="Copy these dates forward as drafts. Nothing changes for the team until you share." onClose={onClose} bodyStyle={{ gap: 16 }} error={error}
      footer={(exit) => (
        <>
          <span data-copy-lands="" role={overlaps || span > 31 ? 'alert' : undefined} style={{ flex: 1, minWidth: 0, fontSize: FS.body, color: overlaps || span > 31 ? 'hsl(var(--color-red))' : 'var(--muted)' }}>
            {span > 31 ? 'Copy at most 31 days at a time.'
              : overlaps ? 'The copy would land on the dates it copies from - pick a later start.'
                : lastDay ? `Lands on ${dayText(target)} - ${dayText(lastDay)}.` : ''}
          </span>
          <button type="button" className="secondary-btn" onClick={exit}>Cancel</button>
          <LoadingButton onClick={() => submit(exit)} busyLabel="Copying…" doneLabel="Copied" disabled={!canApply}>Copy Shifts</LoadingButton>
        </>
      )}>
      <div style={ROW}>
        <label style={FIELD}><div style={LBL}>Copy From</div><DateField value={from} max={to} onChange={(v) => { if (v) setFrom(v); }} placeholder="MM/DD/YYYY" title="Copy from" style={DATE_BOX} /></label>
        <label style={FIELD}><div style={LBL}>Through</div><DateField value={to} min={from} onChange={(v) => { if (v) setTo(v); }} placeholder="MM/DD/YYYY" title="Copy through" style={DATE_BOX} /></label>
        <label style={FIELD}><div style={LBL}>Paste Starting</div><DateField value={target} onChange={(v) => { if (v) setTarget(v); }} placeholder="MM/DD/YYYY" title="Paste starting" style={DATE_BOX} /></label>
        <label style={{ flex: '0 1 120px', minWidth: 90 }}><div style={LBL}>Copies</div>
          <select className="form-input" aria-label="Copies" value={copies} onChange={(e) => setCopies(Number(e.target.value))} style={INPUT}>
            {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      </div>
      <div style={{ maxWidth: 480 }}><div style={LBL}>Apply To</div><GroupPick groups={groups} value={groupId} onChange={setGroupId} /></div>
      <div>
        <div style={LBL}>What To Copy</div>
        <div style={{ ...CHECKS, marginTop: 4 }}>
          <label style={{ ...CHECK, opacity: groupId ? 0.5 : 1 }} title={groupId ? 'Open shifts belong to the group they were posted for' : undefined}>
            <input type="checkbox" checked={includeOpen && !groupId} disabled={!!groupId} onChange={(e) => setIncludeOpen(e.target.checked)} /> Include open shifts
          </label>
          <label style={CHECK}><input type="checkbox" checked={includeNotes} onChange={(e) => setIncludeNotes(e.target.checked)} /> Include shift notes</label>
          <label style={CHECK}><input type="checkbox" checked={includeActs} onChange={(e) => setIncludeActs(e.target.checked)} /> Include shift activities</label>
          <label style={CHECK}><input type="checkbox" checked={copyOff} onChange={(e) => setCopyOff(e.target.checked)} /> Copy approved time off too (as requests to approve)</label>
        </div>
      </div>
      <div>
        <div style={LBL}>Where It Lands</div>
        <div style={{ ...CHECKS, marginTop: 4 }}>
          <label style={CHECK}><input type="checkbox" checked={skipOff} onChange={(e) => setSkipOff(e.target.checked)} /> Skip days a person has approved time off</label>
          <label style={CHECK}><input type="checkbox" checked={skipHol} onChange={(e) => setSkipHol(e.target.checked)} /> Skip each person&apos;s company holidays</label>
          <label style={CHECK}><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> Replace shifts that are already there (otherwise keep them)</label>
        </div>
      </div>
    </PlannerSheet>
  );
}

// Clear Week: every shift in a range at once. Same rule as removing one -
// drafts go, shared shifts wait for Share. It takes many shifts, other
// people's, so Clear Shifts asks with a press and hold (12/29/2026): the
// question names the dates and who, and stays open with the reason when the
// server refuses.
export function ClearModal({ groups, defaultStart, defaultEnd, busy, onApply, onClose }) {
  const [from, setFrom] = useState(defaultStart);
  const [to, setTo] = useState(defaultEnd);
  const [groupId, setGroupId] = useState('');
  const [includeOpen, setIncludeOpen] = useState(true);
  const canApply = from && to && to >= from && !busy;
  function ask(close) {
    const payload = { start_date: from, end_date: to, include_open: includeOpen && !groupId };
    if (groupId) payload.group_id = groupId;
    const who = groupId ? (groups.find((g) => g.id === groupId)?.name || 'this group') : 'everyone in view';
    const open = payload.include_open ? ', open shifts included' : '';
    dialog.confirm(
      `This clears every shift from ${dayText(from)} to ${dayText(to)} for ${who}${open}.\n\n`
      + "Drafts are deleted. Shared shifts are marked for removal and stay on the team's schedule until you share - Discard Changes brings those back.",
      { title: 'Clear These Shifts?', hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Clear Shifts', doneText: 'Cleared', cancelText: 'Keep Them',
        // A refusal stays in the question, in the server's own words.
        onConfirm: async () => { const r = await onApply(payload); if (refusedBy(r)) throw new Error(r?.error || 'The shifts were not cleared.'); } })
      // Held and done ("Cleared" has been seen in the question): the sheet leaves with it.
      .then((ok) => { if (ok) close(); });
  }
  return (
    <PlannerSheet label="Clear Week" onClose={onClose} bodyStyle={{ gap: 16 }}
      sub="Remove every shift in these dates. Drafts are deleted. Shared shifts are marked for removal and stay on the team's schedule until you share - Discard Changes brings them back."
      footer={(exit) => (
        <>
          {from && to && to < from && <span role="alert" style={{ flex: 1, fontSize: FS.body, color: 'hsl(var(--color-red))' }}>The end is before the start.</span>}
          <button type="button" className="secondary-btn" onClick={exit}>Cancel</button>
          <button type="button" className="primary-btn" onClick={() => ask(exit)} disabled={!canApply}
            style={{ opacity: canApply ? 1 : 0.55, background: 'hsl(var(--color-red-solid))', borderColor: 'hsl(var(--color-red-solid))' }}>Clear Shifts</button>
        </>
      )}>
      <div style={ROW}>
        <label style={FIELD}><div style={LBL}>From</div><DateField value={from} onChange={(v) => { if (v) setFrom(v); }} placeholder="MM/DD/YYYY" title="Clear from" style={DATE_BOX} /></label>
        <label style={FIELD}><div style={LBL}>To</div><DateField value={to} onChange={(v) => { if (v) setTo(v); }} placeholder="MM/DD/YYYY" title="Clear to" style={DATE_BOX} /></label>
        <div style={FIELD}><div style={LBL}>Apply To</div><GroupPick groups={groups} value={groupId} onChange={setGroupId} /></div>
      </div>
      <label style={{ ...CHECK, opacity: groupId ? 0.5 : 1 }} title={groupId ? 'Open shifts belong to the group they were posted for' : undefined}>
        <input type="checkbox" checked={includeOpen && !groupId} disabled={!!groupId} onChange={(e) => setIncludeOpen(e.target.checked)} /> Include open shifts
      </label>
    </PlannerSheet>
  );
}

// Fill Automatically (Neil, Oct 28 2026 - was "Fill From Usual Hours"): it
// opens on the team on screen and, by default, gives EACH person their own
// usual hours (their shift type, on its days) - Urmi her early shift, Vinod
// his day shift - across the dates in view (the whole month in Month view).
// Picking one shift type instead puts that one on everyone it applies to.
// Skips time off, each person's company holidays (their company's calendar,
// optional holidays excepted - Neil, Oct 30 2026) and (unless Replace) days
// that already have a shift.
export const USUAL = '__usual';
export function BulkModal({ groups, shifts, allEmails, defaultGroupId = '', usualOf = () => null, nameOf = (e) => e, defaultStart, defaultEnd, busy, onApply, onClose }) {
  const startGroup = groups.some((g) => g.id === defaultGroupId) ? defaultGroupId : '';
  const [groupId, setGroupId] = useState(startGroup);
  const [shiftId, setShiftId] = useState(USUAL);
  const [from, setFrom] = useState(defaultStart);
  const [to, setTo] = useState(defaultEnd);
  const [dows, setDows] = useState([0, 1, 2, 3, 4]);
  const [skipOff, setSkipOff] = useState(true);
  const [skipHol, setSkipHol] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const usual = shiftId === USUAL;
  const preset = shifts.find((s) => s.id === shiftId);
  const DOW = [['Mon', 0], ['Tue', 1], ['Wed', 2], ['Thu', 3], ['Fri', 4], ['Sat', 5], ['Sun', 6]];
  const toggle = (n) => setDows((d) => (d.includes(n) ? d.filter((x) => x !== n) : [...d, n]));
  // A shift type picked: its own days to start with.
  const pickShift = (id) => {
    setShiftId(id);
    const p = shifts.find((s) => s.id === id);
    const d = String(p?.days || '').split(',').map(Number).filter((n) => n >= 1 && n <= 7).map((n) => n - 1);
    if (d.length) setDows(d);
  };
  const targets = groupId ? (groups.find((g) => g.id === groupId)?.members || []) : allEmails;
  const withUsual = targets.filter((e) => usualOf(e));
  const noUsual = targets.filter((e) => !usualOf(e));
  const canApply = from && to && from <= to && !busy && targets.length > 0
    && (usual ? withUsual.length > 0 : shifts.length > 0 && dows.length > 0);
  // Both fills answer what they placed: the usual-hours fill a count, the
  // one-type fill the server's reply. Nothing placed (every day already had a
  // shift) leaves the sheet open - the toast says why - so Replace or the
  // dates can be changed.
  const [error, said] = useRefusal();
  const placed = (r) => r === true || (typeof r === 'number' ? r > 0 : (Number(r?.created) || 0) + (Number(r?.replaced) || 0) > 0);
  function submit(close) {
    const common = { start_date: from, end_date: to, skip_timeoff: skipOff, skip_holidays: skipHol, overwrite };
    if (usual) return said(answeredThen(onApply({ usual: true, emails: withUsual, ...common }), close, placed));
    const payload = { shift_id: shiftId, weekdays: dows, ...common };
    if (groupId) payload.group_id = groupId; else payload.emails = allEmails;
    return said(answeredThen(onApply(payload), close, placed));
  }
  const dirty = groupId !== startGroup || shiftId !== USUAL || from !== defaultStart
    || to !== defaultEnd || JSON.stringify(dows) !== JSON.stringify([0, 1, 2, 3, 4]) || skipOff !== true || skipHol !== true || overwrite !== false;
  const names = (list) => list.map(nameOf).join(', ');

  return (
    <PlannerSheet label="Fill Automatically" sub="Places shifts for a whole team across the dates you pick, in one go. They land as drafts until you Save & Share." onClose={onClose} bodyStyle={{ gap: 16 }}
      error={error} isDirty={dirty} onSave={canApply ? () => submit(onClose).then((close) => { if (close) close(); }, () => {}) : undefined} saveText="Fill Schedule"
      confirmText="The choices you made here are not on the schedule yet. Closing now will discard them."
      footer={(exit) => (
        <>
          <button type="button" className="secondary-btn" onClick={exit}>Cancel</button>
          <LoadingButton onClick={() => submit(exit)} busyLabel="Filling…" doneLabel="Filled" disabled={!canApply}>Fill Schedule</LoadingButton>
        </>
      )}>
      <div style={ROW}>
        <label style={FIELD}>
          <div style={LBL}>Apply To</div>
          <select className="form-input" value={groupId} onChange={(e) => setGroupId(e.target.value)} style={INPUT} aria-label="Apply to">
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.members?.length || 0})</option>)}
            <option value="">Everyone in view ({allEmails.length})</option>
          </select>
        </label>
        <label style={FIELD}>
          <div style={LBL}>Shift</div>
          <select className="form-input" value={shiftId} onChange={(e) => pickShift(e.target.value)} style={INPUT} aria-label="Shift">
            <option value={USUAL}>Each Person&apos;s Usual Hours</option>
            {shifts.map((s) => <option key={s.id} value={s.id}>{typeChoiceText(s, groups)}</option>)}
          </select>
        </label>
      </div>
      <div style={ROW}>
        <label style={FIELD}><div style={LBL}>From</div><DateField value={from} onChange={(v) => setFrom(v || '')} placeholder="MM/DD/YYYY" title="From" style={DATE_BOX} /></label>
        <label style={FIELD}><div style={LBL}>To</div><DateField value={to} onChange={(v) => setTo(v || '')} placeholder="MM/DD/YYYY" title="To" style={DATE_BOX} /></label>
      </div>
      {usual ? (
        <div style={HELP}>Each person on the days their usual hours cover.</div>
      ) : (
        <div>
          <div style={LBL}>Days of Week</div>
          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
            {DOW.map(([label, n]) => {
              const on = dows.includes(n);
              return (
                <button key={n} type="button" onClick={() => toggle(n)} aria-pressed={on}
                  style={{ fontSize: FS.label, fontWeight: 700, padding: '6px 11px', borderRadius: 8, cursor: 'pointer', fontFamily: 'inherit',
                    border: `1px solid ${on ? 'var(--wk-brand)' : 'var(--line)'}`, background: on ? 'var(--wk-brand-tint)' : 'transparent', color: on ? 'var(--wk-brand-ink)' : 'var(--muted)' }}>{label}</button>
              );
            })}
          </div>
        </div>
      )}
      <div style={CHECKS}>
        <label style={CHECK}><input type="checkbox" checked={skipOff} onChange={(e) => setSkipOff(e.target.checked)} /> Skip days a person has approved time off</label>
        <label style={CHECK}><input type="checkbox" checked={skipHol} onChange={(e) => setSkipHol(e.target.checked)} /> Skip each person&apos;s company holidays</label>
        <label style={CHECK}><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> Replace shifts that are already there (otherwise keep them)</label>
      </div>
      <div data-fill-summary="" style={{ ...HELP, borderTop: '1px solid var(--line)', paddingTop: 12 }}>
        {usual ? (
          <>
            {withUsual.length} {withUsual.length === 1 ? 'person gets' : 'people get'} their usual hours.
            {noUsual.length > 0 && <div style={{ color: 'hsl(var(--color-orange))' }}>No usual hours set for {names(noUsual)} - pick a shift type above, or set their usual hours from the ⋯ beside their name.</div>}
          </>
        ) : (
          <>{targets.length} {targets.length === 1 ? 'person' : 'people'} · {preset ? `${formatHHMM(preset.start)} - ${formatHHMM(preset.end)}` : 'shift type'} · {dows.length} day{dows.length !== 1 ? 's' : ''} a week</>
        )}
      </div>
    </PlannerSheet>
  );
}
