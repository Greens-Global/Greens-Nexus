// The week grid engine (redesigned from scratch 10/02 - "wtf is this
// alignment", the owner on the production screen). ONE CSS grid holds the
// whole week: a 200px person column and one column per day, explicit rows,
// and every cell of every row placed in that same grid, so all the cells of
// a row are the same height by construction and every block sits at the top
// of its cell. Rows are `display: contents` wrappers - they carry the ARIA
// row and the data-* hooks, never a box of their own.
//
// - Today is one background token on each cell of its column; weekend
//   columns a faint gray. The header row and the person column are sticky.
// - Empty cells are empty. A person's usual hours are one muted line under
//   their name, never a hint in the cells.
// - Time off across consecutive days is ONE pill spanning those columns
//   ("Vacation · Mon 28 - Thu 1"), clipped at the week edge with a chevron;
//   a requested one is dashed. A partial day stays in its cell beside the
//   shift ("2:00p - 4:00p Medical").
// - Groups with no shifts in view start collapsed (the container remembers
//   the choice per user); the Open Shifts row shows only when the group has
//   open shifts, or slim (36px) for a manager.
//
// Used by the manager Schedule (ShiftSchedule.jsx, week and two weeks) and
// the My Shifts group grid (TeamShiftGrid.jsx). Everything it does goes
// through `on`; without `on` the grid is read-only.
import { Fragment } from 'react';
import { Plus, AlertTriangle, Lock, ChevronDown, ChevronRight, ChevronLeft, CalendarRange, CalendarDays, StickyNote, MoreHorizontal, CircleCheck, Circle } from 'lucide-react';
import WeatherChip from './WeatherChip';
import { formatDate, formatMonthDay } from '../../lib/datetime';
import { Avatar } from '../ShiftScheduleExtras';
import { TeamMenu } from '../ShiftTeams';
import { timeOffLabel, availText } from '../shiftScheduleLib';
import { ShiftBlock, TimeOffBlock, HolidayBlock } from './ShiftBlock';
import { isoDate, dayShort, fmtHrs, planMinutes, counts, isAllDayOff, isApprovedOff, dayFullyOff, shiftShortText, parseIso, sectionKey, actualFor, cancelProps } from './shiftLib';
import { TODAY_CELL, TODAY_HEAD, TODAY_INK, plannerToday } from './nowLine';

export const PERSON_W = 200;
const ROW_MIN = 52;
const SLIM = 36;
const PILL_H = 22;
const PILL_GAP = 4;
const PAD = 6;
// The two column tokens. Today wins over a weekend. Today is the live accent
// (Neil, 11/02/2026, shifts/nowLine.js): a faint wash down the column, the
// tint + a 2px underline on its header.
export const TODAY_BG = TODAY_CELL;
export const WEEKEND_BG = 'rgba(100,116,139,0.045)';
// A person's day of approved full-day leave (Pranshu, 11/12/2026: "grey out
// the days if that employee is off" - easier to read than the pill alone).
// Pending, partial-day and cancelled leave keep the normal cell.
export const OFF_DAY_BG = 'rgba(100,116,139,0.16)';
const ROSE_BG = 'hsla(var(--color-red),0.08)';
const ROSE_LINE = 'hsla(var(--color-red),0.32)';
const ROSE_INK = 'hsl(var(--color-red))';
const LINE = '1px solid var(--line)';
const ELLIPSIS = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const DAY_LONG = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const TOOL_BTN = { width: 22, height: 22, display: 'flex', alignItems: 'center', justifyContent: 'center', border: LINE,
  borderRadius: 6, background: 'var(--card)', color: 'var(--muted)', cursor: 'pointer', padding: 0 };
const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;
const colBg = (d, today) => { const ds = isoDate(d); return ds === today ? TODAY_BG : isWeekend(d) ? WEEKEND_BG : undefined; };
// An opaque background for sticky header cells: the column tint over the card.
const solid = (tint) => (tint ? `linear-gradient(${tint}, ${tint}), var(--card)` : 'var(--card)');

// The keyboard, like Excel (Neil and Charmi, Oct 28 2026; all of it reachable
// without a mouse, 12/29/2026). The arrow keys move the selection: onto a
// day's shift when the day has one (Down and Up step through a day's shifts
// before they leave it), else onto the empty day. Enter or F2 opens the
// selected shift; on an empty day Enter adds as a double-click does and F2
// opens the editor. Delete or Backspace removes the selected SHIFT, one a
// press: never a day's shift while only the day is selected, and never again
// from a key held down. The day takes the focus once its shift goes, so a
// second tap would otherwise remove a shift nobody picked (review, 12/29/2026).
export function gridKeys(e, on) {
  const t = e.target;
  const block = t.closest?.('[data-shift]');
  const cell = t.closest?.('[data-cell]');
  if (!cell || !on) return;
  const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
  const grid = e.currentTarget;
  const go = (nr, nc, last = false) => {
    const el = grid.querySelector(`[data-cell][data-r="${nr}"][data-c="${nc}"]`);
    if (!el) return;
    e.preventDefault();
    const blocks = [...el.querySelectorAll('[data-shift]')];
    if (blocks.length) land(blocks[last ? blocks.length - 1 : 0], el); else el.focus();
  };
  // The selection goes with the focus: a shift the keys land on is selected
  // (a click selects it itself; a day selects itself when it takes the focus).
  const land = (el, inCell) => { el.focus(); on.selectShiftAt?.(el.dataset.shift, inCell.dataset.cell); };
  // Down and Up inside a day with several shifts.
  const beside = (step) => {
    if (!block) return false;
    const blocks = [...cell.querySelectorAll('[data-shift]')];
    const next = blocks[blocks.indexOf(block) + step];
    if (!next) return false;
    e.preventDefault(); land(next, cell);
    return true;
  };
  const mods = e.ctrlKey || e.metaKey || e.altKey;
  // Enter, F2 and Delete pressed on something of its own inside the day (a
  // time-off bar's Cancel) are that thing's keys, not the day's.
  const own = !block && t !== cell;
  if (e.key === 'ArrowRight') go(r, c + 1);
  else if (e.key === 'ArrowLeft') go(r, c - 1);
  else if (e.key === 'ArrowDown') { if (!beside(1)) go(r + 1, c); }
  else if (e.key === 'ArrowUp') { if (!beside(-1)) go(r - 1, c, true); }
  else if ((e.key === 'Enter' || e.key === 'F2') && !block && !own && !mods) { e.preventDefault(); on.enterCell(cell.dataset.cell, { groupId: cell.dataset.group || '', editor: e.key === 'F2' }); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && !own && !mods) {
    if (!block) return;
    e.preventDefault();
    if (e.repeat) return;
    // The block is about to go: the day keeps the focus, so the arrows go on from here.
    cell.focus({ preventScroll: true });
    on.deleteKey(block.dataset.shift);
  }
  else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    const box = (block || cell).getBoundingClientRect();
    e.preventDefault();
    on.menuAt({ x: box.left + 12, y: box.top + 12, cell: cell.dataset.cell, shift: block?.dataset.shift });
  }
}

// The person cell: 32px photo, the name bold with "You" after it for the
// signed-in person (and a 3px brand bar on the left - never a row tint),
// "9 Hrs" muted ("48 Hrs · over 40" in amber), and their usual hours as one
// muted line. Day view uses it too.
// `confirm` (Phase 3a): 'all' = every schedule shared in view is confirmed
// (a 12px green check after the name), 'some' = one is not yet (a hollow
// mark), null = no share in view asked them - nothing.
// `prefs` (Phase 3b): the person's preferred / most hours a week - one tiny
// muted line, "prefers 24h · max 30h", only when they set one. The grid's
// availability list carries them as its last row, `{kind: 'prefs', ...}`
// (routers/timeclock.py `_availability`); `emp.prefs` and a `{days, dates,
// prefs}` payload are read too.
const hoursPrefsText = (emp) => {
  const list = Array.isArray(emp.availability) ? emp.availability : null;
  const p = emp.prefs || list?.find((a) => a?.kind === 'prefs') || (emp.availability && !list ? emp.availability.prefs : null) || null;
  const bits = [];
  if (Number(p?.preferredHoursWeek) > 0) bits.push(`prefers ${Number(p.preferredHoursWeek)}h`);
  if (Number(p?.maxHoursWeek) > 0) bits.push(`max ${Number(p.maxHoursWeek)}h`);
  return bits.join(' · ');
};
// `onNow`: true (on shift), or a live clock state 'working' / 'break' (the
// dot turns orange on a break). `extra`: an optional line under the name.
export function PersonCell({ emp, isMe = false, hrs, over = [], viewOnly = false, photos = true, onNow = false, usual = null, confirm = null, extra = null, tools, style, ...rest }) {
  const workDays = (() => { const d = String(usual?.days || '').split(',').map(Number).filter((n) => n >= 1 && n <= 7).map((n) => n - 1); return d.length ? d : [0, 1, 2, 3, 4]; })();
  const availRows = (Array.isArray(emp.availability) ? emp.availability : emp.availability?.days || []).filter((a) => a && a.kind !== 'prefs' && a.weekday !== undefined && a.weekday !== null && !a.date
    && workDays.includes(Number(a.weekday)) && (a.kind === 'unavailable' || (a.start && a.end && usual?.start && usual?.end ? (a.start > usual.start || a.end < usual.end) : a.kind !== 'available' || !!(a.start || a.end))));
  const limited = availRows.length > 0;
  const prefsText = hoursPrefsText(emp);
  return (
    <div {...rest} className="sched-person"
      style={{ padding: `${PAD + 2}px ${tools ? 30 : 10}px ${PAD}px 14px`, display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0, position: 'relative', ...style }}>
      {photos && (
        <span style={{ position: 'relative', flexShrink: 0, display: 'flex' }}>
          <Avatar name={emp.name} photoUrl={emp.photoUrl} size={32} />
          {onNow && <span data-on-dot={onNow === true ? 'shift' : onNow} title={onNow === 'break' ? 'On break now' : onNow === 'working' ? 'Working now' : 'On shift now'} style={{ position: 'absolute', right: -1, bottom: -1, width: 10, height: 10, borderRadius: '50%', background: onNow === 'break' ? 'hsl(var(--color-orange-solid))' : 'hsl(var(--color-green-solid))', border: '2px solid var(--card)' }} />}
        </span>
      )}
      <span style={{ minWidth: 0, flex: 1, lineHeight: 1.35 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', ...ELLIPSIS }}>{emp.name}</span>
          {confirm === 'all' && <span data-confirm="all" title="Confirmed the shared schedule" aria-label="Confirmed the shared schedule" style={{ display: 'inline-flex', color: 'hsl(var(--color-green))', flexShrink: 0, alignSelf: 'center' }}><CircleCheck size={12} /></span>}
          {confirm === 'some' && <span data-confirm="some" title="Has not confirmed the shared schedule yet" aria-label="Has not confirmed the shared schedule yet" style={{ display: 'inline-flex', color: 'var(--muted)', flexShrink: 0, alignSelf: 'center' }}><Circle size={12} /></span>}
          {isMe && <span style={{ fontWeight: 600, color: 'var(--wk-brand-ink)', fontSize: 12, flexShrink: 0 }}>You</span>}
        </div>
        {extra && <div style={{ margin: '2px 0' }}>{extra}</div>}
        {hrs !== null && <div style={{ fontSize: 12, color: over.length ? 'hsl(var(--color-orange))' : 'var(--muted)', fontWeight: over.length ? 700 : 500, display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}
          title={over.length ? `Over 40 scheduled hours in a week (${over.map(fmtHrs).join(', ')})` : 'Paid hours this week'}>
          {over.length > 0 && <AlertTriangle size={11} aria-label="Over 40 hours" />}
          {fmtHrs(hrs)}{over.length > 0 && ' · over 40'}
          {viewOnly && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, marginLeft: 4 }}><Lock size={10} /> View Only</span>}
        </div>}
        {prefsText && (
          <div data-hours-prefs title="Their preferred and most hours a week (My Availability). A guide, never a block." style={{ fontSize: 11, color: 'var(--muted)', ...ELLIPSIS }}>{prefsText}</div>
        )}
        {usual && (
          <div title="Their usual hours (shift type). Fill Automatically places them." style={{ fontSize: 11, color: 'var(--muted)', ...ELLIPSIS }}>
            Usual {shiftShortText(usual)}
          </div>
        )}
        {limited && (
          <div data-limited="" title={`Not fully available on a day they usually work: ${availText(availRows)}. Set in their My Availability; it never blocks a shift.`} style={{ fontSize: 11, color: 'hsl(var(--color-orange))', fontWeight: 600, ...ELLIPSIS }}>Limited Availability</div>
        )}
      </span>
      {tools && <span style={{ position: 'absolute', right: 6, top: PAD + 2, display: 'inline-flex' }}>{tools}</span>}
    </div>
  );
}

// A day header: "Mon 28" bold (the month said once, where the view enters
// it), "8 Shifts · 65 Hrs" muted under it, a note icon whose text is the hover.
export function DayHeader({ d, stats, isToday, isHol, note, weather = null, onWeather = null, canManage, compact, coarse, onOpen, onNote, coverage = null, style, ...rest }) {
  const ds = isoDate(d);
  const month = (d.getDate() === 1 || stats?.first) ? formatMonthDay(d).replace(/ \d+$/, '') : '';
  const noteIcon = note ? (
    canManage && onNote ? (
      <button type="button" onClick={onNote} aria-label={`Edit the note for ${formatDate(ds)}`} title={note}
        style={{ border: 'none', background: 'none', cursor: 'pointer', padding: 0, display: 'inline-flex', color: 'hsl(var(--color-orange))', flexShrink: 0 }}>
        <StickyNote size={13} /><span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>{note}</span>
      </button>
    ) : (
      <span title={note} aria-label={`Note: ${note}`} style={{ display: 'inline-flex', color: 'hsl(var(--color-orange))', flexShrink: 0 }}><StickyNote size={13} /></span>
    )
  ) : canManage && onNote && !compact ? (
    <button type="button" className="hdr-tools" onClick={onNote} aria-label={`Add a note for ${formatDate(ds)}`} title="Add a day note"
      style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', padding: 0, display: 'inline-flex', opacity: coarse ? 1 : 0, flexShrink: 0 }}>
      <StickyNote size={13} />
    </button>
  ) : null;
  return (
    <div {...rest} role="columnheader" className="sched-hdr" aria-current={isToday ? 'date' : undefined}
      style={{ padding: compact ? '8px 5px' : '9px 10px', borderLeft: LINE, borderBottom: LINE, minWidth: 0, ...style, ...(isToday ? TODAY_HEAD : null) }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
        <button type="button" onClick={onOpen} disabled={!onOpen} aria-label={`Open ${formatDate(ds)}`} title={onOpen ? 'Open this day' : undefined}
          style={{ border: 'none', background: 'none', padding: 0, cursor: onOpen ? 'pointer' : 'default', fontFamily: 'inherit', minWidth: 0, display: 'inline-flex', alignItems: 'baseline', gap: 4,
            fontSize: compact ? 12 : 13, fontWeight: 700, color: isToday ? TODAY_INK : 'var(--ink)', lineHeight: 1.3, whiteSpace: 'nowrap' }}>
          {compact ? d.getDate() : dayShort(d)}
          {month && !compact && <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}>{month}</span>}
        </button>
        {isHol && !compact && <span title={typeof isHol === 'string' ? isHol : 'Holiday'} style={{ fontSize: 11, fontWeight: 700, color: 'hsl(var(--color-blue))', ...ELLIPSIS }}>{typeof isHol === 'string' ? isHol : 'Holiday'}</span>}
        <span style={{ flex: 1 }} />
        <WeatherChip w={weather} compact={compact} onClick={onWeather} />
        {noteIcon}
      </div>
      {stats && (
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 1, ...ELLIPSIS }}
          title={`${stats.shifts} shift${stats.shifts === 1 ? '' : 's'} · ${stats.people} ${stats.people === 1 ? 'person' : 'people'}${stats.min === undefined ? '' : ` · ${fmtHrs(stats.min)}`}`}>
          {/* Labeled (11/05/2026: a bare "0" sat under every day); a day with no
              shifts says nothing, the space kept so the headers line up. */}
          {compact ? (stats.shifts || '') : !stats.shifts ? ' '
            : `${stats.shifts} ${stats.shifts === 1 ? 'Shift' : 'Shifts'}${stats.min === undefined ? '' : ` · ${fmtHrs(stats.min)}`}`}
        </div>
      )}
      {coverage && <div style={{ marginTop: 6 }}>{coverage}</div>}
    </div>
  );
}

// The pills of a person's all-day time off this view: one per entry and run
// of consecutive columns, each on a lane so two never overlap.
export function timeOffSpans(days, offOn, email) {
  const byKey = new Map();
  const partial = {};
  days.forEach((d, c) => {
    const ds = isoDate(d);
    offOn(email, ds).forEach((t) => {
      if (!isAllDayOff(t)) { (partial[ds] ||= []).push(t); return; }
      const k = t.id || `${t.startDate}|${t.endDate}|${t.type}|${t.status}`;
      if (!byKey.has(k)) byKey.set(k, { t, cols: [] });
      byKey.get(k).cols.push(c);
    });
  });
  const spans = [];
  byKey.forEach(({ t, cols }) => {
    let run = [cols[0]];
    const flush = () => spans.push({ t, c0: run[0], n: run.length });
    for (let i = 1; i < cols.length; i += 1) {
      if (cols[i] === run[run.length - 1] + 1) run.push(cols[i]);
      else { flush(); run = [cols[i]]; }
    }
    flush();
  });
  spans.sort((a, b) => a.c0 - b.c0 || b.n - a.n);
  const laneEnd = [];
  spans.forEach((s) => {
    let lane = laneEnd.findIndex((end) => end < s.c0);
    if (lane < 0) { lane = laneEnd.length; laneEnd.push(0); }
    laneEnd[lane] = s.c0 + s.n - 1;
    s.lane = lane;
  });
  const lanesAt = days.map((_, c) => spans.reduce((m, s) => (c >= s.c0 && c < s.c0 + s.n ? Math.max(m, s.lane + 1) : m), 0));
  return { spans, partial, lanesAt };
}

// "Vacation · Mon 28 - Thu 1" - the short type and the whole range, said
// once across the days it covers.
// `onCancel` (11/11/2026): a manager's click on an approved leave cancels it
// (ShiftSchedule's cancelOff - hold to confirm, then offer the usual shift).
export function TimeOffPill({ t, days, c0, n, lane, row, compact = false, onCancel = null }) {
  const approved = isApprovedOff(t);
  const type = t.confidential ? 'Time Off' : (t.type ? timeOffLabel(t.type) : 'Time Off');
  const multi = t.startDate && t.endDate && t.startDate !== t.endDate;
  const range = multi ? `${dayShort(parseIso(t.startDate))} - ${dayShort(parseIso(t.endDate))}` : '';
  const first = isoDate(days[c0]);
  const last = isoDate(days[c0 + n - 1]);
  const before = !!t.startDate && t.startDate < first;
  const after = !!t.endDate && t.endDate > last;
  const fullRange = multi ? `${formatDate(t.startDate)} - ${formatDate(t.endDate)}` : formatDate(t.startDate || first);
  const title = [type, approved ? 'Approved' : 'Requested', fullRange, !t.confidential ? t.note : '', onCancel ? 'Click to cancel this time off' : ''].filter(Boolean).join('\n');
  return (
    <div data-timeoff={t.id || undefined} className="sched-span" title={title} aria-label={`${approved ? '' : 'Requested '}${type}, ${fullRange}`}
      {...cancelProps(onCancel, `${type}, ${fullRange}`)}
      style={{ cursor: onCancel ? 'pointer' : undefined, gridRow: row, gridColumn: `${c0 + 2} / span ${n}`, alignSelf: 'start', margin: `${PAD + lane * (PILL_H + PILL_GAP)}px ${PAD}px 0`, height: PILL_H, zIndex: 1,
        boxSizing: 'border-box', minWidth: 0, display: 'flex', alignItems: 'center', gap: 4, padding: compact ? '0 4px' : '0 8px', borderRadius: 6,
        background: ROSE_BG, border: `1px ${approved ? 'solid' : 'dashed'} ${ROSE_LINE}`, color: ROSE_INK, fontSize: compact ? 11 : 12, fontWeight: 700 }}>
      {before && <ChevronLeft size={12} aria-label="Continues from last week" style={{ flexShrink: 0, marginLeft: -2 }} />}
      <span style={{ ...ELLIPSIS, minWidth: 0 }}>{type}{range && !compact ? <span style={{ fontWeight: 500 }}> · {range}</span> : null}</span>
      {t.confidential && <Lock size={10} aria-label="Confidential" style={{ flexShrink: 0 }} />}
      {after && <ChevronRight size={12} aria-label="Continues next week" style={{ flexShrink: 0, marginLeft: 'auto', marginRight: -2 }} />}
    </div>
  );
}

// Coverage (10/02): "3 of 4 on" and a thin bar per day - expected = people
// whose usual hours work that weekday and who are not off; on = people with
// a shift. Met reads muted green, one short amber, two or more red. A short
// day's chip points at the missing people's empty cells.
const COVER_TONE = { met: 'hsl(var(--color-green))', short1: 'hsl(var(--color-orange))', short2: 'hsl(var(--color-red))' };
export function CoverageChip({ c, compact = false, onShort }) {
  if (!c || c.tone === 'none') return <span aria-hidden="true" data-coverage="none" style={{ display: 'block', height: compact ? 14 : 18 }} />;
  const color = COVER_TONE[c.tone];
  const pct = c.expected ? Math.min(1, c.on / c.expected) : 1;
  const tip = [c.missing.length ? `Missing: ${c.missing.map((m) => m.name).join(', ')}` : c.expected ? 'Everyone expected is on' : 'Nobody is expected (no usual hours this day)',
    c.off.length ? `Off: ${c.off.map((m) => m.name).join(', ')}` : ''].filter(Boolean).join('\n');
  const short = c.short > 0 && !!onShort;
  return (
    <button type="button" data-coverage={c.tone} onClick={short ? (e) => { e.stopPropagation(); onShort(c); } : undefined} title={tip} disabled={!short}
      aria-label={`${c.expected ? `${c.on} of ${c.expected}` : c.on} on. ${tip.replace(/\n/g, '. ')}`}
      style={{ display: 'block', width: '100%', border: 'none', background: 'none', padding: 0, cursor: short ? 'pointer' : 'default', fontFamily: 'inherit', textAlign: 'left', minWidth: 0 }}>
      <span style={{ display: 'flex', alignItems: 'baseline', gap: 4, fontSize: compact ? 11 : 11, fontWeight: 700, color: c.tone === 'met' ? 'var(--muted)' : color, whiteSpace: 'nowrap', overflow: 'hidden' }}>
        {c.expected ? `${c.on} of ${c.expected}` : c.on}{!compact && <span style={{ fontWeight: 500 }}>on</span>}
      </span>
      <span aria-hidden="true" style={{ display: 'block', height: 3, borderRadius: 2, background: 'var(--line)', marginTop: 2, overflow: 'hidden' }}>
        <span style={{ display: 'block', height: '100%', width: '100%', transformOrigin: 'left', transform: `scaleX(${pct})`, background: c.tone === 'met' ? 'color-mix(in srgb, hsl(var(--color-green-solid)) 55%, transparent)' : color, borderRadius: 2 }} />
      </span>
    </button>
  );
}

export default function WeekGrid({ days, compact = false, sections, byCell, openCells, offOn, holOn = () => null, availOn = () => null, usualOf = () => null,
  notes = {}, weather = {}, holidayDates = new Set(), holidayNames = {}, me = '', prefs = {}, teamZone = '', canManage = false,
  rowEditable = () => false, empWeekMin, dayStats, weekMin, overWeeks = () => [], copied = null, dropKey = '', dragId = '',
  isCollapsed = () => false, on = null, dragProps = () => ({}), stretchProps = null, personDragProps = null, dropProps = () => ({}), dropStyle = () => ({}),
  hoverCell = () => ({}), hoverShift = () => ({}), clickable = (fn) => fn, onNowOf = () => false, blockChildren = null, selected = null,
  ariaRole = 'grid', ariaLabel = 'Schedule', notesRow = false, maxHeight = 'calc(100vh - 150px)',
  single = false, emptyNote = null, cornerTools = null, ghostOf = () => null, blockClass = () => '', motion = true, glowToday = false,
  personFill = null, usualCan = () => false, coverageOf = null, onCoverage = null, pulseCells = null,
  actualOf = null, adherence = null, confirmOf = null, nameExtra = null,
  // The name of a team by its id (12/29/2026): a block leaves its type's
  // name off when it only repeats the team it sits in and its hours.
  teamNameOf = null,
  // Hours are a manager's number (Pranshu, Oct 21 2026): someone reading their
  // team's schedule sees names, status and usual hours, never "0 Hrs" lines.
  showHours = canManage }) {
  const today = plannerToday(teamZone);   // the team zone's day (shifts/nowLine.js)
  const n = days.length;
  const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches;
  const cellRole = ariaRole === 'grid' ? 'gridcell' : 'cell';
  const rows = [];          // grid-template-rows, one entry per grid row
  const out = [];
  let line = 0;
  let kr = 0;               // keyboard row index across person and open rows
  const addRow = (size) => { rows.push(size); line += 1; return line; };

  const cellStyle = (row, c, d, extra) => ({ gridRow: row, gridColumn: c + 2, borderLeft: LINE, borderBottom: LINE, minWidth: 0, position: 'relative',
    background: colBg(d, today), padding: compact ? 3 : PAD, display: 'flex', flexDirection: 'column', gap: 4, ...extra });
  const stickyLeft = (row, extra) => ({ gridRow: row, gridColumn: 1, position: 'sticky', left: 0, zIndex: 2, background: 'var(--card)', borderRight: LINE, borderBottom: LINE, minWidth: 0, ...extra });

  // Actuals (Phase 1): the cell's clock result, for the shift it names (or
  // the only shift in the cell).
  // Stretch to copy (11/04/2026): a grip on each side edge of a shift the
  // viewer may change; pulling it across the days beside it copies the
  // shift into them (ShiftSchedule's beginStretch). Shown on hover only
  // (style.css "Stretch to copy"), never on a touch screen.
  const grips = (s) => {
    const sp = !coarse && on && stretchProps ? stretchProps(s) : null;
    if (!sp) return null;
    const stop = (e) => e.stopPropagation();
    return ['left', 'right'].map((side) => (
      <span key={side} className="sched-stretch" data-stretch={side} aria-hidden="true" title="Pull to copy this shift to the days beside it"
        onClick={stop} onDoubleClick={stop} onContextMenu={stop} {...sp(side)} />
    ));
  };
  const rowTeams = Object.fromEntries(sections.filter((g) => g.isGroup && g.id).map((g) => [g.id, g.name]));
  const teamNames = (s, groupId) => [...new Set([s.groupId ? (teamNameOf?.(s.groupId) || rowTeams[s.groupId]) : '', rowTeams[groupId]].filter(Boolean))];
  const block = (s, email, ds, groupId, sole = false) => (
    <ShiftBlock key={s.id} shift={s} open={!email} compact={compact} teamZone={teamZone} teamName={teamNames(s, groupId)} tabIndex={-1} dragging={dragId === s.id} className={blockClass(s)}
      selected={selected?.shiftId === s.id}
      showConflicts={prefs.conflicts !== false} style={{ marginBottom: 0 }} actual={actualOf && email ? actualFor(actualOf(email, ds), s, sole) : null} tapActual={coarse}
      {...(on ? {
        onOpen: (e) => on.openShift(e, s, email, ds),
        ...(on.selectShift ? { onSelect: (e) => { on.selectShift(s, email, ds); e.currentTarget.focus?.({ preventScroll: true }); } } : {}),
        dragProps: dragProps(s), ...hoverShift(s),
        onContextMenu: (e) => on.menu(e, { email, date: ds, groupId, shift: s }),
        onPointerDown: (e) => { dragProps(s).onPointerDown?.(e); on.longPress(e, { email, date: ds, groupId, shift: s }); },
      } : {})}>
      {blockChildren?.(s, { email, ds })}
      {grips(s)}
    </ShiftBlock>
  );

  // One day cell. `top` is the room kept for the time-off pills above it.
  const isSel = (key) => !!selected && !selected.shiftId && (selected.cells ? selected.cells.some((x) => x.key === key) : selected.key === key);
  const dayCell = (row, email, d, c, groupId, items, r, editable, inner = null, top = 0, offDay = false) => {
    const ds = isoDate(d);
    const ghost = !items.length && editable && on && email ? ghostOf(email, ds) : null;
    const handlers = on ? {
      // Excel-style (Oct 28 2026): a click selects the day, a double-click
      // (or Enter) adds to it; Shift+click still opens the editor at once.
      onClick: clickable((e) => {
        if (on.selectCell && (e.ctrlKey || e.metaKey)) { on.selectCell(email, ds, groupId, true); return; }
        if (on.selectCell && !(e.shiftKey && editable && !items.length)) { on.selectCell(email, ds, groupId); e.currentTarget.focus?.({ preventScroll: true }); return; }
        if (!items.length && editable) on.cellClick(email, ds, groupId, e);
      }),
      ...(on.selectCell ? { onDoubleClick: clickable((e) => { if (!items.length && editable) on.cellClick(email, ds, groupId, e); }) } : {}),
      ...dropProps(email, ds), ...(editable ? hoverCell(email, ds, groupId) : {}),
      ...(on.selectCell ? { onFocus: (e) => { hoverCell(email, ds, groupId).onFocus?.(e); if (e.target === e.currentTarget) on.selectCell(email, ds, groupId); } } : {}),
      // Ctrl/Cmd+click adds a day: keep focus (and the selection) where it is.
      ...(on.selectCell ? { onMouseDown: (e) => { if (e.ctrlKey || e.metaKey) e.preventDefault(); } } : {}),
      onContextMenu: (e) => on.menu(e, { email, date: ds, groupId, shift: null }),
      onPointerDown: (e) => on.longPress(e, { email, date: ds, groupId, shift: null }),
    } : {};
    return (
      <div key={ds} data-cell={`${email}|${ds}`} data-r={r} data-c={c} data-group={groupId || undefined} data-today={ds === today ? '' : undefined} tabIndex={on ? (r === 0 && c === 0 ? 0 : -1) : undefined} role={cellRole}
        title={ghost ? `Double-click to place ${shiftShortText(ghost)}${ghost.name ? ` ${ghost.name}` : ''} (their usual hours). Shift+click opens the editor.` : undefined}
        aria-label={`${email ? '' : 'Open shifts '}${formatDate(ds)}${offDay ? ', on approved time off' : ''}${items.length ? `, ${items.length} shift${items.length === 1 ? '' : 's'}` : ', empty'}`}
        data-off-day={offDay ? '' : undefined}
        className={`sched-cell${pulseCells?.has(`${email}|${ds}`) ? ' m-pulse-cell' : ''}`} {...handlers}
        data-selected={isSel(`${email}|${ds}`) ? '' : undefined}
        data-drop-on={dropKey === `${email}|${ds}` ? '' : undefined}
        style={cellStyle(row, c, d, { cursor: on && !items.length && editable ? 'pointer' : 'default', paddingTop: (compact ? 3 : PAD) + top,
          ...(offDay ? { background: OFF_DAY_BG } : {}),
          ...(isSel(`${email}|${ds}`) ? { outline: '2px solid var(--wk-brand)', outlineOffset: -2, zIndex: 1 } : {}),
          ...(on ? dropStyle(email, ds) : {}) })}>
        {inner}
        {items.map((s) => block(s, email, ds, groupId, items.length === 1))}
        {!items.length && editable && on && (ghost ? (
          <div className="sched-add" data-ghost="" aria-hidden="true" style={{ position: 'absolute', left: compact ? 3 : PAD, right: compact ? 3 : PAD, top: (compact ? 3 : PAD) + top, opacity: 0, pointerEvents: 'none' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: compact ? '2px 4px' : '4px 8px', borderRadius: 6, border: `1px dashed ${ghost.color || 'var(--wk-line2, var(--line))'}`, background: 'color-mix(in srgb, var(--card) 70%, transparent)', color: 'var(--muted)', fontSize: compact ? 11 : 12, fontWeight: 700, ...ELLIPSIS, opacity: 0.85 }}>
              <Plus size={11} style={{ flexShrink: 0 }} />
              <span style={ELLIPSIS}>{shiftShortText(ghost)}</span>
            </div>
          </div>
        ) : (
          <div className="sched-add" aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--muted)', opacity: 0, pointerEvents: 'none' }}>
            <Plus size={16} />
          </div>
        ))}
      </div>
    );
  };

  // ── Header row ─────────────────────────────────────────────────────────
  // One team on screen: its coverage rides in the sticky header.
  const headCover = coverageOf && single && sections.length === 1 ? coverageOf(sections[0]) : null;
  const hr = addRow('auto');
  out.push(
    <div key="hdr" role="row" style={{ display: 'contents' }}>
      <div style={{ gridRow: hr, gridColumn: 1, position: 'sticky', top: 0, left: 0, zIndex: 4, background: 'var(--card)', borderRight: LINE, borderBottom: LINE,
        padding: '9px 14px', display: 'flex', alignItems: 'flex-end', gap: 6, fontSize: 12, fontWeight: 700, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          {showHours && <span title="Paid hours of the people shown. Open shifts are counted on their own row.">Week · {fmtHrs(weekMin)}</span>}
          {headCover && <span style={{ fontSize: 11, fontWeight: 600 }} title="Expected = usual hours on that weekday, minus anyone off. On = anyone with a shift.">Coverage</span>}
        </span>
        {cornerTools}
      </div>
      {days.map((d, i) => {
        const ds = isoDate(d);
        return (
          <DayHeader key={ds} data-today={ds === today ? '' : undefined} d={d} stats={{ ...dayStats(d), first: i === 0, ...(showHours ? null : { min: undefined }) }} isToday={ds === today} isHol={holidayDates.has(ds) ? (holidayNames[ds] || 'Holiday') : ''} note={notes[ds]} weather={weather[ds]} onWeather={on?.weather && weather[ds] ? () => on.weather(ds) : null}
            canManage={canManage} compact={compact} coarse={coarse} onOpen={on ? () => on.openDay(ds) : undefined} onNote={on ? () => on.noteEdit(ds) : undefined}
            coverage={headCover ? <CoverageChip c={headCover[i]} compact={compact} onShort={onCoverage} /> : null}
            style={{ gridRow: hr, gridColumn: i + 2, position: 'sticky', top: 0, zIndex: 3, background: solid(colBg(d, today)) }} />
        );
      })}
    </div>,
  );

  // ── Day notes (My Shifts: only when a note exists) ─────────────────────
  if (notesRow && days.some((d) => notes[isoDate(d)])) {
    const nr = addRow('auto');
    out.push(
      <div key="notes" role="row" style={{ display: 'contents' }}>
        <div style={stickyLeft(nr, { padding: '7px 14px', fontSize: 12, fontWeight: 600, color: 'var(--muted)' })}>Day Notes</div>
        {days.map((d, c) => {
          const note = notes[isoDate(d)];
          return (
            <div key={isoDate(d)} role={cellRole} title={note || undefined}
              style={cellStyle(nr, c, d, { display: 'block', padding: '7px 10px', fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-orange))', ...ELLIPSIS })}>
              {note || ''}
            </div>
          );
        })}
      </div>,
    );
  }

  // ── A team with nothing this week: one friendly row ─────────────────────
  if (emptyNote) {
    const er = addRow('auto');
    out.push(<div key="empty-team" data-empty-team="" style={{ gridRow: er, gridColumn: '1 / -1', borderBottom: LINE, minWidth: 0 }}>{emptyNote}</div>);
  }

  // ── Open Shifts row ────────────────────────────────────────────────────
  const openRow = (g) => {
    const gid = g.id || '';
    const items = (ds) => openCells[`${gid}|${ds}`] || [];
    const any = days.some((d) => items(isoDate(d)).length);
    const row = addRow(any ? `minmax(${ROW_MIN}px, auto)` : `minmax(${SLIM}px, auto)`);
    const r = kr++;
    const min = days.reduce((a, d) => a + items(isoDate(d)).filter(counts).reduce((b, s) => b + planMinutes(s), 0), 0);
    const cnt = days.reduce((a, d) => a + items(isoDate(d)).filter(counts).reduce((b, s) => b + (s.openSlots || 1), 0), 0);
    const editable = rowEditable('');
    return (
      <div key={`open-${gid}`} role="row" data-open-row={gid || 'all'} data-member="open" data-ri={r} style={{ display: 'contents', '--ri': r }}>
        <div style={stickyLeft(row, { padding: any ? `${PAD + 2}px 10px ${PAD}px 14px` : '0 10px 0 14px', display: 'flex', alignItems: any ? 'flex-start' : 'center', gap: 10 })}>
          <span style={{ width: any ? 32 : 22, height: any ? 32 : 22, borderRadius: '50%', border: '1px dashed var(--wk-line2, var(--line))', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--muted)', flexShrink: 0 }}>
            <CalendarRange size={any ? 14 : 11} />
          </span>
          {any ? (
            <span style={{ minWidth: 0, lineHeight: 1.35 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>Open Shifts</div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>{cnt} open · {fmtHrs(min)}</div>
            </span>
          ) : (
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>Open Shifts</span>
          )}
        </div>
        {days.map((d, c) => dayCell(row, '', d, c, gid, items(isoDate(d)), r, editable, null, 0))}
      </div>
    );
  };
  if (openCells.__ungrouped) out.push(openRow({ id: '' }));

  if (!sections.length) {
    const er = addRow('auto');
    out.push(<div key="empty" style={{ gridRow: er, gridColumn: '1 / -1', padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--muted)' }}>Nobody is on the schedule in this view.</div>);
  }

  // ── Groups ─────────────────────────────────────────────────────────────
  sections.forEach((g, gi) => {
    const key = sectionKey(g);
    const collapsed = !single && isCollapsed(key);
    const groupMin = g.members.reduce((a, m) => a + empWeekMin(m.email), 0);
    const hasOpen = days.some((d) => (openCells[`${g.id || ''}|${isoDate(d)}`] || []).length);
    const hasShifts = hasOpen || g.members.some((m) => days.some((d) => (byCell[`${m.email}|${isoDate(d)}`] || []).length));
    const people = `${g.members.length} ${g.members.length === 1 ? 'person' : 'people'}`;
    if (single) {
      if (g.isGroup && prefs.open !== false && (hasOpen || (canManage && g.openShifts))) out.push(openRow(g));
    } else {
    const gr = addRow(`minmax(${SLIM}px, auto)`);
    out.push(
      <div key={`g-${key}`} role="row" data-team={g.id || undefined} style={{ display: 'contents' }}>
        <div className="sched-group" style={{ gridRow: gr, gridColumn: '1 / -1', background: 'var(--bg)', borderBottom: LINE, borderTop: gi ? LINE : 'none', display: 'flex', alignItems: 'center', minWidth: 0,
          ...(dropKey === `team:${g.id}` ? { outline: '2px dashed var(--wk-brand)', outlineOffset: -3, background: 'var(--wk-brand-tint)' } : {}) }}>
          <div style={{ position: 'sticky', left: 0, display: 'inline-flex', alignItems: 'center', gap: 8, padding: '0 14px 0 8px', minHeight: SLIM, maxWidth: '100%', minWidth: 0 }}>
            {on?.toggleCollapse ? (
              <button type="button" onClick={() => on.toggleCollapse(key)} aria-expanded={!collapsed} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${g.name}`}
                style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', padding: 4, display: 'inline-flex', borderRadius: 6 }}>
                {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              </button>
            ) : <span style={{ width: 6 }} />}
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{g.name}{g.archived ? ' (Archived)' : ''}</span>
            <span style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }} title="Paid hours of this group's people this week">
              {hasShifts ? (showHours ? `${fmtHrs(groupMin)} · ${people}` : people) : `${people} · no shifts this ${n > 7 ? 'view' : 'week'}`}
            </span>
            {on && g.id && g.canEdit && g.isGroup && (
              <span className="group-tools" style={{ display: 'inline-flex', alignItems: 'center', gap: 10, marginLeft: 6, opacity: coarse ? 1 : 0 }}>
                <button type="button" onClick={() => on.addMembers(g)}
                  style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--wk-brand-ink)', fontSize: 12, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 3, padding: 0, fontFamily: 'inherit', whiteSpace: 'nowrap' }}>
                  <Plus size={12} /> Add Members
                </button>
                <TeamMenu team={g} canReorder={g.canReorder} onAction={(a) => on.teamAction(g, a)} />
              </span>
            )}
          </div>
        </div>
      </div>,
    );
    if (collapsed) return;
    const cov = coverageOf && g.members.length ? coverageOf(g) : null;
    if (cov && cov.some((c) => c.tone !== 'none')) {
      const cr = addRow('auto');
      out.push(
        <div key={`cov-${key}`} role="row" data-coverage-row={g.id || 'all'} style={{ display: 'contents' }}>
          <div style={stickyLeft(cr, { padding: '5px 14px', fontSize: 11, fontWeight: 600, color: 'var(--muted)', display: 'flex', alignItems: 'center' })}>Coverage</div>
          {days.map((d, c) => (
            <div key={isoDate(d)} role={cellRole} style={cellStyle(cr, c, d, { padding: compact ? '4px 4px' : '5px 10px' })}>
              <CoverageChip c={cov[c]} compact={compact} onShort={onCoverage} />
            </div>
          ))}
        </div>,
      );
    }
    if (g.isGroup && prefs.open !== false && (hasOpen || (canManage && g.openShifts))) out.push(openRow(g));
    }
    if (!g.members.length) {
      const er = addRow('auto');
      out.push(<div key={`none-${key}`} style={{ gridRow: er, gridColumn: '1 / -1', padding: '10px 14px', fontSize: 12, color: 'var(--muted)', borderBottom: LINE }}>Nobody in this group yet.</div>);
    }
    g.members.forEach((emp) => {
      const row = addRow(`minmax(${ROW_MIN}px, auto)`);
      const r = kr++;
      const editable = rowEditable(emp.email);
      const isMe = !!me && emp.email === me;
      const { spans, partial, lanesAt } = timeOffSpans(days, offOn, emp.email);
      // An approved leave not yet over, on a row this manager edits, never their own.
      const cancelOf = (t) => (on?.cancelOff && canManage && editable && !isMe && isApprovedOff(t)
        && (t.endDate || t.startDate || '') >= today ? () => on.cancelOff(t, emp) : null);
      const pdp = personDragProps ? personDragProps(emp, g) : {};
      out.push(
        <Fragment key={`p-${key}-${emp.email}`}>
          <div role="row" data-member={emp.email} aria-current={isMe ? 'true' : undefined} data-ri={r} style={{ display: 'contents', '--ri': r }}>
            <PersonCell role="rowheader" emp={{ ...emp, availability: prefs.availability !== false ? emp.availability : [] }} isMe={isMe} hrs={showHours ? empWeekMin(emp.email) : null} over={showHours ? overWeeks(emp.email) : []}
              data-person={emp.email} usual={usualOf(emp.email)} onNow={onNowOf(emp.email)} confirm={confirmOf ? confirmOf(emp.email) : null} extra={nameExtra ? nameExtra(emp.email) : null}
              viewOnly={!editable && canManage} photos={prefs.photos !== false}
              {...pdp}
              style={{ ...stickyLeft(row), ...(pdp.style || {}) }}
              tools={on && canManage && editable ? (
                <span className="person-tools" style={{ display: 'inline-flex', flexDirection: 'column', gap: 4, opacity: coarse ? 1 : 0 }}>
                  <button type="button" aria-label={`Options for ${emp.name}`} title="Options"
                    onClick={(e) => { e.stopPropagation(); on.personMenu(e, emp, g); }}
                    style={{ ...TOOL_BTN, flexShrink: 0 }}><MoreHorizontal size={13} /></button>
                  {personFill && usualCan(emp.email) && (
                    <button type="button" aria-label={`Fill usual hours for ${emp.name}`} title="Fill Usual Hours - their usual shift on every free day in view"
                      onClick={(e) => { e.stopPropagation(); personFill(emp); }}
                      style={{ ...TOOL_BTN, flexShrink: 0, color: 'var(--wk-brand-ink)' }}><CalendarDays size={12} /></button>
                  )}
                </span>
              ) : null} />
            {days.map((d, c) => {
              const ds = isoDate(d);
              const items = byCell[`${emp.email}|${ds}`] || [];
              const hol = holOn(emp.email, ds);
              const av = availOn(emp.email, d);
              const offHere = offOn(emp.email, ds);
              const inner = (
                <>
                  {av?.kind === 'unavailable' && !offHere.length && !hol && (
                    <div title={`${emp.name} is unavailable on ${av.date ? formatDate(av.date) : `${DAY_LONG[(d.getDay() + 6) % 7]}s`}`} aria-label="Unavailable"
                      style={{ position: 'absolute', inset: 0, background: 'repeating-linear-gradient(135deg, hsla(var(--color-orange),0.10) 0 6px, transparent 6px 12px)', pointerEvents: 'none' }} />
                  )}
                  {hol && <HolidayBlock holiday={hol} compact={compact} style={{ marginBottom: 0 }} />}
                  {(partial[ds] || []).map((t, i) => <TimeOffBlock key={t.id || i} off={t} compact={compact} style={{ marginBottom: 0 }} onCancel={cancelOf(t)} />)}
                </>
              );
              const top = lanesAt[c] ? lanesAt[c] * (PILL_H + PILL_GAP) : 0;
              return dayCell(row, emp.email, d, c, g.id || '', items, r, editable, inner, top, dayFullyOff(offHere));
            })}
            {spans.map((s) => <TimeOffPill key={`${s.t.id || s.t.startDate}-${s.c0}`} t={s.t} days={days} c0={s.c0} n={s.n} lane={s.lane} row={row} compact={compact} onCancel={cancelOf(s.t)} />)}
          </div>
        </Fragment>,
      );
    });
  });

  return (
    <>
      {adherence && <AdherenceLine text={adherence} />}
      <div role={ariaRole} aria-label={ariaLabel} onKeyDown={on ? (e) => gridKeys(e, on) : undefined} onDragStart={(e) => e.preventDefault()}
        className={`week-grid${motion ? ' m-stagger' : ''}${glowToday && motion ? ' m-today-glow' : ''}`}
        style={{ overflow: 'auto', border: LINE, borderRadius: 12, maxHeight, userSelect: on ? 'none' : undefined, WebkitUserSelect: on ? 'none' : undefined, background: 'var(--card)', position: 'relative' }}>
        <div data-week-grid="" style={{ display: 'grid', gridTemplateColumns: `${PERSON_W}px repeat(${n}, minmax(0, 1fr))`, gridTemplateRows: rows.join(' '),
          minWidth: PERSON_W + n * (compact ? 62 : 120) }}>
          {out}
        </div>
        {copied && <span aria-live="polite" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>A shift is copied. Press Enter on an empty day to place it.</span>}
      </div>
    </>
  );
}

// The week's adherence (Phase 1): "Scheduled 312h 30m · Worked 298h 05m ·
// 4 Late · 1 No-Show · 2 Left Early" for the people on screen, past and
// running days only. One muted line above the grid; shared with the phone.
// `scope` (12/29/2026) says whose hours and which days these are ("This team
// so far this week") when the line stands beside another total.
export function AdherenceLine({ text, scope = '', style }) {
  return (
    <div role="status" aria-label="Week adherence" data-adherence="" title="Scheduled against what the clock recorded, for the people shown - past and running days only."
      style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600, marginBottom: 8, ...ELLIPSIS, ...style }}>
      {scope && <span data-adherence-scope="" style={{ fontWeight: 500 }}>{scope}: </span>}{text}
    </div>
  );
}
