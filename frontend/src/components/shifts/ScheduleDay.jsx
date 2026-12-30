// Day view (Oct 2026): a timeline of who works when. Bars sit on a 24-hour
// track; an overnight shift runs to the right edge. The header carries the
// day's headcount and hours and each person their hours. A bar says only
// "8:30a - 5:30p" and the label; the lunch and the state are its title.
// Click a bar to edit it, an empty track to add a shift - or, with a shift
// copied, to PASTE it there.
import { StickyNote, Users, CalendarRange } from 'lucide-react';
import WeatherChip from './WeatherChip';
import { formatHHMM } from '../../lib/datetime';
import { TimeOffBlock, HolidayBlock } from './ShiftBlock';
import { nowLineFor, useMinuteNow, plannerToday } from './nowLine';
import { PersonCell } from './WeekGrid';
import { toMin, durMin, fmtHrs, paidMinutes, counts, shiftState, shiftTimeText, shiftShortText, alpha, DEFAULT_SHIFT_COLOR, OPEN_SHIFT_COLOR, unpaidLabel, typeNameOnBlock } from './shiftLib';

const HOURS = [0, 3, 6, 9, 12, 15, 18, 21];
const GRID = { display: 'grid', gridTemplateColumns: '180px minmax(560px, 1fr)' };
const STICKY_LEFT = { position: 'sticky', left: 0, zIndex: 2, background: 'var(--card)', borderRight: '1px solid var(--line)' };
// On today, the hour header keeps a row of its own under the hour words for
// the "2:14 PM" label, so the two never overlap however short the row is.
export const NOW_ROW = 20;

// `blockClass(shift)` (12/29/2026, as WeekGrid takes it): the motion class of
// a bar - a new one pops in, a removed draft shrinks out - so the Day view
// moves the way the Week view does.
export default function ScheduleDay({ date, sections, shifts, openCells, notes, weather = {}, canManage, offOn, holOn, copied, prefs, rowEditable, shiftEditable, dragId, on, single = false,
  dragProps = () => ({}), dropProps = () => ({}), dropStyle = () => ({}), clickable = (fn) => fn, teamZone = '', blockClass = null, teamNameOf = null }) {
  // The now line (live accent, 11/02/2026): on this day's 24-hour track at
  // the team zone's current time, only while the day is today there.
  const now = useMinuteNow(plannerToday(teamZone) === date);
  const nowAt = nowLineFor(date, teamZone, now);
  const nowLeft = nowAt ? `${nowAt.frac * 100}%` : null;
  const byEmail = {};
  shifts.forEach((s) => { if (s.date === date && s.email) (byEmail[s.email] ||= []).push(s); });
  const people = new Set(Object.keys(byEmail).filter((e) => byEmail[e].some(counts)));
  // People only, like the Week total; the Open Shifts rows say their own counts.
  const dayMin = shifts.filter((s) => s.date === date && s.email && counts(s)).reduce((a, s) => a + paidMinutes(s), 0);
  // What a bar says after its time, as a Week block does (12/29/2026: a bar
  // read "GSV · GSV", or a type name that only repeated the team and its
  // hours): the type's name only when it says more than its team and hours
  // (shiftLib.typeNameOnBlock - the shift's own team and the row it sits in),
  // then the shift's own label unless it is that same word. The hover title
  // keeps everything. `teamNameOf(groupId)` names a team that is not a row here.
  const rowTeams = Object.fromEntries(sections.filter((g) => g.isGroup && g.id).map((g) => [g.id, g.name]));
  const teamNames = (s, groupId) => [...new Set([s.groupId ? (teamNameOf?.(s.groupId) || rowTeams[s.groupId]) : '', rowTeams[groupId]].filter(Boolean))];
  const same = (x, y) => String(x || '').trim().toLowerCase() === String(y || '').trim().toLowerCase();
  const bar = (s, email, groupId = '') => {
    const typeName = s.shiftName || '';
    const shownType = typeNameOnBlock(typeName, teamNames(s, groupId));
    const shownLabel = s.label && !same(s.label, typeName) && !same(s.label, shownType) ? s.label : '';
    const a = toMin(s.start);
    const w = Math.min(durMin(s.start, s.end), 1440 - a);
    const st = shiftState(s);
    const color = s.color || (email ? DEFAULT_SHIFT_COLOR : OPEN_SHIFT_COLOR);
    const unpaid = unpaidLabel(s);
    return (
      <button key={s.id} type="button" data-shift={s.id} className={blockClass?.(s) || undefined} onClick={clickable((e) => { e.stopPropagation(); on.openShift(e, s, email, date); })}
        title={[`${shiftTimeText(s)}${typeName ? ` · ${typeName}` : s.code ? ` · ${s.code}` : ''}`, same(s.label, typeName) ? '' : s.label, st.title, unpaid, s.note, ...(s.conflicts || [])].filter(Boolean).join('\n')}
        {...dragProps(s)} onContextMenu={(e) => on.menu(e, { email, date, groupId: s.groupId || '', shift: s })}
        onPointerDown={(e) => { dragProps(s).onPointerDown?.(e); on.longPress(e, { email, date, groupId: s.groupId || '', shift: s }); }}
        aria-label={`${email ? 'Shift' : 'Open shift'} ${shiftTimeText(s)}${st.tag ? `, ${st.tag}` : ''}`}
        style={{ position: 'absolute', top: 6, bottom: 6, left: `${(a / 1440) * 100}%`, width: `${(w / 1440) * 100}%`, minWidth: 30,
          background: alpha(color, 0.12), border: `1px ${s.published === false && !s.hasChanges ? 'dashed' : 'solid'} ${s.published === false && !s.hasChanges ? color : 'transparent'}`, borderRadius: 6,
          fontSize: 11, fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', cursor: shiftEditable(s) ? 'grab' : 'pointer',
          padding: '0 6px', textAlign: 'left', fontFamily: 'inherit', opacity: dragId === s.id ? 0.4 : s.pendingDelete ? 0.55 : 1, textDecoration: s.pendingDelete ? 'line-through' : 'none' }}>
        {shiftShortText(s)}{shownType ? <span data-type-name="" style={{ color, marginLeft: 5, fontSize: '0.9em', fontWeight: 800 }}>{shownType}</span> : null}{shownLabel ? ` · ${shownLabel}` : ''}{email ? '' : ` · ${s.openSlots || 1} open`}
      </button>
    );
  };
  const track = (email, groupId, items, extra) => {
    const editable = rowEditable(email);
    return (
      <div onClick={clickable(() => { if (!editable) return; if (copied) on.paste(email, date, groupId); else on.add(email, date, groupId); })}
        {...dropProps(email, date)} onContextMenu={(e) => on.menu(e, { email, date, groupId, shift: null })}
        onPointerDown={(e) => on.longPress(e, { email, date, groupId, shift: null })}
        title={editable ? (copied ? 'Paste the copied shift here' : 'Add a shift') : undefined}
        style={{ ...dropStyle(email, date), position: 'relative', height: 60, borderLeft: '1px solid var(--line)', cursor: editable ? 'pointer' : 'default',
          backgroundImage: 'repeating-linear-gradient(to right, transparent 0, transparent calc(12.5% - 1px), var(--line) calc(12.5% - 1px), var(--line) 12.5%)' }}>
        {extra}
        {items.map((s) => bar(s, email, groupId))}
        {nowLeft && <span className="nx-now-line" data-now-line="" style={{ left: nowLeft }} aria-hidden="true" />}
      </div>
    );
  };
  const openRow = (g) => {
    const gid = g.id || '';
    const items = openCells[`${gid}|${date}`] || [];
    return (
      <div key={`open-${gid}`} style={{ ...GRID, borderBottom: '1px solid var(--line)', background: 'hsla(var(--color-green),0.03)' }}>
        <div style={{ ...STICKY_LEFT, padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 8 }}>
          <CalendarRange size={13} color="var(--muted)" /><span style={{ fontSize: 13, fontWeight: 800 }}>Open Shifts</span>
          <span style={{ fontSize: 11, color: 'var(--muted)' }}>{items.filter(counts).reduce((a, s) => a + (s.openSlots || 1), 0)} open</span>
        </div>
        {track('', gid, items)}
      </div>
    );
  };
  return (
    <div style={{ overflow: 'auto', border: '1px solid var(--line)', borderRadius: 12, background: 'var(--card)', userSelect: 'none' }} onDragStart={(e) => e.preventDefault()}>
      <div style={{ minWidth: 800 }}>
        <div style={{ ...GRID, background: 'var(--bg)', borderBottom: '1px solid var(--line)', position: 'sticky', top: 0, zIndex: 3 }}>
          <div style={{ ...STICKY_LEFT, zIndex: 4, background: 'var(--bg)', padding: '8px 12px' }}>
            {/* One quiet line, as it reads: "6 people · 51:00 Hrs" - it was an uppercase eyebrow (12/29/2026). */}
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Users size={12} /> {people.size} {people.size === 1 ? 'person' : 'people'} · {fmtHrs(dayMin)}
              <WeatherChip w={weather[date]} size={12} onClick={on?.weather && weather[date] ? () => on.weather(date) : null} />
            </div>
            {(notes[date] || canManage) && (
              <div className="sched-hdr" style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 3, fontWeight: 600, minWidth: 0 }}>
                {notes[date]
                  ? <button type="button" onClick={() => canManage && on.noteEdit(date)} aria-label="Edit the day note" title={notes[date]} disabled={!canManage}
                    style={{ border: 'none', background: 'none', cursor: canManage ? 'pointer' : 'default', padding: 0, display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0, fontFamily: 'inherit', fontSize: 11, fontWeight: 600, color: 'hsl(var(--color-orange))' }}>
                    <StickyNote size={10} style={{ flexShrink: 0 }} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{notes[date]}</span>
                  </button>
                  : <button type="button" className="hdr-tools" onClick={() => on.noteEdit(date)} aria-label="Add a day note" title="Add a day note"
                    style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', padding: 0, display: 'inline-flex', opacity: 0 }}><StickyNote size={11} /></button>}
              </div>
            )}
          </div>
          <div data-hour-head="" style={{ position: 'relative', display: 'grid', gridTemplateColumns: 'repeat(8, 1fr)', alignContent: 'start', borderLeft: '1px solid var(--line)', paddingBottom: nowAt ? NOW_ROW : 0 }}>
            {HOURS.map((h) => <div key={h} style={{ padding: '8px 4px', fontSize: 11, color: 'var(--muted)', fontWeight: 700 }}>{formatHHMM(`${String(h).padStart(2, '0')}:00`).replace(':00', '')}</div>)}
            {nowAt && (
              <span className="nx-now-label" data-now-label="" style={{ left: `clamp(32px, ${nowLeft}, calc(100% - 32px))` }}>
                <span className="dk-sr-only">Now </span>{nowAt.label}
              </span>
            )}
          </div>
        </div>
        {openCells.__ungrouped && prefs.open !== false && openRow({ id: '' })}
        {sections.map((g, gi) => (
          <div key={g.id || gi}>
            {!single && (
              <div style={{ padding: '6px 12px', fontSize: 13, fontWeight: 800, background: 'var(--bg)', borderBottom: '1px solid var(--line)', position: 'sticky', left: 0 }}>
                {g.name} <span style={{ color: 'var(--muted)', fontWeight: 600 }}>· {g.members.length} {g.members.length === 1 ? 'person' : 'people'}</span>
              </div>
            )}
            {g.isGroup && prefs.open !== false && (g.openShifts || (openCells[`${g.id || ''}|${date}`] || []).length > 0) && openRow(g)}
            {g.members.map((emp) => {
              const off = offOn(emp.email, date);
              const hol = holOn(emp.email, date);
              const items = byEmail[emp.email] || [];
              const min = items.filter(counts).reduce((a, s) => a + paidMinutes(s), 0);
              const extra = (off.length || hol) ? (
                <div style={{ position: 'absolute', top: 4, right: 6, display: 'flex', gap: 4, zIndex: 1, maxWidth: '45%' }}>
                  {hol && <HolidayBlock holiday={hol} compact style={{ marginBottom: 0 }} />}
                  {off.map((t, i) => <TimeOffBlock key={t.id || i} off={t} compact style={{ marginBottom: 0 }} />)}
                </div>
              ) : null;
              return (
                <div key={emp.email} style={{ ...GRID, borderBottom: '1px solid var(--line)' }}>
                  <PersonCell emp={{ ...emp, availability: [] }} hrs={min} photos={prefs.photos !== false} style={STICKY_LEFT} />
                  {track(emp.email, g.id || '', items, extra)}
                </div>
              );
            })}
          </div>
        ))}
        {sections.length === 0 && <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--muted)' }}>Nobody matches the filter.</div>}
      </div>
    </div>
  );
}
