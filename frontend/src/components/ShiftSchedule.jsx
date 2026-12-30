import { Fragment, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { CalendarPlus, CalendarX, Copy as CopyIcon, CalendarDays, Undo2, RotateCcw, X as XIcon, CloudRain, ChevronDown, ChevronUp } from 'lucide-react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import { useNameResolver } from '../lib/useNameResolver';
import { useIsMobile } from '../lib/useIsMobile';
import { formatDate, formatWeekday, formatMonthYear, formatHHMM } from '../lib/datetime';
import { zoneOptionLabel } from '../lib/worldClockZones';
import { exportExcel } from '../tasks/exporting';
import { dialog } from '../ui/dialog';
import LoadingButton from '../ui/LoadingButton';
import { setLeaveGuard } from '../lib/dialogGuard';
import UnsavedChangesPrompt from './UnsavedChangesPrompt';
import { ErrorBanner, SkeletonBlocks } from './AsyncState';
import { ShiftTypeWeek, ImportModal, ShiftMenu, PersonMenu, ShiftDetails } from './ShiftScheduleExtras';
import { printSchedule, DEFAULT_VIEW_PREFS, timeOffLabel } from './shiftScheduleLib';
import RequestsStrip from './shifts/RequestsStrip';
import { AddMembersModal, ReorderTeamsModal, TeamMenu } from './ShiftTeams';
import { ScheduleToolbar, ConfirmChip, ShareDialog, DayNoteDialog, ViewOptionsDialog, PlannerSheet, answered } from './shifts/ScheduleToolbar';
import TeamPicker, { ALL_TEAMS, NO_TEAM } from './shifts/TeamPicker';
import { MOTION, useReducedMotion } from './shifts/motion';
import { CopyModal, ClearModal, BulkModal } from './shifts/ScheduleDialogs';
import WeekGrid, { TOOL_BTN, AdherenceLine } from './shifts/WeekGrid';
import { weatherByDay } from './shifts/WeatherChip';
import WeatherCallDialog from './shifts/WeatherCallDialog';
import ScheduleDay from './shifts/ScheduleDay';
import ScheduleMonth from './shifts/ScheduleMonth';
import SchedulePhone from './shifts/SchedulePhone';
import ShiftPanel, { HistoryList } from './shifts/ShiftPanel';
import { applyLive, draftFrom, movedTo, assignedTo, editedFields } from './shifts/shiftLive';
import { teamsForCell, typesForTeams } from './shifts/shiftTypeTeams';
import { weekKey, getWeek, putWeek, prefetchWeek } from './shifts/weekCache';
import { formatHoursWords } from '../lib/hoursText';
import { FS } from '../lib/typeScale';
import { isoDate, viewDays, weekStartOf, paidMinutes, counts, fmtHrs, hrsNumber, timeOffOn, shiftState, isUnshared, orderGroups, shiftTimeText, sectionKey, teamColor, dayFullyOff, addDaysIso, parseIso, conflictMap, coverageFor, todayIso, adherenceLine, flagOf, FLAG_KINDS, FLAG_ORDER, typeNameOnBlock } from './shifts/shiftLib';

// ── The schedule (Microsoft Teams "Shifts" style, rebuilt Oct 2026) ────────
// This file is the container: it owns the data, the API calls and the
// interactions (drag, menus, keyboard, clipboard). What is on screen is
// components/shifts/: ScheduleToolbar (one row, seven controls), WeekGrid
// (week, two weeks - one CSS grid, redesigned 10/02), ScheduleDay, ScheduleMonth, SchedulePhone (a day list
// on a phone - never a 7-column grid there), ShiftPanel (the right-hand
// editor) and ScheduleDialogs (Copy / Clear / Fill).
//
// Rows = people grouped by shift group (or location), columns = the days in
// view. A cell holds the placed shifts, with time off and holidays as their
// own blocks beside them. Hours are PAID hours (span minus unpaid), two
// decimals, "Hrs" everywhere; group subtotals and the Week total count the
// people shown, and the Open Shifts rows carry their own hours.

const RULE = { width: 1, height: 14, background: 'var(--line)', flexShrink: 0 };
const LINK_BTN = { border: 'none', background: 'none', padding: '2px 0', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700 };
const WEEK_LIMIT_MIN = 40 * 60;   // over this in a week reads red (Neil, Sep 30)
// The grid's short conflict lines, said in full for the list under the
// schedule (Neil, Oct 28 2026: "made very clear in simple English").
const plainConflict = (t) => String(t)
  .replace(/^Outside availability: (.+) unavailable$/, 'Scheduled on a day they marked as unavailable ($1)')
  .replace(/^Outside availability: (.+)$/, 'Scheduled outside their availability - that day they can only work $1')
  .replace(/^Overlaps (?!another)(.+)$/, 'Overlaps another of their shifts ($1)')
  .replace(/^Duplicate of another shift$/, 'Placed twice - the same shift is on this day already')
  .replace(/^On approved (.+)$/, 'Scheduled on a day of approved $1');
const PREFS_KEY = 'nexus.shifts.viewPrefs';
function loadPrefs() {
  try { return { ...DEFAULT_VIEW_PREFS, ...(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}) }; }
  catch { return { ...DEFAULT_VIEW_PREFS }; }
}
const LONG_PRESS_MS = 500;
// The team switcher's memory, per user: a group id, ALL_TEAMS or NO_TEAM.
const readTeam = (key) => { try { return localStorage.getItem(key) || null; } catch { return null; } };
// A shift type's days ("1,2,3,4,5", Mon=1) as the bulk API's weekdays (Mon=0).
const presetWeekdays = (p) => {
  const d = String(p?.days || '').split(',').map(Number).filter((n) => n >= 1 && n <= 7).map((n) => n - 1);
  return d.length ? d : [0, 1, 2, 3, 4];
};
const presetOnDay = (p, ds) => presetWeekdays(p).includes((parseIso(ds).getDay() + 6) % 7);
// What it takes to put a shift back exactly as it was (Undo).
const createPayload = (s) => ({ employee_email: s.email || '', work_date: s.date, shift_id: s.shiftId || '', start_hhmm: s.start, end_hhmm: s.end, label: s.label || '', note: s.note || '',
  break_min: s.breakMin ?? 0, color: s.ownColor || '', activities: s.activities || [], group_id: s.groupId || '', jobsite: s.jobsite || '', ...(s.email ? {} : { open_slots: s.openSlots || 1 }) });
// Exactly what the keys do (WeekGrid's gridKeys and the two key listeners
// below) - change one, change the other.
const SHORTCUTS = [
  ['Left / Right', 'Previous or next week (outside the grid)'], ['T', 'Today'], ['1 - 9', 'Switch to that team'],
  ['Arrow keys', 'Move the selection between days and shifts'],
  ['Enter', 'Open the selected shift, or add one to an empty day (their usual hours when they have them)'],
  ['F2', 'Open the editor for the selected shift or day'],
  ['Delete / Backspace', 'Remove the selected shift'],
  ['Click', 'Select a day or a shift'], ['Double-click', 'Add to the day, or open the shift'], ['Shift + Click', 'Open the editor on an empty day'],
  ['Ctrl + C / Ctrl + X', 'Copy or cut the selected shift'], ['Ctrl + Click', 'Add a day to the selection'], ['Ctrl + V', 'Paste it on the selected day (or every selected day)'],
  ['Ctrl + Z', 'Undo the last change while its Undo bar is up'], ['Shift + F10', 'Open the menu for the selected day or shift'], ['Esc', 'Clear the selection and the clipboard'],
];


// "Scheduled 1,312h 00m · $7,840 · 2 people without a rate · 1 person on fixed
// pay" - the trailing parts only when they are not zero; hours alone when pay
// is hidden. A scope that spans currencies (a US and an India team) gets no
// single total from the server (`cost` null, `costs` per currency): the parts
// are printed each in their own currency - "$7,840 and ₹52,000".
const money = (amount, currency) => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: Number.isInteger(amount) ? 0 : 2 }).format(amount);
  } catch { return `${amount} ${currency || ''}`.trim(); }
};
const peopleCount = (n, what) => `${n} ${n === 1 ? 'person' : 'people'} ${what}`;
// The weekly labor budget (Neil, 11/02/2026) - only HR++ get it from the
// server (`budgetVisible` + `budget`, scaled to the range; absent for
// everyone else, so a manager's line is exactly as before).
const budgetOf = (l) => (l?.budgetVisible && l.budget && typeof l.budget === 'object' ? l.budget : null);
export function laborOver(l) {
  const b = budgetOf(l);
  if (!b) return false;
  return (b.hours != null && l.hours > b.hours) || (b.amount != null && l.cost != null && l.cost > b.amount);
}
// The line in fragments: [{ text, budget }] in reading order, the " of ...
// budget" pieces marked so the screen can color them alone when the
// schedule is over (the scheduled figures stay muted); adjacent plain
// fragments are merged, so a line with no budget is one text node.
function laborParts(l) {
  if (!l || !(l.hours > 0)) return [];
  // Hours and minutes like the adherence line beside it, never decimals
  // (Neil, 11/04/2026): "Scheduled 312h 30m of 300h 00m budget".
  const budget = budgetOf(l);
  const plain = (text) => ({ text, budget: false });
  const over = (text) => ({ text, budget: true });
  const items = [[plain(`Scheduled ${formatHoursWords(l.hours)}`)]];
  if (budget?.hours != null) items[0].push(over(` of ${formatHoursWords(budget.hours)} budget`));
  if (!l.payHidden) {
    const perCurrency = Object.entries(l.costs || {}).filter(([, v]) => v != null);
    if (l.cost != null) {
      const cost = [plain(money(l.cost, l.currency))];
      if (budget?.amount != null) cost.push(over(` of ${money(budget.amount, budget.currency || l.currency)} budget`));
      items.push(cost);
    } else if (perCurrency.length > 1) items.push([plain(perCurrency.map(([c, v]) => money(v, c)).join(' and '))]);
    if (l.cost != null || perCurrency.length > 1) {
      if (l.peopleWithoutRate) items.push([plain(peopleCount(l.peopleWithoutRate, 'without a rate'))]);
      if (l.fixedPayPeople) items.push([plain(peopleCount(l.fixedPayPeople, 'on fixed pay'))]);
    }
  }
  const out = [];
  items.forEach((frags, i) => {
    (i > 0 ? [plain(' · '), ...frags] : frags).forEach((f) => {
      const last = out[out.length - 1];
      if (last && !last.budget && !f.budget) last.text += f.text;
      else out.push({ ...f });
    });
  });
  return out;
}
export function laborText(l) {
  return laborParts(l).map((p) => p.text).join('');
}
// What the labor line counts, in words a manager uses (the manager tier sees hours only).
export const laborHelp = (payHidden) => (payHidden
  ? 'Scheduled hours for your team, published and draft shifts together, not counting unpaid breaks.'
  : 'Scheduled hours for your team, published and draft shifts together, not counting unpaid breaks, at each person\'s hourly rate for that day. People on fixed pay are counted in the hours, not the cost.');

export default function ShiftSchedule({ toastOk, toastErr, focus = null }) {
  const { myEmail } = useRole() || {};
  const me = (myEmail || '').toLowerCase();
  const nameOf = useNameResolver();
  const phone = useIsMobile();
  const [view, setView] = useState('week');
  const [cursor, setCursor] = useState(() => new Date());
  const [query, setQuery] = useState('');
  const [presetFilter, setPresetFilter] = useState('');
  const [groupBy, setGroupBy] = useState('group');   // group | location | shift
  const [prefs, setPrefsState] = useState(loadPrefs);
  const setPrefs = (next) => { setPrefsState(next); try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* private mode */ } };
  const weekStart = prefs.weekStart === 'sunday' ? 'sunday' : 'monday';
  // Which groups are folded, per user: { key: true (folded) | false }. A
  // group the user never touched is folded when it has no shifts in view.
  const foldKey = `nexus.shifts.fold.${me || 'anon'}`;
  const [fold, setFoldState] = useState(() => { try { return JSON.parse(localStorage.getItem(foldKey) || '{}') || {}; } catch { return {}; } });
  const setFold = (next) => { setFoldState(next); try { localStorage.setItem(foldKey, JSON.stringify(next)); } catch { /* private mode */ } };
  // Instant edits (Neil, 11/04/2026: "it should be instant when a shift gets
  // added and then in the background it should sync"): `rawData` is what the
  // server last said; `live` holds the changes still on their way to it
  // (shiftLive.js). `data` - what every line below reads - is the two
  // together, so an add, a delete or a move shows the moment it is made.
  const [rawData, setData] = useState(null);
  const [live, setLive] = useState([]);
  const data = useMemo(() => applyLive(rawData, live), [rawData, live]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState(null);        // { cell: { email, date, existing, groupId }, mode }
  const [menu, setMenu] = useState(null);          // { x, y, email, date, groupId, shift }
  const [personMenu, setPersonMenu] = useState(null);
  const [showOff, setShowOff] = useState(false);   // the off-the-schedule list at the grid's foot
  const [details, setDetails] = useState(null);
  const [copied, setCopied] = useState(null);
  // Excel-style selection (Neil and Charmi, Oct 28 2026: "it should be just
  // like in Excel" - a box round what you clicked, Ctrl+C / Ctrl+X / Ctrl+V
  // on it, the arrow keys to move): { key: 'email|date', groupId, shiftId }.
  const [sel, setSel] = useState(null);
  const [cut, setCut] = useState(false);
  const [drag, setDrag] = useState(null);
  const [ghost, setGhost] = useState(null);
  const [dropKey, setDropKey] = useState('');
  const [open, setOpen] = useState('');            // which dialog: share | copy | clear | fill | import | view | note | reorder
  // A sheet closes ITSELF by name (12/29/2026): its close can land a beat
  // after its work (once the button's check has been seen), and must never
  // shut a different sheet that was opened meanwhile.
  const closeOpen = (name) => () => setOpen((o) => (o === name ? '' : o));
  // What the Share dialog had picked and typed when a warning jump closed
  // it (Oct 15) - restored when it reopens, on Review And Share.
  const [shareMemo, setShareMemo] = useState(null);
  // An empty cell's history (a shift that was removed): looked up when its
  // menu opens, shown as "History" only when there is some.
  const [cellHistory, setCellHistory] = useState(null);   // { email, date, entries }
  const [weatherCall, setWeatherCall] = useState(null);   // { groupId, date, place } while the Weather Call is open
  const [noteDate, setNoteDate] = useState('');
  const [addTo, setAddTo] = useState(null);
  const [undo, setUndo] = useState(null);          // { msg, fn, key } - the 8-second Undo bar
  const [leaving, setLeaving] = useState(() => new Set());   // drafts shrinking out
  const [fresh, setFresh] = useState(() => new Set());       // blocks that just arrived
  const [settled, setSettled] = useState(() => new Set());   // blocks a Share just sent: one soft pulse as they turn solid
  const [refused, setRefused] = useState(() => new Set());   // blocks a refused save put back: one short shake
  const [slide, setSlide] = useState(0);           // -1 / 1: which way the last week change went
  const reduce = useReducedMotion();
  const teamKey = `nexus.shifts.team.${me || 'anon'}`;
  const [teamPick, setTeamPick] = useState(() => readTeam(teamKey));
  useEffect(() => { setTeamPick(readTeam(teamKey)); }, [teamKey]);
  const [frozenDefault, setFrozenDefault] = useState(null);
  const leaveAskRef = useRef(null);   // { team } - the team switch's Save / Keep Editing / Discard ask, set below
  const rootRef = useRef(null);
  const scrollMem = useRef({});
  const glowRef = useRef(true);                    // today's column glows once, on the first load
  const suppressClick = useRef(false);
  const hoverRef = useRef({ shift: null, cell: null });
  const pressRef = useRef(null);

  const allDays = useMemo(() => viewDays(view, cursor, weekStart), [view, cursor, weekStart]);
  const start = isoDate(allDays[0]);
  const end = isoDate(allDays[allDays.length - 1]);
  const hideSunday = prefs.sunday === false && view !== 'day' && view !== 'month';
  const days = useMemo(() => (hideSunday ? allDays.filter((d) => d.getDay() !== 0) : allDays), [allDays, hideSunday]);
  const compact = view === 'twoweeks';

  // Refreshing after a save keeps the grid on screen; only a new range (or a
  // failed load) shows the skeleton. A failed load is an error with Retry,
  // never an empty-looking schedule with Share still offered.
  const loadedRange = useRef('');   // the range `data` belongs to (the actuals fetch waits for it)
  const rangeRef = useRef('');
  useEffect(() => { rangeRef.current = `${start}|${end}`; }, [start, end]);   // before the load effect below
  // A refresh read before the latest change was saved would put the old
  // schedule back for a moment: it is dropped and asked again (`edits` moves
  // on every change made and every change saved; `flying` counts the saves
  // still out).
  const edits = useRef(0);
  const flying = useRef(0);
  const reloadTimer = useRef(null);
  const loadRef = useRef(() => {});
  const syncSoon = useCallback((ms = 400) => {
    clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => loadRef.current(true), ms);
  }, []);
  useEffect(() => () => clearTimeout(reloadTimer.current), []);
  // A full load (a new range, Share, Copy, Fill...) also refreshes what the
  // clock said and who confirmed (`fullSeq`); the quiet sync after an
  // instant edit does not - a draft changes neither, and the actuals call
  // is the slowest on the page.
  const [fullSeq, setFullSeq] = useState(0);
  const load = useCallback((quiet = false) => {
    if (!quiet) setError(null);
    const at = edits.current, range = `${start}|${end}`;
    api.timeSchedule(start, end).then((r) => {
      putWeek(weekKey(me, start, end), r);
      if (rangeRef.current !== range) return;                 // the week changed meanwhile
      if (at !== edits.current || flying.current > 0) { syncSoon(); return; }
      loadedRange.current = range;
      if (!quiet) setFullSeq((n) => n + 1);
      setData(r);
      if (r?.weekStart && r.weekStart !== weekStart) setPrefsState((p) => { const n = { ...p, weekStart: r.weekStart }; try { localStorage.setItem(PREFS_KEY, JSON.stringify(n)); } catch { /* */ } return n; });
    }).catch((e) => {
      // A quiet sync that fails leaves the grid as it is (the edits are
      // saved; only the warnings may be a beat behind) - never the error page.
      if (!quiet) setError(e?.message || 'Could not load the schedule.');
    });
  }, [start, end]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { loadRef.current = load; }, [load]);
  // A week seen before shows at once and refreshes quietly behind
  // (shifts/weekCache.js); a new one shows the skeleton until it lands.
  useEffect(() => {
    const seen = getWeek(weekKey(me, start, end));
    if (seen) {
      // The grid shows the copy at once; the full load behind it marks the
      // range loaded, so actuals, confirmations and labor are read once,
      // for the fresh schedule - exactly as for a week not seen before.
      setData(seen);
      load();
    } else {
      setData(null);
      load();
    }
  }, [load]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The weeks either side are read ahead once this one is on screen, so
  // Next / Previous show at once too (a month is not - it is rarely stepped).
  const hasData = !!rawData;
  useEffect(() => {
    if (!hasData || view === 'month') return undefined;
    const t = setTimeout(() => {
      [1, -1].forEach((n) => {
        const d = new Date(cursor);
        d.setDate(d.getDate() + n * (view === 'day' ? 1 : view === 'twoweeks' ? 14 : 7));
        const span = viewDays(view, d, weekStart);
        const s = isoDate(span[0]), e = isoDate(span[span.length - 1]);
        prefetchWeek(weekKey(me, s, e), () => api.timeSchedule(s, e));
      });
    }, 600);
    return () => clearTimeout(t);
  }, [hasData, start, end]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Actuals (Phase 1, Oct 14): what the clock said, fetched BESIDE the
  // schedule once it is on screen and the range reaches today - never
  // before it, never blocking it. A failed call is simply no actuals (no
  // banner); each schedule reload refetches. View Options > Actuals hides it.
  const [actuals, setActuals] = useState(null);
  // Scheduled labor (Frontline Reach, Neil 11/02/2026): hours net of unpaid
  // breaks and the cost at each person's rate that day, for the people this
  // scheduler manages - fetched beside the schedule, refetched with it, and
  // a failed call is simply no line. The manager tier gets hours only (the
  // server strips pay).
  const [labor, setLabor] = useState(null);
  useEffect(() => {
    if (!rawData || rawData.canManage === false || loadedRange.current !== `${start}|${end}`) { setLabor(null); return undefined; }
    let alive = true;
    api.timeScheduleLabor(start, end).then((r) => { if (alive) setLabor(r || null); }).catch(() => { if (alive) setLabor(null); });
    return () => { alive = false; };
  }, [rawData, fullSeq, start, end]);
  const showActuals = prefs.actuals !== false;
  const reachesToday = start <= todayIso();
  useEffect(() => {
    if (!fullSeq || !showActuals || !reachesToday || loadedRange.current !== `${start}|${end}`) { setActuals(null); return undefined; }
    let live = true;
    Promise.resolve().then(() => api.timeSchedActuals(start, end))
      .then((r) => { if (live) setActuals(r && typeof r === 'object' && r.cells ? r : null); })
      .catch(() => { if (live) setActuals(null); });
    return () => { live = false; };
  }, [fullSeq, showActuals, reachesToday, start, end]);
  const actualOf = useCallback((email, ds) => actuals?.cells?.[`${email}|${ds}`] || null, [actuals]);

  // Confirmations (Phase 3a, Oct 14): who has confirmed the schedules shared
  // in this range - a manager only, fetched beside the schedule the same way
  // as the actuals (after it, never blocking it, a failed call is nothing).
  // The API answers { people: [{ email, name, publishes: [{ publishId, at, by,
  // confirmedAt, nudgedAt }], unconfirmed }], unconfirmed }; the rows kept
  // here are its people.
  const [confirmRows, setConfirmRows] = useState(null);
  const rawManage = !!rawData && rawData.canManage !== false;
  useEffect(() => {
    if (!fullSeq || !rawManage || loadedRange.current !== `${start}|${end}`) { setConfirmRows(null); return undefined; }
    let live = true;
    Promise.resolve().then(() => api.timeSchedConfirmations(start, end))
      .then((r) => { if (live) setConfirmRows(Array.isArray(r?.people) ? r.people : null); })
      .catch(() => { if (live) setConfirmRows(null); });
    return () => { live = false; };
  }, [fullSeq, rawManage, start, end]);
  const confirmations = useMemo(() => {
    const rows = (confirmRows || []).filter((r) => r?.email && Array.isArray(r.publishes) && r.publishes.length);
    if (!rows.length) return null;
    const state = {};
    const pending = [];
    rows.forEach((r) => {
      const email = String(r.email).toLowerCase();
      const open = r.publishes.filter((p) => !p.confirmedAt);
      state[email] = open.length ? 'some' : 'all';
      if (!open.length) return;
      // The latest unconfirmed publish is the one a nudge is about.
      const latest = [...open].sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0];
      pending.push({ email: r.email, name: nameOf(r.email, r.name), publishId: latest.publishId, nudgedAt: latest.nudgedAt || '' });
    });
    return { total: rows.length, confirmed: rows.length - pending.length, pending, state };
  }, [confirmRows, nameOf]);
  const confirmOf = useCallback((email) => confirmations?.state?.[String(email || '').toLowerCase()] || null, [confirmations]);
  // A nudge: one call per publish (the API takes one publish id and the
  // people to remind about it); the rows then show "Nudged" at once.
  async function nudge(people) {
    const byPublish = new Map();
    people.forEach((p) => { if (!byPublish.has(p.publishId)) byPublish.set(p.publishId, []); byPublish.get(p.publishId).push(p.email); });
    let n = 0;
    try {
      for (const [publishId, emails] of byPublish) {
        const r = await api.timeSchedNudge({ publish_id: publishId, emails });
        n += Number(r?.nudged) || 0;
      }
      const now = new Date().toISOString();
      const hit = new Set(people.map((p) => String(p.email).toLowerCase()));
      setConfirmRows((rows) => (rows || []).map((r) => (hit.has(String(r.email).toLowerCase())
        ? { ...r, publishes: r.publishes.map((p) => (p.confirmedAt ? p : { ...p, nudgedAt: now })) } : r)));
      // The API skips anyone who confirmed or was nudged since the list loaded.
      toastOk?.(n ? `Nudged ${n === 1 ? '1 person' : `${n} people`}.` : 'Nothing to nudge - everyone was already nudged or has confirmed.');
      return n > 0;   // the button that asked shows its check, or rolls back quietly
    } catch (e) { toastErr?.(e?.message || 'Could not send the nudge.'); return null; }
  }

  const presets = data?.shifts || [];
  // Custom shifts the schedule already uses with a label (e.g. "All Properties"
  // from Teams) - offered beside the shift types so they can be added again.
  const quickPicks = useMemo(() => {
    const m = new Map();
    (data?.scheduled || []).forEach((s) => {
      const label = (s.label || '').trim();
      if (s.shiftId || !label || !s.start || !s.end) return;
      const key = `${label}|${s.start}|${s.end}`;
      const cur = m.get(key) || { key, label, start: s.start, end: s.end, color: s.ownColor || '', n: 0 };
      cur.n += 1; m.set(key, cur);
    });
    return [...m.values()].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label)).slice(0, 6);
  }, [data]);
  const teamZone = data?.timeZone || '';                       // the IANA id, what a shift's zone is compared with
  const teamZoneLabel = teamZone ? zoneOptionLabel(teamZone) : '';   // "(GMT-7) Pacific Daylight Time - Los Angeles", said once under the grid
  const canManage = data?.canManage !== false;
  const managing = !!data && canManage;
  const canTimeOff = !data?.groupScheduler;
  const names = useMemo(() => Object.fromEntries((data?.employees || []).map((e) => [e.email, nameOf(e.email, e.name)])), [data, nameOf]);
  const empByEmail = useMemo(() => Object.fromEntries((data?.employees || []).map((e) => [e.email, { ...e, name: nameOf(e.email, e.name), availability: data?.availability?.[e.email] || [] }])), [data, nameOf]);
  const groups = useMemo(() => orderGroups(data?.groups || []), [data]);
  // Weather Call setup (Oct 2026): a watched group with no work site cannot
  // get a forecast. Its managers see one line here until a site is set (or
  // the watch is turned off for it) - dismissable for this visit.
  const [weatherSetupHidden, setWeatherSetupHidden] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);   // the To Review list, folded by default
  const weatherSetup = useMemo(() => groups.filter((g) => !g.archived && g.canEdit !== false && g.weatherAlerts !== false
    && (!g.workSiteId || g.siteLocated === false)), [groups]);

  // ── The team on screen (10/02): one team at a time ─────────────────────
  // The remembered choice, else the first team the signed-in person is in,
  // else the team with the most shifts this week (decided once, so moving
  // between weeks never switches the team under you). All Teams is the old
  // stacked view; People Without a Team is what "Everyone Else" was.
  const liveGroups = useMemo(() => groups.filter((g) => !g.archived), [groups]);
  const groupIdSet = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);
  const claimedAll = useMemo(() => new Set(liveGroups.flatMap((g) => g.members || [])), [liveGroups]);
  const noTeamEmails = useMemo(() => (data?.employees || []).map((e) => e.email).filter((e) => !claimedAll.has(e)), [data, claimedAll]);
  // Your own team first (Neil, 11/04/2026: a manager on the Operations Team
  // opens on the Operations Team, not All Teams); the team you pick by hand
  // is remembered per person (teamKey) and wins over this every time.
  const computedDefault = useMemo(() => {
    if (!data) return null;
    if (!liveGroups.length) return ALL_TEAMS;
    const mine = me && liveGroups.find((g) => (g.members || []).includes(me));
    if (mine) return mine.id;
    // Else the team with the most people you may change (a manager who is
    // not on the team their reports are on).
    const editable = new Set((data.employees || []).filter((e) => e.canEdit && e.email !== me).map((e) => e.email));
    let lead = null, leadN = 0;
    liveGroups.forEach((g) => {
      const n = (g.members || []).filter((em) => editable.has(em)).length;
      if (n > leadN) { lead = g; leadN = n; }
    });
    if (lead) return lead.id;
    if (liveGroups.length > 1) return ALL_TEAMS;
    let best = liveGroups[0], bestN = -1;
    liveGroups.forEach((g) => {
      const set = new Set(g.members || []);
      const n = (data.scheduled || []).filter((x) => (x.email ? set.has(x.email) : x.groupId === g.id)).length;
      if (n > bestN) { best = g; bestN = n; }
    });
    return best.id;
  }, [data, liveGroups, me]);
  useEffect(() => { if (computedDefault && !frozenDefault) setFrozenDefault(computedDefault); }, [computedDefault, frozenDefault]);
  const teamValid = (id) => !!id && (id === ALL_TEAMS || (id === NO_TEAM && noTeamEmails.length > 0) || groupIdSet.has(id));
  const team = !data ? (teamPick || '') : teamValid(teamPick) ? teamPick : teamValid(frozenDefault) ? frozenDefault : (computedDefault || ALL_TEAMS);
  const mode = team === ALL_TEAMS || !team ? 'all' : team === NO_TEAM ? 'none' : 'group';
  const groupFilter = mode === 'group' ? team : '';
  const pickTeam = (id) => {
    if (id !== team && leaveAskRef.current?.team) {
      leaveAskRef.current.team().then((ok) => { if (ok) switchTeam(id); });
      return;
    }
    switchTeam(id);
  };
  const switchTeam = (id) => {
    const grid = rootRef.current?.querySelector('.week-grid');
    scrollMem.current[team] = { top: grid?.scrollTop || 0, left: grid?.scrollLeft || 0 };
    setTeamPick(id);
    try { localStorage.setItem(teamKey, id); } catch { /* private mode */ }
    // Picking All Teams starts with every team folded again.
    if (id === ALL_TEAMS && id !== team) setFold({});
  };
  const setGroupFilter = (id) => pickTeam(id || ALL_TEAMS);
  // Land on the day and group a weather advisory points at (Weather Call).
  const focusDate = focus?.date || '', focusGroup = focus?.groupId || '', focusPlace = focus?.place || '';
  useEffect(() => {
    if (!focusDate) return;
    setCursor(parseIso(focusDate));
    if (focusGroup) {
      setTeamPick(focusGroup);
      try { localStorage.setItem(teamKey, focusGroup); } catch { /* private mode */ }
      setWeatherCall({ groupId: focusGroup, date: focusDate, place: focusPlace });   // the advisory said "make the weather call"
    }
  }, [focusDate, focusGroup, focusPlace]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The Weather Call for a day: the group on screen, else the day's worst
  // group - at its worst place (the dialog's tabs reach the others).
  const openWeatherCall = (ds) => {
    const w = weather[ds];
    const at = w?.groupIds ? w.groupIds.indexOf(groupFilter || w.groupIds[0]) : -1;
    const gid = groupFilter || w?.groupIds?.[0] || groups.find((g) => !g.archived)?.id || '';
    if (gid) setWeatherCall({ groupId: gid, date: ds, place: at >= 0 ? w.places?.[at] || '' : '' });
  };
  // Back where you were in that team's list.
  useLayoutEffect(() => {
    const grid = rootRef.current?.querySelector('.week-grid');
    const at = scrollMem.current[team];
    if (grid) { grid.scrollTop = at?.top || 0; grid.scrollLeft = at?.left || 0; }
  }, [team]);

  // Conflicts (10/02): the API's per-shift sentences plus what the grid can
  // see itself - duplicates, overlaps (overnight too), approved time off,
  // availability - one short line each; the block wears an amber dot.
  const conflicts = useMemo(() => (data ? conflictMap(data.scheduled, data.timeoff, data.availability) : {}), [data]);
  // index: "email|date" -> [shifts]; open shifts by "groupId|date".
  const byCell = useMemo(() => {
    const map = {};
    (data?.scheduled || []).forEach((s) => {
      if (s.email && (!presetFilter || s.shiftId === presetFilter)) (map[`${s.email}|${s.date}`] ||= []).push(s.pendingDelete ? s : { ...s, conflicts: conflicts[s.id] || [] });
    });
    return map;
  }, [data, presetFilter, conflicts]);
  const openAll = useMemo(() => (data?.scheduled || []).filter((s) => !s.email && (!presetFilter || s.shiftId === presetFilter)), [data, presetFilter]);
  const offOn = useCallback((email, ds) => timeOffOn(data?.timeoff, email, ds), [data]);
  const holOn = useCallback((email, ds) => data?.holidays?.[email]?.[ds], [data]);
  const holidayDates = useMemo(() => {
    const s = new Set();
    Object.values(data?.holidays || {}).forEach((byDate) => Object.keys(byDate).forEach((d) => s.add(d)));
    return s;
  }, [data]);
  // The day header names the holiday (Neil, Oct 30 2026); two companies on
  // screen with different holidays that day show both names.
  const holidayNames = useMemo(() => {
    const m = {};
    Object.values(data?.holidays || {}).forEach((byDate) => Object.entries(byDate).forEach(([d, h]) => {
      const n = h?.name || 'Holiday';
      (m[d] ||= []).includes(n) || m[d].push(n);
    }));
    return Object.fromEntries(Object.entries(m).map(([d, ns]) => [d, ns.join(' / ')]));
  }, [data]);
  // The row that rules a cell: the one for THAT date (Phase 3b) wins over
  // the weekday pattern, as in conflictMap and the server's check.
  const availOn = useCallback((email, d) => {
    const list = data?.availability?.[email] || [];
    const ds = isoDate(d);
    return list.find((a) => a?.date === ds) || list.find((a) => a?.weekday === (d.getDay() + 6) % 7) || null;
  }, [data]);
  // A person's usual hours (their shift type) - one line under their name.
  const usualOf = useCallback((email) => presets.find((x) => x.id === data?.usual?.[email]) || null, [data, presets]);

  // Sections: the groups (saved order, archived apart), then everyone else;
  // or by location; or one list. Search, the group filter and Your Shifts
  // narrow every view, the totals and the export.
  const sections = useMemo(() => {
    if (!data) return [];
    const emps = Object.values(empByEmail);
    const claimed = new Set();
    let out = [];
    if (groupBy === 'location') {
      const byLoc = {};
      emps.forEach((e) => (byLoc[e.location || ''] ||= []).push(e));
      out = Object.keys(byLoc).sort((a, b) => (a === '') - (b === '') || a.localeCompare(b)).map((k) => ({ id: '', name: k || 'No Location Set', members: byLoc[k] }));
    } else if (mode === 'none') {
      out = [{ id: '', name: 'People Without a Team', members: emps }];
    } else {
      groups.forEach((g) => {
        if (g.archived && g.id !== groupFilter) return;
        const members = (g.members || []).map((m) => empByEmail[m]).filter(Boolean);
        members.forEach((m) => claimed.add(m.email));
        if (members.length || (g.canEdit && !query.trim())) out.push({ id: g.id, name: g.name, members, canEdit: !!g.canEdit, archived: !!g.archived, isGroup: true, openShifts: !!g.openShifts, canReorder: !data.groupScheduler && groups.every((x) => x.canEdit) });
      });
      const rest = emps.filter((e) => !claimed.has(e.email));
      if (rest.length) out.push({ id: '', name: out.length ? 'Everyone Else' : 'Everyone', members: rest });
      if (prefs.teams === false) {
        const seen = new Set();
        out = [{ id: '', name: 'Everyone', members: out.flatMap((g) => g.members).filter((m) => !seen.has(m.email) && seen.add(m.email)) }];
      }
    }
    const q = query.trim().toLowerCase();
    const picked = groupFilter ? groups.find((g) => g.id === groupFilter) : null;
    const byGroup = groupBy !== 'location' && prefs.teams !== false;
    return out
      .filter((g) => !picked || !byGroup || g.id === picked.id)
      .map((g) => ({ ...g, members: g.members.filter((m) => (!q || `${m.name || ''} ${m.email}`.toLowerCase().includes(q))
        && (!picked || byGroup || (picked.members || []).includes(m.email))
        && (mode !== 'none' || !claimedAll.has(m.email))
        && (!prefs.mine || m.email === me)
        && (!prefs.hideEmpty || days.some((d) => (byCell[`${m.email}|${isoDate(d)}`] || []).length))) }))
      .filter((g) => g.members.length || (g.id && g.canEdit && !q && !prefs.mine))
      .map((g) => ({ ...g, members: [...g.members].sort((a, b) => (b.email === me) - (a.email === me)) }));
  }, [data, empByEmail, groups, query, groupFilter, groupBy, me, prefs.teams, prefs.mine, prefs.hideEmpty, days, byCell, mode, claimedAll]);
  // One team on screen: no group header row (the switcher names it).
  const single = mode !== 'all' && groupBy !== 'location';
  const visibleEmails = useMemo(() => new Set(sections.flatMap((g) => g.members.map((m) => m.email))), [sections]);
  // The week's adherence line for the rows on screen (a manager only; the
  // team filter and search narrow it like the hours).
  const adherence = useMemo(() => {
    if (!managing || !actuals?.people) return null;
    const line = adherenceLine(actuals.people, [...visibleEmails]);
    return line.people && !line.empty ? line.text : null;
  }, [managing, actuals, visibleEmails]);
  const visibleGroupIds = useMemo(() => new Set(sections.filter((g) => g.isGroup).map((g) => g.id)), [sections]);
  const showOpen = !prefs.mine && prefs.open !== false;
  // Open shifts by group: a shift with no groupId (older rows) sits on a
  // top row; a group's own sit on its row.
  const openCells = useMemo(() => {
    const map = {};
    if (!showOpen) return map;
    openAll.forEach((s) => {
      if (mode === 'none') {
        if (s.groupId && groupIdSet.has(s.groupId)) return;
        (map[`|${s.date}`] ||= []).push(s);
        map.__ungrouped = true;
        return;
      }
      const gid = s.groupId && visibleGroupIds.has(s.groupId) ? s.groupId : (s.groupId && groupFilter ? null : '');
      if (gid === null) return;
      if (gid === '' && groupFilter) return;
      (map[`${gid}|${s.date}`] ||= []).push(s);
      if (gid === '') map.__ungrouped = true;
    });
    return map;
  }, [openAll, showOpen, visibleGroupIds, groupFilter, mode, groupIdSet]);
  const shown = useMemo(() => [
    ...(data?.scheduled || []).filter((s) => s.email && visibleEmails.has(s.email) && (!presetFilter || s.shiftId === presetFilter)),
    ...Object.entries(openCells).filter(([k]) => k !== '__ungrouped').flatMap(([, v]) => v),
  ], [data, visibleEmails, presetFilter, openCells]);
  const notes = useMemo(() => {
    const m = {};
    (data?.dayNotes || []).forEach((n) => { if (!n.groupId || visibleGroupIds.has(n.groupId) || !groups.length) m[n.date] = m[n.date] ? `${m[n.date]} · ${n.note}` : n.note; });
    return m;
  }, [data, visibleGroupIds, groups.length]);
  // The weather band per day for the groups on screen (Weather Call).
  const weather = useMemo(() => weatherByDay(data?.weather || [], visibleGroupIds.size ? visibleGroupIds : null,
    Object.fromEntries(groups.map((g) => [g.id, g.name]))), [data, visibleGroupIds, groups]);

  // Each team's people, hours, drafts and open shifts in view - the switcher's numbers.
  const teamNumbers = useMemo(() => {
    if (!data) return { list: [], all: null, none: null };
    const inView = new Set(days.map(isoDate));
    const sched = (data.scheduled || []).filter((x) => inView.has(x.date));
    const known = new Set(Object.keys(empByEmail));
    const statFor = (emails, openOf) => {
      const set = new Set(emails.filter((e) => known.has(e)));
      let min = 0, drafts = 0, open = 0;
      sched.forEach((x) => {
        if (!(x.email ? set.has(x.email) : openOf(x))) return;
        if (x.email && counts(x)) min += paidMinutes(x);
        if (isUnshared(x)) drafts += 1;
        if (!x.email && counts(x)) open += x.openSlots || 1;
      });
      return { people: set.size, min, drafts, open };
    };
    return {
      list: groups.map((g, i) => ({ id: g.id, name: g.name, archived: !!g.archived, color: teamColor(g.id, i), ...statFor(g.members || [], (x) => x.groupId === g.id) })),
      all: statFor([...known], () => true),
      none: statFor(noTeamEmails, (x) => !x.groupId || !groupIdSet.has(x.groupId)),
    };
  }, [data, days, groups, empByEmail, noTeamEmails, groupIdSet]);

  // Paid minutes per person per week, from everything loaded.
  const weekLoad = useMemo(() => {
    const m = {};
    (data?.scheduled || []).forEach((s) => {
      if (!s.email || !counts(s)) return;
      const k = `${s.email}|${isoDate(weekStartOf(new Date(`${s.date}T00:00`), weekStart))}`;
      m[k] = (m[k] || 0) + paidMinutes(s);
    });
    return m;
  }, [data, weekStart]);
  // Not for a contractor (Neil, Oct 28 2026: "this should not come up on a contractor").
  const overWeeks = (email) => (empByEmail[email]?.contractor ? [] : Object.entries(weekLoad).filter(([k, v]) => k.startsWith(`${email}|`) && v > WEEK_LIMIT_MIN).map(([, v]) => v));
  const empWeekMin = (email) => days.reduce((sum, d) => sum + (byCell[`${email}|${isoDate(d)}`] || []).filter(counts).reduce((a, s) => a + paidMinutes(s), 0), 0);
  const dayStats = (d) => {
    const ds = isoDate(d);
    let min = 0, shifts = 0; const people = new Set();
    shown.forEach((s) => { if (s.date === ds && counts(s) && s.email) { min += paidMinutes(s); shifts += 1; people.add(s.email); } });
    return { min, shifts, people: people.size };
  };
  const weekMin = shown.filter((s) => s.email && counts(s)).reduce((a, s) => a + paidMinutes(s), 0);
  const rowEditable = (email) => canManage && (!email || empByEmail[email]?.canEdit !== false);
  const shiftEditable = (s) => canManage && s.canEdit !== false;
  const readOnlyMsg = 'You can view this group, but only its manager or one of its schedulers can change its schedule.';
  const localUnshared = (data?.scheduled || []).filter(isUnshared).length;
  // The server counted before the changes still being saved; theirs are added
  // here (12/29/2026), or removing the only draft read "1 unshared on other
  // teams" until the schedule came back.
  // Only the caller's own to share, as the server counts them.
  const mineUnshared = (d) => (d?.scheduled || []).filter((x) => isUnshared(x) && x.canEdit !== false).length;
  const notCounted = mineUnshared(data) - mineUnshared(rawData);
  const unsharedCount = Number.isFinite(Number(data?.unsharedCount)) && data?.unsharedCount != null ? Math.max(0, Number(data.unsharedCount) + notCounted) : localUnshared;
  // ONE unshared count (Neil, 12/29/2026: the button said 69 while the line
  // under it said "0 Unshared On This Team"). `shareHere` is what Save &
  // Share sends as it opens: the changes the caller may share (the server's
  // own rule, `canEdit`) in the dates on screen, for the team on screen -
  // every team in All Teams and People Without a Team, where the dialog
  // opens on "Every team". The button wears this number; the team line says
  // where the rest are. `unsharedCount` stays the whole schedule's: what
  // Discard throws away and what leaving the Schedule asks about.
  const shareHere = (() => {
    if (!data || !canManage) return 0;
    const team = mode === 'group' ? new Set(groups.find((g) => g.id === groupFilter)?.members || []) : null;
    return (data.scheduled || []).filter((x) => isUnshared(x) && x.canEdit !== false
      && (!team || (x.email ? team.has(x.email) : x.groupId === groupFilter))).length;
  })();

  // ── API actions ────────────────────────────────────────────────────────
  // Undo (10/02): after a delete, move, paste, place or fill, a bar with
  // Undo for five seconds; Undo puts it back through the same API calls.
  const undoTimer = useRef(null);
  const offerUndo = (msg, fn) => {
    clearTimeout(undoTimer.current);
    if (!fn) { setUndo(null); toastOk?.(msg); return; }
    const key = Date.now();
    setUndo({ msg, fn, key });
    undoTimer.current = setTimeout(() => setUndo((u) => (u?.key === key ? null : u)), MOTION.undoMs);
  };
  useEffect(() => () => clearTimeout(undoTimer.current), []);
  // Undo is for the LAST change only (12/29/2026): whatever starts next takes
  // the bar down. It used to stay up through a change that has no Undo of its
  // own (an edit, a share), and Ctrl+Z then took back the change before it -
  // place a shift, edit it, Ctrl+Z, and the whole shift was gone.
  const dropUndo = () => { clearTimeout(undoTimer.current); setUndo(null); };
  // What every handler below answers with (12/29/2026): the server's reply
  // when the work went through (true when the server sent none), and null
  // when it was refused - the toast has said why. A handler never closes the
  // sheet it was called from: the sheet's own button does, once its check has
  // been seen (ScheduleToolbar's answeredThen). Until now each closed the
  // sheet the instant the server answered, so "Shared", "Copied" and "Saved"
  // were never seen, and the sheets had to guess a refusal from still being
  // open a beat later.
  // `inSheet`: the call came from a sheet that stays open when it is refused.
  // The page's toast is drawn UNDER an open sheet, so the reason goes back to
  // the sheet as `{ error }` - the server's own sentence - and the sheet says
  // it above its buttons (PlannerSheet's `error`); no toast nobody could see.
  async function run(fn, { ok, fail, after, undo: undoOf, inSheet = false } = {}) {
    dropUndo();
    setBusy(true);
    try {
      const r = await fn();
      const msg = ok ? (typeof ok === 'function' ? ok(r) : ok) : '';
      const back = undoOf?.(r) || null;
      if (back) offerUndo(msg || 'Done.', back);
      else if (msg) toastOk?.(msg);
      after?.(r);
      load();
      return r ?? true;
    } catch (e) {
      setLeaving(new Set());
      const why = e?.message || fail || 'Something went wrong.';
      if (inSheet) return { error: why };
      toastErr?.(why); return null;
    } finally { setBusy(false); }
  }
  // An instant change (11/04/2026): `change` ({ adds, removes, patches },
  // shiftLive.js) shows at once; `fn` saves it; `settle(r)` is the same kind
  // of change made from the server's answer and lands in `rawData` as the
  // guess leaves, in one render, so nothing flickers. A refusal takes the
  // guess back and says why. The full schedule (warnings, hours, rules) is
  // read again quietly once the saves stop.
  const liveSeq = useRef(0);
  function runLive(change, fn, { ok, fail, settle, undo: undoOf, after, onFail } = {}) {
    dropUndo();
    const key = `live-${++liveSeq.current}`;
    edits.current += 1; flying.current += 1;
    setLive((l) => [...l, { ...change, key }]);
    after?.();
    return new Promise((resolve) => resolve(fn())).then((r) => {
      edits.current += 1;
      const done = settle ? settle(r) : null;
      if (done) setData((d) => applyLive(d, [done]));
      setLive((l) => l.filter((x) => x.key !== key));
      const msg = ok ? (typeof ok === 'function' ? ok(r) : ok) : '';
      const back = undoOf?.(r) || null;
      if (back) offerUndo(msg || 'Done.', back);
      else if (msg) toastOk?.(msg);
      return r;
    }, (e) => {
      setLive((l) => l.filter((x) => x.key !== key));
      setLeaving(new Set());
      sayRefused(change);
      // `onFail` answers true when it has said why itself (the editor, opened
      // again with the reason above its buttons): then no toast - it would sit
      // under the sheet and show, stale, once the sheet closed.
      if (!onFail?.(e)) toastErr?.(e?.message || fail || 'Something went wrong.');
      return null;
    }).finally(() => { flying.current -= 1; syncSoon(); });
  }
  // A save the server refused (12/29/2026): the block that snapped back
  // shakes once, and a shift that never landed rings the day it was meant
  // for - the toast says why, this says where.
  const refusedTimer = useRef(null);
  const refusedIds = useRef(new Set());   // back on the grid, but not new: they shake, they do not pop in
  const sayRefused = (change) => {
    const back = [...(change.removes || []).map((r) => r.id), ...(change.patches || []).map((x) => x.id)];
    const days = back.length ? [] : (change.adds || []).map((x) => `${x.email || ''}|${x.date}`);
    clearTimeout(refusedTimer.current);
    if (back.length && !reduce) {
      refusedIds.current = new Set(back);
      setRefused(new Set(back));
      refusedTimer.current = setTimeout(() => { refusedIds.current = new Set(); setRefused(new Set()); }, MOTION.nudge + 80);
    } else if (days.length) {
      clearTimeout(pulseTimer.current);
      setPulseCells(new Set(days));
      pulseTimer.current = setTimeout(() => setPulseCells(null), 1500);
    }
  };
  useEffect(() => () => clearTimeout(refusedTimer.current), []);
  const undoNow = () => {
    const u = undo; if (!u) return;
    clearTimeout(undoTimer.current); setUndo(null);
    run(u.fn, { ok: 'Undone.', fail: 'Could not undo that.' });
  };
  // Phase 2 (Oct 14): the Share dialog shows a refusal (e.g. "A reason is
  // needed...") in place, so the error comes back to it as well as toasting.
  // What a Share just sent (12/29/2026): the blocks that were dashed and are
  // solid once the schedule comes back pulse once, so the eye sees them land.
  const sharedRef = useRef(null);
  const settleTimer = useRef(null);
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  const publish = async (payload) => {
    let failed = null;
    const waiting = new Set((data?.scheduled || []).filter((x) => isUnshared(x) && !x.pendingDelete).map((x) => x.id));
    const r = await run(() => api.timeSchedPublish(payload).catch((e) => { failed = e; throw e; }), {
    ok: (r) => {
      const bits = [];
      if (r.added) bits.push(`${r.added} new`);
      if (r.updated || r.edited) bits.push(`${r.updated || r.edited} changed`);
      if (r.removed) bits.push(`${r.removed} removed`);
      const told = r.notified ? ` ${r.notified} ${r.notified === 1 ? 'person' : 'people'} notified.` : '';
      if (r.quiet) return r.published ? `Saved to the schedule without notifying anyone: ${bits.length ? bits.join(', ') : `${r.published} shift${r.published !== 1 ? 's' : ''}`}.` : 'Nothing new to save.';
      return r.published ?`Shared with the team: ${bits.length ? bits.join(', ') : `${r.published} shift${r.published !== 1 ? 's' : ''}`}.${told}` : 'Nothing new to share.';
    }, fail: 'Could not share the schedule.', after: (res) => { if (res?.published) sharedRef.current = waiting; } });
    return r ?? (failed ? { error: failed?.message || 'Could not share the schedule.' } : null);
  };
  const pastePayload = (email, date, groupId = '') => ({ employee_email: email, work_date: date, shift_id: copied.shiftId,
    start_hhmm: copied.start, end_hhmm: copied.end, label: copied.label, note: copied.note, break_min: copied.breakMin ?? 0, color: copied.ownColor || '',
    activities: copied.activities || [], group_id: email ? (copied.groupId || '') : (groupId || copied.groupId || ''),
    jobsite: copied.jobsite || '', ...(email ? {} : { open_slots: 1 }) });   // the location travels with the times (12/11/2026)
  // Creates show at once (runLive): the guess is the shift the payload makes.
  const createLive = (payloads, opts = {}) => runLive({ adds: payloads.map((p) => draftFrom(p, presets)) },
    () => Promise.all(payloads.map((p) => api.timeSchedCreate(p))),
    { ...opts, settle: (rs) => ({ adds: (rs || []).filter((r) => r?.id) }) });
  const stillSaving = (s) => { if (!s?.live) return false; toastOk?.('One moment - that shift is still saving.'); return true; };
  const pasteInto = (email, date, groupId = '') => copied && (cut ? pasteCut(email, date) : createLive([pastePayload(email, date, groupId)],
  { ok: 'Shift copied here.', fail: 'Could not paste the shift.', undo: (rs) => (rs?.[0]?.id ? () => api.timeSchedDelete(rs[0].id) : null) }));
  // Ctrl+click several days, then Ctrl+V (Pranshu, Oct 29 2026): one copy in
  // each selected day the user may edit, with one Undo for all of them.
  const pasteMany = (cells) => {
    const at = cells.map((c) => ({ email: c.key.split('|')[0], date: c.key.split('|')[1], groupId: c.groupId })).filter((c) => rowEditable(c.email));
    if (!copied || !at.length) return null;
    return createLive(at.map((c) => pastePayload(c.email, c.date, c.groupId)),
      { ok: `Shift copied into ${at.length} day${at.length === 1 ? '' : 's'}.`, fail: 'Could not paste the shift into every day.',
        undo: (rs) => { const ids = (rs || []).map((r) => r?.id).filter(Boolean); return ids.length ? () => Promise.all(ids.map((id) => api.timeSchedDelete(id))) : null; } });
  };
  // A cut shift moves on its first paste; the clipboard is then empty.
  const pasteCut = (email, date) => { const s0 = copied; setCopied(null); setCut(false); moveShift(s0, email, date, false); };
  // The editor's instant changes - Save, Delete, Assign, Move To Open Shifts
  // (12/29/2026): each shows on the grid the moment it is made (runLive), so
  // the editor leaves at once - through its own exit, the slide out - and the
  // change is seen where the sheet stood. Waiting for a check there would
  // only hold the sheet over a grid that has already changed. These answer
  // null when nothing was started (the shift is still saving), and the editor
  // then stays. A refusal opens the editor again on the same shift - with
  // what was typed or picked (it used to come back empty) - and says the
  // server's reason above its buttons, in place of the toast, which sits
  // under the sheet. `again` makes it a new sheet: the one that asked may
  // still be sliding out. Answers whether it did (false from the grid, where
  // no editor asked and the toast speaks). When a DIFFERENT editor has been
  // opened meanwhile the refused one waits its turn and opens once that one
  // closes: taking its place threw away what was being typed there, and a
  // toast alone would have lost what was typed here.
  const panelNow = useRef(null);
  useEffect(() => { panelNow.current = panel; });
  const refusedEditors = useRef([]);
  const reopen = (was, error = '', more = null) => {
    if (!was) return false;
    const next = { ...was, cell: { ...was.cell, error, ...more }, again: (was.again || 0) + 1 };
    if (panelNow.current && panelNow.current !== was) refusedEditors.current.push(next);
    else setPanel(next);
    return true;
  };
  useEffect(() => {
    if (!panel && refusedEditors.current.length) setPanel(refusedEditors.current.shift());
  }, [panel]);
  const saveCell = (payload) => {
    const was = panel;
    const opts = { ok: (r) => (r?.hasChanges ? 'Change saved. The team sees it once you share.' : 'Shift saved.'), fail: 'Could not save.',
      onFail: (e) => reopen(was, e?.message || 'Could not save.', { retry: payload }) };
    if (!payload.id) return createLive([payload], { ...opts, ok: 'Shift saved.' });
    const s = (data?.scheduled || []).find((x) => x.id === payload.id);
    // Gone while the editor was open (someone removed or moved it): say so in the editor - Save used to do nothing at all.
    if (!s) { reopen(was, 'This shift is no longer on the schedule, so it cannot be changed. Close this and add it again.', { retry: payload }); return null; }
    if (stillSaving(s)) return null;
    return runLive({ patches: [{ id: s.id, fields: editedFields(s, payload) }] }, () => api.timeSchedUpdate(payload.id, payload),
      { ...opts, settle: (r) => (r?.id ? { adds: [r] } : null) });
  };
  const deleting = useRef(new Set());   // on their way out: a second press on the same shift asks for nothing
  const delCell = (id) => {
    const s = (data?.scheduled || []).find((x) => x.id === id);
    if (stillSaving(s) || deleting.current.has(id)) return null;
    deleting.current.add(id);
    dropUndo();   // now, not when the block's exit has played
    const pending = !!(s && (s.published || s.hasChanges));
    // A draft shrinks out before it goes (12/29/2026): the m-leave class was
    // defined and never put on a block, so a removed shift just vanished. A
    // shared shift stays, struck through, until the next share - no exit.
    const gone = () => setLeaving((l) => { if (!l.has(id)) return l; const n = new Set(l); n.delete(id); return n; });
    const exit = !pending && !reduce && s ? new Promise((res) => { setLeaving((l) => new Set(l).add(id)); setTimeout(res, MOTION.pop); }) : Promise.resolve();
    // The save starts at once; only the block's going waits for its exit.
    const call = Promise.resolve().then(() => api.timeSchedDelete(id)); call.catch(() => {});
    return exit.then(() => runLive({ removes: [{ id, pending }] }, () => call, {
      ok: (r) => (r?.pending ? "Marked for removal. It stays on the team's schedule until you share." : 'Shift removed.'), fail: 'Could not remove.',
      undo: (r) => (!s ? null : r?.pending ? (s.hasChanges ? null : () => api.timeSchedDiscard(id)) : () => api.timeSchedCreate(createPayload(s))),
      settle: (r) => ({ removes: [{ id, pending: !!r?.pending }] }),
    })).finally(() => { deleting.current.delete(id); gone(); });
  };
  const discardCell = (id) => run(() => api.timeSchedDiscard(id), { ok: (r) => (r?.gone ? 'Shift removed. This person has left.' : 'Changes discarded.'), fail: 'Could not discard the changes.', inSheet: true });
  // An open shift given to a person - the panel's Assign, a drop on their
  // day, Assign To in its menu - shows at once like every other change
  // (12/29/2026). Undo only for an open shift the team has not seen: the
  // person's draft goes and the spot comes back as it was. A SHARED open
  // shift gave up its spot the moment it was assigned (the server's rule,
  // assign_open_shift), and putting it back could only make a new draft -
  // not what the team had - so that one has no Undo.
  const assignOpen = (id, email) => {
    const s = (data?.scheduled || []).find((x) => x.id === id);
    if (!s || !email || stillSaving(s)) return null;
    const was = panel;
    const draft = s.published === false && !s.hasChanges;
    const slots = Math.max(1, Number(s.openSlots) || 1);
    return runLive(assignedTo(s, email), () => api.timeSchedAssign(id, email), {
      ok: `Assigned to ${names[email] || nameOf(email)} as a draft. They see it once you share.`, fail: 'Could not assign.',
      onFail: (e) => reopen(was, e?.message || 'Could not assign.', { assignee: email }),
      settle: (r) => (r?.id ? assignedTo(s, email, r) : null),
      undo: (r) => (!r?.id || !draft ? null : async () => {
        await api.timeSchedDelete(r.id);
        if (slots > 1) await api.timeSchedUpdate(id, createPayload(s));
        else await api.timeSchedCreate(createPayload(s));
      }) });
  };
  const moveShift = (s, email, date, duplicate) => {
    if (!duplicate && s.email === email && s.date === date) return null;
    if (stillSaving(s)) return null;
    return runLive(movedTo(s, email, date, duplicate), () => api.timeSchedMove(s.id, { employee_email: email, work_date: date, duplicate }), {
      ok: (r) => (duplicate ? 'Shift copied here as a draft.' : !email ? 'Moved to open shifts.' : r?.sourcePending ? 'Shift moved. The team keeps the original until you share.' : 'Shift moved.'),
      fail: 'Could not move the shift.',
      settle: (r) => (r?.shift ? { adds: [r.shift], removes: duplicate || r.moved === false ? [] : [{ id: s.id, pending: !!r.sourcePending }] } : null),
      undo: (r) => (!r?.shift?.id || (!duplicate && s.hasChanges) ? null : async () => {
        await api.timeSchedDelete(r.shift.id);
        if (duplicate) return;
        if (r.sourcePending) await api.timeSchedDiscard(s.id);
        else await api.timeSchedCreate(createPayload(s));
      }) });
  };
  const placePreset = (p, email, date, groupId = '') => createLive([{ employee_email: email, work_date: date, shift_id: p.id, group_id: groupId, ...(email ? {} : { open_slots: 1 }) }],
    { ok: `${p.name || p.code} placed as a draft.`, fail: 'Could not place the shift.', undo: (rs) => (rs?.[0]?.id ? () => api.timeSchedDelete(rs[0].id) : null) });
  // Fill usual hours for some people across the visible dates (one bulk call
  // per shift type); Undo removes exactly the drafts it made. Answers how
  // many shifts it placed, null when it could not.
  async function fillUsual(emails, who, opts = {}) {
    const from = opts.start_date || start, to = opts.end_date || end;
    const byPreset = {};
    emails.forEach((e) => { const p = usualOf(e); if (p) (byPreset[p.id] ||= { p, emails: [] }).emails.push(e); });
    const batches = Object.values(byPreset);
    // From the Fill sheet (`inSheet`) a refusal goes back to the sheet, which says it in place - as `run` does.
    const refuse = (why) => { if (opts.inSheet) return { error: why }; toastErr?.(why); return null; };
    if (!batches.length) return refuse(`${who} ${emails.length === 1 ? 'has' : 'have'} no usual hours yet. Set them from a person's ⋯ menu.`);
    const before = new Set((data?.scheduled || []).map((x) => x.id));
    setBusy(true);
    try {
      let made = 0, holidays = 0;
      for (const b of batches) {
        const r = await api.timeSchedBulk({ shift_id: b.p.id, emails: b.emails, start_date: from, end_date: to, weekdays: presetWeekdays(b.p),
          skip_timeoff: opts.skip_timeoff ?? true, skip_holidays: opts.skip_holidays ?? true, overwrite: !!opts.overwrite });
        made += Number(r?.created) || 0;
        holidays += Number(r?.holidaySkipped) || 0;
      }
      const next = await api.timeSchedule(start, end);
      if (next) setData(next);
      const set = new Set(emails);
      const ids = (next?.scheduled || []).filter((x) => !before.has(x.id) && set.has(x.email) && x.published === false).map((x) => x.id);
      const off = holidays ? ` Left ${holidays} company holiday${holidays === 1 ? '' : 's'} empty.` : '';
      const msg = made ? `Placed ${made} shift${made === 1 ? '' : 's'} from usual hours for ${who}.${off}`
        : `Nothing to fill - every usual day for ${who} already has a shift, time off or a company holiday.`;
      // A fill that replaced shifts cannot be put back by deleting what it made.
      offerUndo(msg, ids.length && !opts.overwrite ? async () => { for (const id of ids) await api.timeSchedDelete(id); } : null);
      return made;
    } catch (e) { return refuse(e?.message || 'Could not fill the usual hours.'); }
    finally { setBusy(false); }
  }
  // For a button that carries its own answer (ui/LoadingButton), `answered`
  // (ScheduleToolbar) reads these replies: a call that failed (`run` and
  // fillUsual answer null, having said why) rolls the button back with a
  // nudge; one that did nothing rolls back quietly.
  const copyLastWeek = (g) => run(() => api.timeSchedCopy({ source_start: addDaysIso(start, -7), source_end: addDaysIso(start, -1), target_start: start, weeks: 1,
    include_open: !g?.id, include_notes: true, include_activities: true, skip_timeoff: true, skip_holidays: true, overwrite: false, include_timeoff: false, ...(g?.id ? { group_id: g.id } : {}) }), {
    ok: (r) => (r?.created ? `Copied ${r.created} shift${r.created === 1 ? '' : 's'} from last week as drafts. Share to send them.` : 'Last week had no shifts to copy.'),
    fail: 'Could not copy last week.' });
  const recolor = (s, color) => {
    if (stillSaving(s)) return null;
    const payload = { employee_email: s.email, work_date: s.date, shift_id: s.shiftId, start_hhmm: s.start, end_hhmm: s.end,
      label: s.label, note: s.note, break_min: s.breakMin ?? 0, activities: s.activities || [], color, group_id: s.groupId || '', ...(s.email ? {} : { open_slots: s.openSlots || 1 }) };
    return runLive({ patches: [{ id: s.id, fields: editedFields(s, payload) }] }, () => api.timeSchedUpdate(s.id, payload),
      { ok: 'Color changed.', fail: 'Could not change the color.', settle: (r) => (r?.id ? { adds: [r] } : null) });
  };
  const setUsual = (email, shiftId) => run(() => api.timeShiftAssign({ shift_id: shiftId || '', emails: [email] }),
    { ok: shiftId ? `${names[email]} is on ${presets.find((p) => p.id === shiftId)?.name || 'that shift type'} as their usual hours.` : `${names[email]} has no usual hours now.`, fail: 'Could not change the usual hours.' });
  const saveTimeOff = (payload, approve) => run(async () => { const r = await api.timeOffOnBehalf(payload); if (approve) await api.timeOffDecide(r.id, { status: 'approved', note: '' }); return r; },
    { ok: approve ? `Time off added for ${names[payload.employee_email] || nameOf(payload.employee_email)}.` : `Time-off request added for ${names[payload.employee_email] || nameOf(payload.employee_email)} - decide it in Approvals.`, fail: 'Could not add the time off.', inSheet: true });
  const saveDayNote = (date, note, groupId) => run(() => api.timeSchedDayNote({ work_date: date, note, ...(groupId ? { group_id: groupId } : {}) }),
    { ok: note.trim() ? 'Day note saved.' : 'Day note removed.', fail: 'Could not save the note.', inSheet: true });
  // The Import sheet closes itself when every row came in, and stays, with the rows that were skipped, when some did not.
  const importRows = (rows) => run(() => api.timeSchedImport({ rows }), { ok: (x) => `Added ${x.created} shift${x.created === 1 ? '' : 's'} as drafts.${x.errorCount ? ` ${x.errorCount} row${x.errorCount === 1 ? '' : 's'} skipped.` : ''} Share to send them.`, fail: 'Could not import the schedule.', inSheet: true });
  const copySchedule = (payload) => run(() => api.timeSchedCopy(payload), {
    ok: (r) => {
      const bits = [`Copied ${r.created} shift${r.created !== 1 ? 's' : ''} to ${formatDate(r.targetStart)} - ${formatDate(r.targetEnd)} as drafts`];
      if (r.replaced) bits.push(`replaced ${r.replaced}`);
      if (r.skipped) bits.push(`kept ${r.skipped} existing`);
      if (r.timeoffSkipped) bits.push(`skipped ${r.timeoffSkipped} on time off`);
      if (r.holidaySkipped) bits.push(`skipped ${r.holidaySkipped} on company holidays`);
      if (r.timeoffCopied) bits.push(`${r.timeoffCopied} time-off request${r.timeoffCopied !== 1 ? 's' : ''} to approve in Approvals`);
      return `${bits.join(' · ')}. Share to send them.`;
    }, fail: 'Could not copy the schedule.', inSheet: true });
  const clearSchedule = (payload) => run(() => api.timeSchedClear(payload), {
    ok: (r) => { const bits = []; if (r.removed) bits.push(`${r.removed} draft${r.removed !== 1 ? 's' : ''} removed`); if (r.pending) bits.push(`${r.pending} shared shift${r.pending !== 1 ? 's' : ''} marked for removal until you share`); return bits.length ? `${bits.join(' · ')}.` : 'There were no shifts to clear.'; },
    fail: 'Could not clear the schedule.', inSheet: true });
  const bulkAssign = (payload) => run(() => api.timeSchedBulk(payload), {
    ok: (r) => { const bits = [`Placed ${r.created} shift${r.created !== 1 ? 's' : ''} across ${r.people} ${r.people === 1 ? 'person' : 'people'}`]; if (r.replaced) bits.push(`replaced ${r.replaced}`); if (r.skipped) bits.push(`kept ${r.skipped} existing`); if (r.timeoffSkipped) bits.push(`skipped ${r.timeoffSkipped} on time off`); if (r.holidaySkipped) bits.push(`skipped ${r.holidaySkipped} on company holidays`); return `${bits.join(' · ')}.`; },
    fail: 'Could not fill the schedule.', inSheet: true });
  // Fill Automatically: each person's usual hours, or one shift type for all.
  const fillAuto = (payload) => (payload.usual
    ? fillUsual(payload.emails, groupFilter ? (groups.find((g) => g.id === groupFilter)?.name || 'the team') : 'everyone in view', { ...payload, inSheet: true })
    : bulkAssign(payload));
  // Discard (Neil, Oct 28 2026): everything not shared yet goes - new drafts
  // deleted, edited and removed shifts back to what the team sees. A group id
  // narrows it to one team; no dates = every week.
  const discardEverything = (groupId = '') => run(() => api.timeSchedDiscardAll({ include_drafts: true, ...(groupId ? { group_id: groupId } : {}) }),
    { ok: (r) => (r.discarded ? `Discarded ${r.discarded} unsaved change${r.discarded === 1 ? '' : 's'}.` : 'There was nothing to discard.'), fail: 'Could not discard the changes.' });
  // Hold to confirm (Neil, Oct 30 2026; here 12/29/2026): a discard cannot be
  // taken back, and it reaches every week and every team, so it is held
  // inside the dialog that says what goes. The dialog waits for the server
  // and shows a refusal under the button.
  function discardAll() {
    return dialog.confirm(`Discard ${unsharedCount} unsaved change${unsharedCount === 1 ? '' : 's'}? New shifts you placed are removed, and edited or removed shifts go back to what the team sees now. Shifts of someone who has left are removed for good. This covers every week, not just the one on screen.`,
      { title: 'Discard Changes', confirmText: 'Discard', doneText: 'Discarded', hold: true, holdIcon: RotateCcw, danger: true,
        onConfirm: async () => {
          dropUndo();
          const r = await api.timeSchedDiscardAll({ include_drafts: true });
          toastOk?.(r?.discarded ? `Discarded ${r.discarded} unsaved change${r.discarded === 1 ? '' : 's'}.` : 'There was nothing to discard.');
          load();
        } });
  }
  async function teamAction(g, action) {
    const group = groups.find((x) => x.id === g.id) || g;
    if (action === 'rename') {
      const name = await dialog.prompt('Group name', { title: 'Rename Group', defaultValue: group.name, required: true, confirmText: 'Rename' });
      if (name && name.trim() && name.trim() !== group.name) run(() => api.timeShiftGroupMeta(group.id, { name: name.trim() }), { ok: 'Group renamed.', fail: 'Could not update the group.' });
    } else if (action === 'archive') {
      run(() => api.timeShiftGroupMeta(group.id, { archived: !group.archived }), { ok: group.archived ? `${group.name} restored.` : `${group.name} archived. Find it under Archived Groups.`, fail: 'Could not update the group.' });
      if (!group.archived && groupFilter === group.id) { setTeamPick(null); try { localStorage.removeItem(teamKey); } catch { /* */ } }
    } else if (action === 'reorder') setOpen('reorder');
    else if (action === 'manage') window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'admin-console', sub: 'shifts' } }));
    else if (action === 'delete') {
      // Held too (12/29/2026): the group cannot be brought back.
      await dialog.confirm(`Delete the group ${group.name}? Its people stay on the schedule; only the group goes.`,
        { title: 'Delete Group', confirmText: 'Delete', doneText: 'Deleted', hold: true, danger: true,
          onConfirm: async () => {
            await api.timeShiftGroupDelete(group.id);
            if (groupFilter === group.id) { setTeamPick(null); setFrozenDefault(null); try { localStorage.removeItem(teamKey); } catch { /* */ } }
            toastOk?.('Group deleted.');
            load();
          } });
    }
  }
  const saveOrder = (ids) => run(() => api.timeShiftGroupOrder(ids).catch((e) => (e?.status === 404 ? api.timeShiftGroupReorder(ids) : Promise.reject(e))), { ok: 'Group order saved.', fail: 'Could not save the order.', inSheet: true });

  // ── Clipboard, menus, keyboard ─────────────────────────────────────────
  const copyShift = (s, asCut = false) => {
    setCopied(s); setCut(asCut);
    toastOk?.(asCut ? 'Shift cut. Select a day and press Ctrl+V to move it there.' : 'Shift copied. Select a day and press Ctrl+V, or double-click an empty day.');
  };
  const openShiftEditor = (s, email, ds) => {
    // Whether a shift may be changed is the SERVER's answer (`canEdit` on the
    // shift: the caller's own people, an open shift they posted, and - since
    // 12/29/2026 - the open shifts of a team they are a named Scheduler on).
    // The screen adds no rule of its own: a line here used to say "only they
    // or an administrator can change it", which the server no longer holds.
    // A shift the server calls read-only opens its details; a refusal the
    // server gives on a save is shown in its own words (the toast).
    if (!shiftEditable(s)) { setDetails({ x: 200, y: 200, shift: s, readOnly: true }); return; }
    // Not before its first save is back (12/29/2026): the block on screen is a
    // stand-in until then, and an editor opened on it could never save.
    if (stillSaving(s)) return;
    // The shift being edited is the selected one (12/29/2026): opened from its
    // menu it was not, and nothing behind the sheet said which shift it was.
    setSel({ key: `${email || ''}|${ds}`, groupId: s.groupId || '', shiftId: s.id });
    setPanel({ cell: { email: email || '', date: ds, existing: s, groupId: s.groupId || '' }, mode: 'shift' });
  };
  // The history an empty cell still has, fetched when its menu opens and
  // put on the menu when the API has entries (lazy; nothing on a failure).
  const historyFor = (email, date) => {
    if (!email || !date) return;
    Promise.resolve().then(() => api.timeSchedCellHistory?.(email, date))
      .then((r) => {
        const entries = Array.isArray(r?.entries) ? r.entries : [];
        if (!entries.length) return;
        setMenu((m) => (m && !m.shift && m.email === email && m.date === date ? { ...m, history: entries } : m));
      })
      .catch(() => {});
  };
  function menuAction(action, arg) {
    const m = menu; setMenu(null);
    if (!m) return;
    const s = m.shift;
    if (action === 'history') { setCellHistory({ email: m.email, date: m.date, entries: m.history || [] }); return; }
    if (action === 'edit') openShiftEditor(s, s.email, s.date);
    else if (action === 'details') setDetails({ x: m.x, y: m.y, shift: s, readOnly: !shiftEditable(s) });
    else if (action === 'add') setPanel({ cell: { email: m.email, date: m.date, groupId: m.groupId }, mode: 'shift' });
    else if (action === 'place') placePreset(arg, m.email, m.date, m.groupId);
    else if (action === 'timeoff') setPanel({ cell: { email: m.email, date: m.date }, mode: 'timeoff' });
    else if (action === 'color') recolor(s, arg);
    else if (action === 'toOpen') moveShift(s, '', s.date, false);
    else if (action === 'assign') assignOpen(s.id, arg);
    else if (action === 'copy') copyShift(s);
    else if (action === 'paste') pasteInto(m.email, m.date, m.groupId);
    else if (action === 'delete') delCell(s.id);
  }
  // Who an open shift can go to from its menu (12/29/2026): its team's
  // people (everyone on screen for one with no team) the caller may schedule
  // who are free that day - no shift, no whole day off, no company holiday.
  const freeFor = (s) => {
    if (!s || s.email) return [];
    const team = s.groupId ? groups.find((g) => g.id === s.groupId) : null;
    const pool = team ? (team.members || []) : [...visibleEmails];
    const busyThatDay = new Set((data?.scheduled || []).filter((x) => x.email && x.date === s.date && !x.pendingDelete).map((x) => x.email));
    return pool.filter((em) => empByEmail[em] && rowEditable(em) && !busyThatDay.has(em)
      && !dayFullyOff(offOn(em, s.date)) && !holOn(em, s.date))
      .map((em) => ({ email: em, name: names[em] || nameOf(em) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  function personAction(action, arg) {
    const m = personMenu; setPersonMenu(null);
    if (!m) return;
    if (action === 'add') setPanel({ cell: { email: m.emp.email, date: start, groupId: m.group?.id || '' }, mode: 'shift' });
    else if (action === 'timeoff') setPanel({ cell: { email: m.emp.email, date: start }, mode: 'timeoff' });
    else if (action === 'usual') setUsual(m.emp.email, arg);
    else if (action === 'fill') fillUsual([m.emp.email], m.emp.name);
    else if (action === 'offSchedule') takeOffSchedule(m.emp);
  }
  // On the Schedule (Neil, 11/03/2026): off = the person leaves every part of
  // scheduling and their shifts from today on become open slots; the Undo
  // puts those slots back on them. Their team memberships are kept.
  async function takeOffSchedule(emp) {
    const today = todayIso();
    const n = (data?.scheduled || []).filter((s) => s.email === emp.email && s.date >= today && !s.pendingDelete).length;
    // Only the loaded weeks are counted here, so the count is "in view"; the
    // server's toast after it gives the full number.
    const tail = !n ? `Any shifts they have from ${formatDate(today)} on become open slots.`
      : `Their shifts from ${formatDate(today)} on become open slots (${n} in view).`;
    const ok = await dialog.confirm(`Take ${emp.name} off the schedule? ${tail} You can put them back any time.`,
      { title: 'Take Off the Schedule', confirmText: 'Take Off' });
    if (!ok) return;
    run(() => api.setOnSchedule(emp.email, false), {
      ok: (r) => `${emp.name} is off the schedule.${r?.openedCount ? ` ${r.openedCount === 1 ? '1 shift is' : `${r.openedCount} shifts are`} now open.` : ''}`,
      fail: 'Could not take them off the schedule.',
      undo: (r) => () => api.undoOffSchedule(emp.email, r?.openedShiftIds || []),
    });
  }
  const putBackOnSchedule = (p) => run(() => api.setOnSchedule(p.email, true),
    { ok: `${p.name} is back on the schedule.`, fail: 'Could not put them back on the schedule.' });
  const openMenu = (e, ctx) => {
    if (!canManage) return;
    e.preventDefault(); e.stopPropagation();
    if (ctx.shift ? !shiftEditable(ctx.shift) : !rowEditable(ctx.email)) return;
    setMenu({ x: e.clientX, y: e.clientY, ...ctx, shift: ctx.shift && !ctx.shift.pendingDelete ? ctx.shift : null });
    if (!ctx.shift) historyFor(ctx.email, ctx.date);
  };
  // Long-press on a touch screen opens the same menu (Teams parity); the
  // press is cancelled by moving or lifting the finger first.
  const longPress = (e, ctx) => {
    if (!canManage || e.pointerType !== 'touch') return;
    e.stopPropagation();   // the cell under a shift must not restart the press with its own context
    clearTimeout(pressRef.current?.timer);
    const at = { x: e.clientX, y: e.clientY };
    const timer = setTimeout(() => {
      pressRef.current = null;
      if (ctx.shift ? !shiftEditable(ctx.shift) : !rowEditable(ctx.email)) return;
      setMenu({ x: at.x, y: at.y, ...ctx, shift: ctx.shift && !ctx.shift.pendingDelete ? ctx.shift : null });
      if (!ctx.shift) historyFor(ctx.email, ctx.date);
    }, LONG_PRESS_MS);
    const cancel = () => { clearTimeout(timer); window.removeEventListener('pointerup', cancel); window.removeEventListener('pointermove', move); };
    const move = (ev) => { if (Math.hypot(ev.clientX - at.x, ev.clientY - at.y) > 10) cancel(); };
    window.addEventListener('pointerup', cancel);
    window.addEventListener('pointermove', move);
    pressRef.current = { timer };
  };
  const keysRef = useRef(null);
  useEffect(() => { keysRef.current = { copied, cut, canManage, copyShift, pasteInto, pasteMany, sel, setSel, setCopied, setCut, byCell, scheduled: data?.scheduled || [], undo, undoNow }; });
  useEffect(() => {
    const onKey = (e) => {
      const k = keysRef.current;
      if (!k?.canManage) return;
      if (e.target?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && (k.sel || k.copied)) { k.setSel(null); k.setCopied(null); k.setCut(false); return; }
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (window.getSelection?.()?.toString()) return;
      const key = (e.key || '').toLowerCase();
      const hover = hoverRef.current;
      // The selected shift, else the first shift of the selected day, else the one under the mouse.
      const selShift = k.sel?.shiftId ? k.scheduled.find((x) => x.id === k.sel.shiftId)
        : k.sel ? (k.byCell[k.sel.key] || []).find((x) => !x.pendingDelete) : null;
      const shift = selShift || (!k.sel ? hover.shift : null);
      const at = k.sel ? { email: k.sel.key.split('|')[0], date: k.sel.key.split('|')[1], groupId: k.sel.groupId || '' } : hover.cell;
      // Ctrl+Z takes back the last change while its Undo bar is up (12/29/2026).
      if (key === 'z' && !e.shiftKey && k.undo) { e.preventDefault(); k.undoNow(); return; }
      if ((key === 'c' || key === 'x') && shift && !shift.pendingDelete) { e.preventDefault(); k.copyShift(shift, key === 'x'); }
      else if (key === 'v' && k.copied && k.sel?.cells?.length > 1 && !k.cut) { e.preventDefault(); k.pasteMany(k.sel.cells); }
      else if (key === 'v' && at && k.copied) { e.preventDefault(); k.pasteInto(at.email, at.date, at.groupId); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const hoverCell = (email, date, groupId) => ({
    onMouseEnter: () => { hoverRef.current.cell = { email, date, groupId }; },
    onMouseLeave: () => { hoverRef.current.cell = null; },
    onFocus: () => { hoverRef.current.cell = { email, date, groupId }; },
  });
  const hoverShift = (s) => ({
    onMouseEnter: () => { hoverRef.current.shift = s; },
    onMouseLeave: () => { hoverRef.current.shift = null; },
    onFocus: () => { hoverRef.current.shift = s; },
  });

  // ── Drag and drop (pointer events: mouse and pen; touch long-presses) ──
  // Drop = move, Ctrl/Alt-drop = copy. A person's shift can go to anyone or
  // to an Open Shifts row. An open shift moves along the Open Shifts row, or
  // - dropped on a person's day, the SAME day - is assigned to them
  // (12/29/2026; another day is refused, since Assign keeps the shift's date).
  const accepts = (payload, email, ds) => !!payload && rowEditable(email) && (!!payload.email || !email || ds === payload.date);
  const fillsOpen = (payload, email) => !payload.email && !!email;
  const dropAt = (x, y) => document.elementFromPoint?.(x, y)?.closest?.('[data-drop]') ?? null;
  const beginDrag = (e, payload) => {
    const btn = e.target.closest?.('button');
    if (!canManage || e.pointerType === 'touch' || e.button !== 0 || (btn && btn !== e.currentTarget)) return;
    e.preventDefault();
    const from = { x: e.clientX, y: e.clientY };
    let moved = false;
    const label = `${saidName(payload) || 'Shift'} ${shiftTimeText(payload)}`;
    const move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - from.x, ev.clientY - from.y) < 5) return;
      if (!moved) { moved = true; setDrag(payload); document.body.classList.add('sched-dragging'); }
      const el = dropAt(ev.clientX, ev.clientY);
      const key = el?.getAttribute('data-drop');
      const ok = key != null && accepts(payload, ...key.split('|'));
      const assign = ok && fillsOpen(payload, key.split('|')[0]);
      // The label under the pointer says what a drop here will do.
      setGhost({ x: ev.clientX, y: ev.clientY, label, copy: !assign && !!(ev.ctrlKey || ev.altKey), assign: assign ? (names[key.split('|')[0]] || 'them') : '' });
      setDropKey(ok ? key : '');
    };
    const up = (ev) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('sched-dragging');
      setGhost(null); setDrag(null); setDropKey('');
      if (!moved) return;
      suppressClick.current = true;
      setTimeout(() => { suppressClick.current = false; }, 0);
      const el = dropAt(ev.clientX, ev.clientY);
      const key = el?.getAttribute('data-drop');
      if (key == null) return;
      const [email, ds] = key.split('|');
      if (!accepts(payload, email, ds)) return;
      if (fillsOpen(payload, email)) assignOpen(payload.id, email);
      else moveShift(payload, email, ds, !!(ev.ctrlKey || ev.altKey));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const dragProps = (s) => (shiftEditable(s) && !s.pendingDelete ? { onPointerDown: (e) => beginDrag(e, s) } : {});
  const dropProps = (email, ds) => ({ 'data-drop': `${email}|${ds}` });
  const clickable = (fn) => (e) => { if (suppressClick.current) { e.stopPropagation(); return; } fn(e); };

  // ── Stretch to copy (Neil, 11/04/2026) ─────────────────────────────────
  // Pull a shift's left or right edge across the days beside it, like
  // filling cells in Excel: on release it is copied, as a draft, into every
  // day it was pulled over that has nothing on it yet, in one instant
  // change with one Undo. Only along the shift's own row - the column under
  // the pointer decides, so the pointer may drift above or below the row.
  const [stretch, setStretch] = useState(null);   // { keys: Set('email|date') } while pulling
  const beginStretch = (e, s, side) => {
    if (!canManage || e.pointerType === 'touch' || e.button !== 0 || !s.email) return;
    e.preventDefault(); e.stopPropagation();
    const cell = e.currentTarget.closest?.('[data-cell]');
    const row = cell?.getAttribute('data-r');
    const iso = days.map(isoDate);
    const from = iso.indexOf(s.date);
    if (row == null || from < 0) return;
    const cols = [...(rootRef.current || document).querySelectorAll(`[data-cell][data-r="${row}"]`)]
      .map((el) => ({ ds: (el.getAttribute('data-cell') || '').split('|')[1], box: el.getBoundingClientRect() }))
      .filter((c) => iso.includes(c.ds));
    let span = [];
    document.body.classList.add('sched-stretching');
    const move = (ev) => {
      const hit = cols.find((c) => ev.clientX >= c.box.left && ev.clientX < c.box.right)
        || (ev.clientX < (cols[0]?.box.left ?? 0) ? cols[0] : cols[cols.length - 1]);
      const at = hit ? iso.indexOf(hit.ds) : from;
      const to = side === 'right' ? Math.max(at, from) : Math.min(at, from);
      span = iso.slice(Math.min(from, to), Math.max(from, to) + 1).filter((d) => d !== s.date);
      setStretch(span.length ? { keys: new Set(span.map((d) => `${s.email}|${d}`)) } : null);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('sched-stretching');
      setStretch(null);
      if (!span.length) return;
      suppressClick.current = true;
      setTimeout(() => { suppressClick.current = false; }, 0);
      copyAcross(s, span);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const copyAcross = (s, dates) => {
    const free = dates.filter((d) => !(byCell[`${s.email}|${d}`] || []).some((x) => !x.pendingDelete));
    const taken = dates.length - free.length;
    if (!free.length) { toastOk?.(`${taken === 1 ? 'That day already has' : 'Those days already have'} a shift - nothing copied.`); return; }
    const skip = taken ? ` Skipped ${taken} day${taken === 1 ? '' : 's'} that already had one.` : '';
    createLive(free.map((d) => ({ ...createPayload(s), work_date: d })), {
      ok: `Shift copied to ${free.length} more day${free.length === 1 ? '' : 's'} as drafts.${skip}`, fail: 'Could not copy the shift to every day.',
      undo: (rs) => { const ids = (rs || []).map((r) => r?.id).filter(Boolean); return ids.length ? () => Promise.all(ids.map((id) => api.timeSchedDelete(id))) : null; } });
  };
  const stretchProps = (s) => (s.email && shiftEditable(s) && !s.pendingDelete && !s.live && rowEditable(s.email)
    ? (side) => ({ onPointerDown: (e) => beginStretch(e, s, side) }) : null);
  const dropStyle = (email, ds) => (dropKey === `${email}|${ds}` || stretch?.keys.has(`${email}|${ds}`)
    ? { outline: '2px dashed var(--wk-brand)', outlineOffset: -3, background: 'var(--wk-brand-tint)' } : {});
  // Drag a person onto another group's header: they join it and leave the
  // one they were dragged from (when you may change both).
  const canMovePeople = canManage && groupBy === 'group' && prefs.teams !== false && groups.some((g) => g.canEdit);
  const personDragProps = (emp, from) => (canMovePeople && from.isGroup ? {
    onPointerDown: (e) => {
      if (e.pointerType === 'touch' || e.button !== 0 || e.target.closest?.('button')) return;
      e.preventDefault();
      const at = { x: e.clientX, y: e.clientY };
      let moved = false;
      const teamAt = (x, y) => document.elementFromPoint?.(x, y)?.closest?.('[data-team]')?.getAttribute('data-team') ?? null;
      const target = (id) => groups.find((g) => g.id === id && g.canEdit && id !== from.id);
      const move = (ev) => {
        if (!moved && Math.hypot(ev.clientX - at.x, ev.clientY - at.y) < 5) return;
        if (!moved) { moved = true; document.body.classList.add('sched-dragging'); }
        setGhost({ x: ev.clientX, y: ev.clientY, label: emp.name });
        const id = teamAt(ev.clientX, ev.clientY);
        setDropKey(id && target(id) ? `team:${id}` : '');
      };
      const up = (ev) => {
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
        document.body.classList.remove('sched-dragging');
        setGhost(null); setDropKey('');
        if (!moved) return;
        const to = target(teamAt(ev.clientX, ev.clientY));
        if (!to) return;
        run(async () => { await api.timeShiftGroupMembers(to.id, { add: [emp.email] }); if (from.id && from.canEdit) await api.timeShiftGroupMembers(from.id, { remove: [emp.email] }); },
          { ok: `${emp.name} moved to ${to.name}.`, fail: 'Could not move them.' });
      };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    },
    title: 'Drag onto a group to move them', style: { cursor: 'grab' },
  } : {});

  // ── Export, print ──────────────────────────────────────────────────────
  const presetName = (id) => { const p = presets.find((x) => x.id === id); return p ? (p.code || p.name) : ''; };
  const groupName = (id) => groups.find((g) => g.id === id)?.name || '';
  // A shift's name where its hours stand right beside it (the Copied line,
  // the label a dragged shift carries): its type's name, else its own label,
  // and neither when it only repeats the team and those hours - the rule the
  // block follows (12/29/2026, shiftLib.typeNameOnBlock).
  const saidName = (s) => typeNameOnBlock(s.shiftName || s.label || '', groupName(s.groupId));
  async function exportSchedule() {
    const rows = [...shown].sort((a, b) => a.date.localeCompare(b.date) || (names[a.email] || '~').localeCompare(names[b.email] || '~') || a.start.localeCompare(b.start));
    try {
      await exportExcel({
        title: 'Schedule', filename: `schedule-${start}-to-${end}.xlsx`, rows,
        columns: [
          { header: 'Date', get: (s) => formatDate(s.date), width: 12 },
          { header: 'Day', get: (s) => formatWeekday(s.date, 'short'), width: 6 },
          { header: 'Employee', get: (s) => (s.email ? names[s.email] || nameOf(s.email) : 'Open Shift'), width: 24 },
          { header: 'Email', get: (s) => s.email, width: 28 },
          { header: 'Group', get: (s) => groupName(s.groupId), width: 16 },
          { header: 'Shift Type', get: (s) => presetName(s.shiftId), width: 14 },
          { header: 'Start', get: (s) => formatHHMM(s.start), width: 10 },
          { header: 'End', get: (s) => formatHHMM(s.end), width: 10 },
          { header: 'Unpaid Break (min)', get: (s) => Number(s.breakMin) || 0, width: 12 },
          { header: 'Paid Hours', get: (s) => hrsNumber(paidMinutes(s)), width: 10 },
          { header: 'Label', get: (s) => s.label, width: 18 },
          { header: 'Note', get: (s) => s.note, width: 24 },
          { header: 'Activities', get: (s) => (s.activities || []).map((a) => `${formatHHMM(a.start)}-${formatHHMM(a.end)} ${a.label}${a.paid === false ? ' (unpaid)' : ''}`).join('; '), width: 30 },
          { header: 'Open Spots', get: (s) => (s.email ? '' : s.openSlots || 1), width: 10 },
          { header: 'Status', get: (s) => shiftState(s).text, width: 20 },
        ],
      });
    } catch (e) { toastErr?.(e?.message || 'Could not export the schedule.'); }
  }
  function printView() {
    const openByDate = {};
    Object.entries(openCells).forEach(([k, v]) => { if (k !== '__ungrouped') (openByDate[k.split('|')[1]] ||= []).push(...v); });
    const ok = printSchedule({ title: `Schedule ${formatDate(start)} - ${formatDate(end)}`, days, groups: sections, byCell, openByDate,
      offOn: (email, ds) => offOn(email, ds)[0], holOn, notes });
    if (!ok) toastErr?.('Allow pop-ups for this site to print the schedule.');
  }

  // ── Navigation ─────────────────────────────────────────────────────────
  const shiftRange = (n) => { setSlide(n > 0 ? 1 : -1); setCursor((c) => {
    const d = new Date(c);
    if (view === 'month') return new Date(d.getFullYear(), d.getMonth() + n, 1);
    d.setDate(d.getDate() + n * (view === 'day' ? 1 : view === 'twoweeks' ? 14 : 7));
    return d;
  }); };
  const jumpTo = (ds) => { setSlide(ds < start ? -1 : ds > end ? 1 : 0); setCursor(parseIso(ds)); };
  const goToday = () => jumpTo(isoDate(new Date()));
  const showToday = !(isoDate(new Date()) >= start && isoDate(new Date()) <= end);
  const openDay = (ds) => { const [y, m, d] = ds.split('-').map(Number); setCursor(new Date(y, m - 1, d)); setView('day'); };
  const pickView = (k) => setView(k === 'week' && prefs.twoWeeks ? 'twoweeks' : k);
  // Folded groups: what the user chose, else - when there are several
  // sections (All Teams) - every team starts folded and opens on a click
  // (Pranshu, Oct 29 2026). "Everyone" and a lone group never fold by themselves.
  const collapsed = useMemo(() => {
    const set = new Set();
    sections.forEach((g) => {
      const key = sectionKey(g);
      if (sections.length < 2 || (!g.isGroup && g.name !== 'Everyone Else')) { if (fold[key]) set.add(key); return; }
      if (fold[key] ?? true) set.add(key);
    });
    return set;
  }, [sections, fold]);
  const toggleCollapse = (key) => setFold({ ...fold, [key]: !collapsed.has(key) });

  // An empty day, double-clicked or entered: paste what is copied, else the
  // person's usual hours, else the editor (Shift+click goes straight to it).
  const cellClick = (email, ds, groupId, e) => {
    if (copied) { pasteInto(email, ds, groupId); return; }
    const usual = !e?.shiftKey && ghostOf(email, ds);
    if (usual) placePreset(usual, email, ds, groupId);
    else setPanel({ cell: { email, date: ds, groupId }, mode: 'shift' });
  };
  const gridOn = {
    weather: managing ? (ds) => openWeatherCall(ds) : null,
    cellClick,
    // Enter or F2 on a selected day (12/29/2026): a day with a shift opens
    // its first one (Enter used to open Add Shift over it); an empty day gets
    // exactly what a double-click gives it - the team it is in included -
    // and F2 (`editor`) opens the editor there instead.
    enterCell: (key, { groupId = '', editor = false } = {}) => {
      const [email, ds] = key.split('|');
      const items = email ? (byCell[key] || []) : (openCells[`${groupId}|${ds}`] || []);
      const first = items.find((x) => !x.pendingDelete) || items[0];
      if (first) { openShiftEditor(first, email, ds); return; }
      if (!rowEditable(email)) return;
      if (editor) setPanel({ cell: { email, date: ds, groupId }, mode: 'shift' });
      else cellClick(email, ds, groupId);
    },
    // Delete works on a shared shift too (12/29/2026): it is marked for removal
    // with Undo, as the panel's Delete does - before, the key did nothing.
    deleteKey: (id) => { const s = (data?.scheduled || []).find((x) => x.id === id); if (s && shiftEditable(s) && !s.pendingDelete) delCell(s.id); },
    menuAt: ({ x, y, cell, shift }) => { const [email, ds] = cell.split('|'); const s = shift ? (data?.scheduled || []).find((q) => q.id === shift) : null; openMenu({ preventDefault() {}, stopPropagation() {}, clientX: x, clientY: y }, { email, date: ds, shift: s, groupId: s?.groupId || '' }); },
    openShift: (e, s, email, ds) => openShiftEditor(s, email, ds),
    menu: openMenu, longPress,
    details: (e, s) => setDetails({ x: e.clientX, y: e.clientY, shift: s, readOnly: !shiftEditable(s) }),
    personMenu: (e, emp, g) => setPersonMenu({ x: e.clientX, y: e.clientY, emp, group: g }),
    openDay, noteEdit: (ds) => { setNoteDate(ds); setOpen('note'); },
    addMembers: (g) => setAddTo(groups.find((x) => x.id === g.id)),
    teamAction, toggleCollapse,
    add: (email, ds, groupId) => (!rowEditable(email) ? toastErr?.(readOnlyMsg) : setPanel({ cell: { email, date: ds, groupId }, mode: 'shift' })),
    paste: (email, ds, groupId) => pasteInto(email, ds, groupId),
  };
  const weekOn = {
    ...gridOn,
    // `add` (Ctrl/Cmd+click) toggles a day in or out of a multi-day selection.
    selectCell: (email, ds, groupId, add = false) => {
      const cell = { key: `${email}|${ds}`, groupId: groupId || '' };
      if (!add) { setSel(cell); return; }
      setSel((cur) => {
        const base = cur && !cur.shiftId ? (cur.cells || [{ key: cur.key, groupId: cur.groupId || '' }]) : [];
        const cells = base.some((c) => c.key === cell.key) ? base.filter((c) => c.key !== cell.key) : [...base, cell];
        return cells.length ? { ...cells[cells.length - 1], cells } : null;
      });
    },
    selectShift: (s, email, ds) => setSel({ key: `${email}|${ds}`, groupId: s.groupId || '', shiftId: s.id }),
    // The arrow keys landed on a shift (WeekGrid's gridKeys).
    selectShiftAt: (id, key) => { const s = (data?.scheduled || []).find((x) => x.id === id); if (s) setSel({ key, groupId: s.groupId || '', shiftId: s.id }); },
    // Cancel an approved leave from its bar (Pranshu, 11/11/2026): hold to
    // confirm with an optional reason - the person gets the yellow bar and an
    // email with a Teams button - then offer their usual shift on the days
    // that are free now, as drafts the manager Shares when ready.
    cancelOff: async (t, emp) => {
      const first = (emp.name || '').split(' ')[0] || 'They';
      const type = t.confidential ? 'Time Off' : timeOffLabel(t.type || 'Time Off');
      const span = !t.endDate || t.endDate === t.startDate ? formatDate(t.startDate) : `${formatDate(t.startDate)} - ${formatDate(t.endDate)}`;
      let res = null;
      const ok = await dialog.prompt(
        `Cancel ${emp.name}'s ${type} (${span})? ${first} gets a notice and an email right away. Days already taken stay as time off.`,
        { title: 'Cancel Time Off', placeholder: 'Reason (optional) - it goes in the email', multiline: true,
          hold: true, confirmText: 'Cancel Time Off', doneText: 'Canceled', holdIcon: CalendarX, cancelText: 'Keep It',
          onConfirm: async (reason) => { res = await api.timeOffManagerCancel(t.id, (reason || '').trim()); } });
      if (!ok || !res) return;
      toastOk?.(`${emp.name}'s time off is canceled - ${first} has been told.`);
      const u = res.usual;
      if (!u?.dates?.length) { load(true); return; }
      const days = u.dates.map((d) => `${formatWeekday(d, 'short')} ${formatDate(d)}`).join(', ');
      const add = await dialog.confirm(
        `Add ${first}'s usual shift (${formatHHMM(u.start)} - ${formatHHMM(u.end)}) on ${days}? They go in as drafts - ${first} sees them when you Share the week.`,
        { title: 'Add Their Usual Shift?', confirmText: 'Add Shifts', cancelText: 'No Thanks' });
      if (add) await fillUsual([emp.email], emp.name, { start_date: u.dates[0], end_date: u.dates[u.dates.length - 1] });
      else load(true);
    },
  };
  const ready = !!data;
  // The usual shift an empty day would get on a click (none on a whole day
  // off, a holiday, or a day outside the shift type's days).
  function ghostOf(email, ds) {
    if (!email || !managing || copied) return null;
    const p = usualOf(email);
    if (!p || !presetOnDay(p, ds) || dayFullyOff(offOn(email, ds)) || holOn(email, ds)) return null;
    return p;
  }
  // Blocks that just arrived pop in; a draft being removed shrinks out.
  const seenRef = useRef(null);
  useEffect(() => {
    if (!data) { seenRef.current = null; return undefined; }
    const ids = new Set((data.scheduled || []).map((x) => x.id));
    // A saved shift taking over from its instant guess is not new: it
    // popped once already, when the guess appeared.
    const spot = (x) => `${x.email}|${x.date}|${x.start}`;
    const guessed = new Set((data.scheduled || []).filter((x) => x.live).map(spot));
    const prev = seenRef.current;
    seenRef.current = { start, ids, guessed };
    // One still on its way out keeps its exit: Delete can be pressed before this first runs.
    setLeaving((l) => (l.size ? new Set([...l].filter((id) => deleting.current.has(id))) : l));
    if (reduce || !prev || prev.start !== start) return undefined;
    const added = [...ids].filter((id) => !prev.ids.has(id) && !refusedIds.current.has(id))
      .filter((id) => { const x = data.scheduled.find((y) => y.id === id); return !x || x.live || !prev.guessed?.has(spot(x)); });
    if (!added.length) return undefined;
    setFresh(new Set(added));
    const t = setTimeout(() => setFresh(new Set()), MOTION.pop + 240);
    return () => clearTimeout(t);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  // A Share landed: the blocks it sent are solid in the schedule that came
  // back, and pulse once (m-settle) so the change from dashed is seen.
  useEffect(() => {
    const waiting = sharedRef.current;
    if (!waiting || !data) return;
    const done = (data.scheduled || []).filter((x) => waiting.has(x.id) && !isUnshared(x)).map((x) => x.id);
    if (!done.length) return;
    sharedRef.current = null;
    if (reduce) return;
    clearTimeout(settleTimer.current);
    setSettled(new Set(done));
    settleTimer.current = setTimeout(() => setSettled(new Set()), MOTION.settle + 100);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  const blockClass = (x) => (reduce ? '' : refused.has(x.id) ? 'm-nudge' : leaving.has(x.id) ? 'm-leave' : fresh.has(x.id) ? 'm-pop' : settled.has(x.id) ? 'm-settle' : '');
  useEffect(() => { if (data) { const t = setTimeout(() => { glowRef.current = false; }, MOTION.glow); return () => clearTimeout(t); } return undefined; }, [data]);

  // Keyboard: Left / Right move a week (outside the grid and any field), T
  // is today, 1-9 pick a team while the schedule has focus.
  const [keysOpen, setKeysOpen] = useState(false);
  // Leaving with unsaved changes (Neil, Oct 28 2026: "don't be able to move
  // without getting the option to save or keep editing or discard"): leaving
  // the Schedule (another tab, module or the browser) asks about everything
  // unshared; switching team asks about the team on screen. Paging between
  // weeks never asks - the changes stay as drafts and Save & Share counts them.
  const [leaveAsk, setLeaveAsk] = useState(null);   // { count, groupId, resolve }
  const [shareGroup, setShareGroup] = useState('');
  const teamUnshared = managing ? shown.filter(isUnshared).length : 0;
  const ask = (count, groupId) => new Promise((resolve) => setLeaveAsk({ count, groupId, resolve }));
  leaveAskRef.current = { team: teamUnshared > 0 && mode === 'group' ? () => ask(teamUnshared, groupFilter) : null };
  const leaveCount = managing ? unsharedCount : 0;
  useEffect(() => {
    if (!leaveCount) { setLeaveGuard(null); return undefined; }
    setLeaveGuard(() => ask(leaveCount, ''));
    return () => setLeaveGuard(null);
  }, [leaveCount]);   // eslint-disable-line react-hooks/exhaustive-deps
  const answerLeave = async (choice) => {
    const q = leaveAsk; setLeaveAsk(null);
    if (!q) return;
    if (choice === 'discard') { const r = await discardEverything(q.groupId); q.resolve(!!r); return; }
    if (choice === 'save') { setShareGroup(q.groupId || groupFilter || ''); setOpen('share'); }
    q.resolve(false);
  };
  const navRef = useRef(null);
  useEffect(() => { navRef.current = { shiftRange, goToday, pickTeam, liveGroups, blocked: !!panel || !!open || !!menu || !!personMenu || keysOpen || !!weatherCall }; });
  useEffect(() => {
    const onKey = (e) => {
      const k = navRef.current;
      if (!k || k.blocked || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t?.closest?.('input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="dialog"], [data-cell], [data-shift]')) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (t?.closest?.('button') && !t.closest('[data-sched-root]')) return;
        e.preventDefault(); k.shiftRange(e.key === 'ArrowRight' ? 1 : -1);
      } else if (e.key === 't' || e.key === 'T') { e.preventDefault(); k.goToday(); }
      else if (/^[1-9]$/.test(e.key) && (t === document.body || t?.closest?.('[data-sched-root]'))) {
        const g = k.liveGroups[Number(e.key) - 1];
        if (g) { e.preventDefault(); k.pickTeam(g.id); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // A team with nothing in view: one friendly row, Fill Usual Hours and Copy
  // Last Week a click away.
  const soleSection = single && sections.length === 1 ? sections[0] : null;
  const teamIsEmpty = !!soleSection && !!data && view !== 'month' && view !== 'day'
    && !soleSection.members.some((m) => days.some((d) => (byCell[`${m.email}|${isoDate(d)}`] || []).length))
    && !Object.keys(openCells).some((k) => k !== '__ungrouped' && (openCells[k] || []).length);
  const teamName = mode === 'none' ? 'People Without a Team' : soleSection?.name || '';
  const emptyNote = teamIsEmpty ? (
    <div style={{ position: 'sticky', left: 0, display: 'flex', alignItems: 'center', gap: 14, padding: '14px 16px', flexWrap: 'wrap', maxWidth: 'min(100%, 92vw)' }}>
      <CalendarPlus size={17} aria-hidden="true" style={{ color: 'var(--muted)', flexShrink: 0 }} />
      <span style={{ minWidth: 0, flex: '1 1 260px' }}>
        <div style={{ fontSize: 13, fontWeight: 700 }}>No shifts yet for {teamName} {days.length > 7 ? 'in these two weeks' : 'this week'}</div>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
          {managing ? "Place everyone's usual hours in one go, or bring last week forward. Both land as drafts until you share." : 'Nothing is scheduled here yet.'}
        </div>
      </span>
      {managing && (
        <span style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
          <LoadingButton disabled={busy} icon={<CalendarDays size={13} />} busyLabel="Filling…" doneLabel="Filled" style={{ fontSize: 13 }}
            onClick={() => answered(fillUsual(soleSection.members.filter((m) => rowEditable(m.email)).map((m) => m.email), teamName), (made) => made > 0)}>Fill Automatically</LoadingButton>
          <LoadingButton className="secondary-btn" disabled={busy} icon={<CopyIcon size={13} />} busyLabel="Copying…" doneLabel="Copied" style={{ fontSize: 13 }}
            onClick={() => answered(copyLastWeek(soleSection.isGroup ? soleSection : null), (r) => r?.created > 0)}>Copy Last Week</LoadingButton>
        </span>
      )}
    </div>
  ) : null;
  // In one team's view the team's tools (Add Members, Rename, Archive...)
  // sit in the grid's corner cell, where the group header used to carry them.
  const cornerTools = managing && soleSection?.isGroup && soleSection.canEdit ? (
    <TeamMenu team={soleSection} canReorder={soleSection.canReorder} withAdd trigger={{ ...TOOL_BTN, fontSize: 13, lineHeight: 1, fontWeight: 800 }}
      onAction={(a) => (a === 'add' ? setAddTo(groups.find((x) => x.id === soleSection.id)) : teamAction(soleSection, a))} />
  ) : null;
  const personFill = (emp) => fillUsual([emp.email], emp.name);

  // Coverage (10/02): per team and day, expected vs on. A manager sees it by
  // default, a viewer turns it on under ⋯; the choice is remembered.
  const showCoverage = prefs.coverage ?? managing;
  const dayIsos = useMemo(() => days.map(isoDate), [days]);
  const coverageOf = showCoverage && groupBy === 'group' ? (g) => coverageFor(g.members, dayIsos, { byCell, offOn, usualOf }) : null;
  const [pulseCells, setPulseCells] = useState(null);
  // Bring a cell or block into view by scrolling the grid itself (and the
  // page only up or down) - scrollIntoView also slid the whole app sideways.
  const reveal = (el) => {
    if (!el) return;
    const behavior = reduce ? 'auto' : 'smooth';
    const grid = el.closest('.week-grid');
    const r = el.getBoundingClientRect();
    if (grid) {
      const g = grid.getBoundingClientRect();
      const dx = r.left < g.left + 200 ? r.left - g.left - 200 : r.right > g.right ? r.right - g.right + 12 : 0;
      const dy = r.top < g.top + 60 ? r.top - g.top - 60 : r.bottom > g.bottom ? r.bottom - g.bottom + 12 : 0;
      if (dx || dy) grid.scrollBy?.({ left: dx, top: dy, behavior });
    }
    const vh = window.innerHeight || 800;
    if (r.top < 80 || r.bottom > vh - 20) window.scrollBy?.({ top: r.top - vh / 2, behavior });
  };
  const pulseTimer = useRef(null);
  const onCoverage = (c) => {
    const keys = new Set(c.missing.map((m) => `${m.email}|${c.date}`));
    clearTimeout(pulseTimer.current);
    setPulseCells(keys);
    reveal(c.missing[0] && rootRef.current?.querySelector(`[data-cell="${c.missing[0].email}|${c.date}"]`));
    pulseTimer.current = setTimeout(() => setPulseCells(null), 1500);
  };
  useEffect(() => () => clearTimeout(pulseTimer.current), []);
  // Jump to one person's cell (Phase 2: a warning in the Share review): move
  // the grid to that week when it is out of view, then scroll to the cell
  // and pulse it once the rows are there.
  const [pendingJump, setPendingJump] = useState(null);
  // What the Save & Share sheet had, kept for its return from Show On Schedule
  // - and only for the dates and team that jump landed on (12/29/2026).
  // Another week or team is another share: the sheet used to come back on the
  // old week and send that, under a button counting this one.
  const shareView = `${start}|${end}|${mode}|${groupFilter}`;
  useEffect(() => {
    if (!shareMemo) return;
    if (!shareMemo.view) setShareMemo((m) => (m && !m.view ? { ...m, view: shareView } : m));
    else if (shareMemo.view !== shareView) setShareMemo(null);
  }, [shareMemo, shareView]);
  const jumpToShift = (email, date) => {
    if (!email || !date) return;
    setOpen('');
    setPendingJump({ email: String(email).toLowerCase(), date });
    if (date < start || date > end) jumpTo(date);
  };
  useEffect(() => {
    if (!pendingJump) return;
    const key = `${pendingJump.email}|${pendingJump.date}`;
    const el = rootRef.current?.querySelector(`[data-cell="${key}"]`);
    if (!el) return;
    setPendingJump(null);
    clearTimeout(pulseTimer.current);
    setPulseCells(new Set([key]));
    reveal(el);
    pulseTimer.current = setTimeout(() => setPulseCells(null), 1500);
  }, [pendingJump, data, start]);   // the cell appears once the week's rows do  // eslint-disable-line react-hooks/exhaustive-deps
  // "N To Review" (Neil, Oct 30 2026): one line ABOVE the grid, grouped by
  // kind (Overtime / Time Off / Availability / Rest ...); each kind jumps to
  // its first shift, and Review List opens one line per warning.
  const conflictList = prefs.conflicts === false ? [] : shown.filter((x) => x.email && !x.pendingDelete && conflicts[x.id]?.length)
    .sort((a, b) => a.date.localeCompare(b.date) || (names[a.email] || '').localeCompare(names[b.email] || ''))
    .flatMap((x) => conflicts[x.id].map((t, i) => ({ key: `${x.id}|${i}`, email: x.email, date: x.date, shift: x, name: names[x.email] || nameOf(x.email), text: plainConflict(t), kind: flagOf(t).kind })));
  const reviewKinds = FLAG_ORDER.map((k) => ({ kind: k, label: FLAG_KINDS[k], items: conflictList.filter((c) => c.kind === k) })).filter((g) => g.items.length);
  const goToShift = (s) => {
    const el = rootRef.current?.querySelector(`[data-shift="${s.id}"]`);
    if (!el) { jumpToShift(s.email, s.date); return; }
    reveal(el);
    el.focus?.({ preventScroll: true });
    el.classList.add('m-pulse');
    setTimeout(() => el.classList.remove('m-pulse'), 2600);
  };
  // The weather setup note names only the teams on screen (Oct 30 2026: it
  // used to name every team, whichever one the manager was looking at).
  const weatherNote = managing ? weatherSetup.filter((g) => visibleGroupIds.has(g.id)) : [];
  // Where the REST of the unshared changes are (Oct 30 2026; one count,
  // 12/29/2026): Save & Share wears what it will send from this screen
  // (`shareHere`), and this line says only what is waiting elsewhere - on
  // other teams in these dates, next week, other weeks - and nothing when
  // there is nothing else. "69 unshared next week"; "12 more unshared on
  // other teams"; "81 more unshared: 12 on other teams, 69 next week".
  const unsharedElsewhere = managing ? Math.max(0, unsharedCount - shareHere) : 0;
  const unsharedLine = (() => {
    if (!data || !unsharedElsewhere) return '';
    const rest = unsharedElsewhere;
    const by = data.unsharedByDate || null;
    const more = shareHere ? 'more ' : '';
    if (!by) return `${rest} ${more}unshared in other weeks or teams`;
    const sum = (a, b) => Object.entries(by).reduce((n, [d, c]) => (d >= a && d <= b ? n + c : n), 0);
    // The server's by-day counts can be a beat behind an instant edit: never more than the rest.
    const otherTeams = Math.min(rest, Math.max(0, sum(start, end) - shareHere));
    // The week after the dates on screen is named apart; a month has no "next week".
    const next = view === 'month' ? 0 : Math.min(rest - otherTeams, sum(addDaysIso(end, 1), addDaysIso(end, 7)));
    const later = rest - otherTeams - next;
    const nowIn = todayIso() >= start && todayIso() <= end;
    const where = [otherTeams ? `${otherTeams} on other teams` : '', next ? `${next} ${view === 'day' ? 'in the next 7 days' : nowIn && view === 'week' ? 'next week' : 'the week after'}` : '',
      later ? `${later} in other ${view === 'month' ? 'months' : 'weeks'}` : ''].filter(Boolean);
    return where.length === 1 ? where[0].replace(/^(\d+) /, `$1 ${more}unshared `) : `${rest} ${more}unshared: ${where.join(', ')}`;
  })();
  // The team picker (Neil, Oct 28 2026): on its own line above the schedule
  // in Day, Week and Month, so the grid always says which team it shows.
  const teamPicker = groups.length > 0 ? (
    <TeamPicker teams={teamNumbers.list} value={mode === 'all' ? ALL_TEAMS : team} onChange={pickTeam} all={teamNumbers.all} none={teamNumbers.none}
      compact={phone} shortcuts={!phone} style={phone ? { flex: 1 } : undefined} />
  ) : null;
  // The manager controls stay on the toolbar while loading or after a failed
  // load (disabled), so the row never jumps - the grid itself says what happened.
  const toolbarManage = data ? canManage : true;
  // The team line (Neil, Oct 30 2026): the picker, then plain facts - hours
  // scheduled and worked, where the unshared changes are, who confirmed -
  // in words, no chips. On a phone the facts move under the list.
  const laborLine = laborParts(labor);
  // Over the weekly budget (HR++ only see one): the " of ... budget" fragments
  // alone go amber - the scheduled figures stay muted, so the eye lands on
  // the budget and not the whole line.
  const overBudget = laborOver(labor);
  // Two totals stand on this line and both began "Scheduled" (12/29/2026:
  // "Scheduled 646h" beside "Scheduled 153h" read as two answers to one
  // question). They count different things, so each now says whose hours
  // and which days: labor is everyone this scheduler manages across the
  // whole range, drafts included ("All teams this week"); adherence is the
  // people on screen on the days that have begun ("This team so far this
  // week"). Nothing else about either line changed.
  const rangeHasToday = todayIso() >= start && todayIso() <= end;
  const rangeWords = (() => {
    const t = todayIso();
    if (view === 'day') return rangeHasToday ? 'today' : `on ${formatDate(start)}`;
    if (view === 'month') return rangeHasToday ? 'this month' : `in ${formatMonthYear(parseIso(start))}`;
    if (view === 'twoweeks') return rangeHasToday ? 'these two weeks' : `${formatDate(start)} - ${formatDate(end)}`;
    if (rangeHasToday) return 'this week';
    if (t < start && t >= addDaysIso(start, -7)) return 'next week';
    if (t > end && t <= addDaysIso(end, 7)) return 'last week';
    return `the week of ${formatDate(start)}`;
  })();
  const laborScope = `${!data?.canConfigure ? 'Everyone you schedule' : liveGroups.length > 1 ? 'All teams' : 'Everyone'} ${rangeWords}`;
  const narrowed = !!query.trim() || !!presetFilter || !!prefs.mine || !!prefs.hideEmpty;
  const adherenceScope = `${narrowed ? 'People shown' : mode === 'all' ? 'Everyone' : mode === 'none' ? 'People without a team' : 'This team'} ${rangeHasToday ? 'so far ' : ''}${rangeWords}`;
  // A title is unreachable on a phone: there the explanation is a visible line.
  const teamFacts = [
    laborLine.length ? (
      <span data-labor-line="" {...(overBudget ? { 'data-labor-over': '' } : {})} title={phone ? undefined : laborHelp(!!labor?.payHidden)}
        style={phone ? { display: 'grid', gap: 2 } : undefined}>
        <span>
          <span data-labor-scope="">{laborScope}: </span>
          <span data-labor-text="">
            {laborLine.map((p, i) => (p.budget
              ? <span key={i} data-labor-budget="" style={overBudget ? { color: 'hsl(var(--color-orange))', fontWeight: 600 } : undefined}>{p.text}</span>
              : <Fragment key={i}>{p.text}</Fragment>))}
          </span>
        </span>
        {phone && <span data-labor-help="" style={{ fontSize: 12, color: 'var(--muted)' }}>{laborHelp(!!labor?.payHidden)}</span>}
      </span>
    ) : null,
    adherence ? <AdherenceLine text={adherence} scope={adherenceScope} style={{ marginBottom: 0, minWidth: 0, whiteSpace: phone ? 'normal' : undefined }} /> : null,
    unsharedLine ? <span data-unshared-line="" title="Changes the team has not seen yet that are not on this screen. Save & Share sends the ones on screen; open that week or team to send these.">{unsharedLine}</span> : null,
    managing && confirmations && confirmations.total > 0 ? <ConfirmChip c={confirmations} onNudge={nudge} compact={phone} /> : null,
  ].filter(Boolean);

  return (
    <div ref={rootRef} data-sched-root="" style={{ fontFamily: 'Inter,sans-serif' }}>
      <ScheduleToolbar view={view} onView={pickView} onPrev={() => shiftRange(-1)} onNext={() => shiftRange(1)} onToday={goToday}
        range={{ first: start, last: isoDate(days[days.length - 1] || allDays[allDays.length - 1]), weekStart }} onJump={jumpTo} showToday={showToday} slide={reduce ? 0 : slide}
        teamSwitcher={phone ? teamPicker : null}
        canManage={toolbarManage} busy={busy} ready={ready}
        unsharedCount={managing ? shareHere : 0} unsharedElsewhere={unsharedElsewhere} phone={phone}
        onAdd={(kind) => {
          if (kind === 'note') { setNoteDate(view === 'day' ? start : isoDate(new Date()) >= start && isoDate(new Date()) <= end ? isoDate(new Date()) : start); setOpen('note'); return; }
          const date = view === 'day' ? start : (isoDate(new Date()) >= start && isoDate(new Date()) <= end ? isoDate(new Date()) : start);
          const firstPerson = sections.flatMap((g) => g.members).find((m) => rowEditable(m.email))?.email || '';
          if (kind === 'open') setPanel({ cell: { email: '', date, groupId: groupFilter || groups.find((g) => g.openShifts)?.id || '' }, mode: 'shift' });
          else setPanel({ cell: { email: firstPerson, date }, mode: kind === 'timeoff' ? 'timeoff' : 'shift' });
        }}
        onShare={() => { setShareGroup(groupFilter || ''); setOpen('share'); }}
        actions={{ canTimeOff, bulk: !(data?.shiftGrant > 0 && data.shiftGrant < 3), canOpen: groups.some((g) => g.openShifts && (!groupFilter || g.id === groupFilter)), copy: () => setOpen('copy'), fill: () => setOpen('fill'), clear: () => setOpen('clear'), importFile: () => setOpen('import'),
          exportFile: exportSchedule, print: printView, viewOptions: () => setOpen('view'), discard: discardAll, shortcuts: () => setKeysOpen(true) }} />

      {weatherNote.length > 0 && !weatherSetupHidden && (
        <div role="note" aria-label="Weather setup" data-weather-setup="" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, paddingBottom: 8, fontSize: 13, flexWrap: 'wrap',
          color: 'var(--ink)', borderBottom: '1px solid var(--line)' }}>
          <CloudRain size={14} style={{ color: 'hsl(var(--color-orange))', flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 200 }}>
            {weatherNote.length === 1
              ? <><strong>{weatherNote[0].name}</strong> has no work site{weatherNote[0].workSiteId ? ' with coordinates' : ''}, so weather alerts cannot watch it.</>
              : <><strong>{weatherNote.length} groups</strong> have no work site, so weather alerts cannot watch them: {weatherNote.map((g) => g.name).join(', ')}.</>}
          </span>
          <button type="button" className="secondary-btn" style={{ fontSize: 12 }}
            onClick={() => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'admin-console', sub: 'shifts' } }))}>Set a Work Site</button>
          <button type="button" onClick={() => setWeatherSetupHidden(true)} aria-label="Hide the weather setup note" title="Hide for now"
            style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}><XIcon size={14} /></button>
        </div>
      )}

      {(query.trim() || presetFilter || prefs.mine) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, fontSize: 13, color: 'var(--muted)', flexWrap: 'wrap' }}>
          <span>Showing {[query.trim() ? `people matching "${query.trim()}"` : '', presetFilter ? presetName(presetFilter) : '', prefs.mine ? 'your shifts only' : ''].filter(Boolean).join(' · ')}</span>
          <button type="button" className="secondary-btn" onClick={() => { setQuery(''); setPresetFilter(''); setPrefs({ ...prefs, mine: false }); }} style={{ fontSize: 12 }}>Clear Filters</button>
        </div>
      )}
      {copied && (
        <div data-copied-line="" style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, paddingBottom: 8, borderBottom: '1px solid var(--line)', fontSize: 13, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 700 }}>{cut ? 'Cut' : 'Copied'} {saidName(copied) || 'shift'} ({shiftTimeText(copied)})</span>
          <span style={{ color: 'var(--muted)' }}>- select a day and press Ctrl+V{cut ? ' to move it there' : ' (Ctrl+click to pick several days), or double-click an empty day'}.</span>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary-btn" onClick={() => { setCopied(null); setCut(false); }} style={{ fontSize: 12 }}>Cancel</button>
        </div>
      )}

      {!phone && (teamPicker || teamFacts.length > 0) && (
        <div data-team-bar="" style={{ display: 'flex', alignItems: 'center', gap: '6px 12px', marginBottom: 8, flexWrap: 'wrap', fontSize: 13, color: 'var(--muted)' }}>
          {teamPicker}
          {teamFacts.map((f, i) => <Fragment key={i}>{(i > 0 || teamPicker) && <span aria-hidden="true" style={RULE} />}{f}</Fragment>)}
        </div>
      )}
      {data && view !== 'month' && conflictList.length > 0 && (
        <section aria-label="To review" data-conflict-list="" style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px 14px', flexWrap: 'wrap', fontSize: 13, minHeight: phone ? 44 : undefined }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: 'var(--ink)' }}>
              <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'hsl(var(--color-orange-solid))' }} />
              {conflictList.length} To Review
            </span>
            {!phone && reviewKinds.map((g) => (
              <button key={g.kind} type="button" data-review-kind={g.kind} onClick={() => goToShift(g.items[0].shift)} title={`Show the first ${g.label.toLowerCase()} warning on the schedule`}
                style={{ ...LINK_BTN, color: 'var(--ink)' }}>{g.label} <span style={{ color: 'var(--muted)', fontWeight: 600 }}>{g.items.length}</span></button>
            ))}
            <button type="button" aria-expanded={reviewOpen} onClick={() => setReviewOpen((o) => !o)}
              style={{ ...LINK_BTN, color: 'var(--wk-brand-ink)', display: 'inline-flex', alignItems: 'center', gap: 3, minHeight: phone ? 44 : undefined, marginLeft: phone ? 'auto' : undefined }}>
              Review List {reviewOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          </div>
          {reviewOpen && (
            <ul style={{ listStyle: 'none', margin: '4px 0 0', padding: '4px 0 0', borderTop: '1px solid var(--line)', display: 'grid', gap: 0 }}>
              {conflictList.map((c) => (
                <li key={c.key}>
                  <button type="button" onClick={() => goToShift(c.shift)} style={{ ...LINK_BTN, fontWeight: 400, width: '100%', padding: phone ? '10px 0' : '4px 0', minHeight: phone ? 44 : undefined, color: 'var(--ink)', textAlign: 'left', display: 'flex', gap: 8 }}>
                    <span style={{ color: 'hsl(var(--color-orange))', fontWeight: 700, flexShrink: 0, minWidth: phone ? 0 : 150 }}>{FLAG_KINDS[c.kind]}</span>
                    <span style={{ minWidth: 0 }}><strong>{c.name}</strong> · {formatWeekday(c.date, 'short')} {formatDate(c.date)}, {shiftTimeText(c.shift)} - {c.text}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {managing && <RequestsStrip start={start} end={end} />}
      {error ? (
        <ErrorBanner message={`The schedule could not be loaded - ${error}`} onRetry={() => load()} />
      ) : data === null ? (
        <SkeletonBlocks count={6} height={60} borderRadius={10} />
      ) : (
      // No dim of its own behind the editor (12/29/2026): the editor is a
      // sheet now and its scrim dims the page - with `m-dim` on the grid as
      // well the two read as a double dim.
      <div key={`${start}|${view}|${team}`} className={reduce ? '' : slide > 0 ? 'm-slide-next' : slide < 0 ? 'm-slide-prev' : 'm-fade'}>
      {phone && view !== 'month' && groupBy !== 'shift' ? (
        <SchedulePhone single={single} emptyNote={emptyNote} days={days} sections={sections} byCell={byCell} openCells={openCells} offOn={offOn} holOn={holOn} usualOf={usualOf}
          notes={notes} weather={weather} holidayDates={holidayDates} holidayNames={holidayNames} me={me} prefs={prefs} teamZone={teamZone} canManage={managing}
          rowEditable={rowEditable} empWeekMin={empWeekMin} dayStats={dayStats} dragId={drag?.id} collapsed={collapsed} copied={copied} on={gridOn}
          actualOf={actuals ? actualOf : null} teamNameOf={groupName} />
      ) : view === 'day' ? (
        <ScheduleDay single={single} date={start} sections={sections} shifts={shown} openCells={openCells} notes={notes} weather={weather} canManage={managing} offOn={offOn} holOn={holOn}
          copied={copied} prefs={prefs} rowEditable={rowEditable} shiftEditable={shiftEditable} dragId={drag?.id} on={gridOn}
          dragProps={dragProps} dropProps={dropProps} dropStyle={dropStyle} clickable={clickable} teamZone={teamZone} blockClass={blockClass} teamNameOf={groupName} />
      ) : view === 'month' ? (
        <ScheduleMonth days={days} shifts={shown.filter((s) => s.email)} openShifts={shown.filter((s) => !s.email)} timeoff={data.timeoff || []}
          holidayDates={holidayDates} holidayNames={holidayNames} notes={notes} visibleEmails={visibleEmails} names={names} people={empByEmail} weekStart={weekStart} onOpenDay={openDay} teamZone={teamZone} />
      ) : groupBy === 'shift' ? (
        <ShiftTypeWeek days={days} shifts={shown} presets={presets} names={names} teamZone={teamZone}
          onOpen={(s) => openShiftEditor(s, s.email, s.date)} />
      ) : (
        <WeekGrid days={days} compact={compact} sections={sections} byCell={byCell} openCells={openCells} offOn={offOn} holOn={holOn} availOn={availOn} usualOf={usualOf}
          notes={notes} weather={weather} holidayDates={holidayDates} holidayNames={holidayNames} me={me} prefs={prefs} teamZone={teamZone} canManage={managing}
          rowEditable={rowEditable} empWeekMin={empWeekMin} dayStats={dayStats} weekMin={weekMin} overWeeks={overWeeks}
          copied={copied} dropKey={dropKey} dragId={drag?.id} isCollapsed={(k) => collapsed.has(k)} on={managing ? weekOn : gridOn} selected={sel}
          dragProps={dragProps} stretchProps={managing ? stretchProps : null} personDragProps={personDragProps} dropProps={dropProps} dropStyle={dropStyle} hoverCell={hoverCell} hoverShift={hoverShift} clickable={clickable}
          single={single} emptyNote={emptyNote} cornerTools={cornerTools} ghostOf={ghostOf} blockClass={blockClass} motion={!reduce} glowToday={glowRef.current}
          personFill={managing ? personFill : null} usualCan={(email) => !!usualOf(email)}
          coverageOf={coverageOf} onCoverage={managing ? onCoverage : null} pulseCells={pulseCells}
          actualOf={actuals ? actualOf : null} confirmOf={managing && confirmations ? confirmOf : null} teamNameOf={groupName} />
      )}
      </div>
      )}
      {data && (data.offSchedule || []).length > 0 && (
        <div data-off-schedule="" style={{ marginTop: 8, fontSize: 13, color: 'var(--muted)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span>{data.offSchedule.length === 1 ? '1 person is' : `${data.offSchedule.length} people are`} off the schedule -</span>
            <button type="button" aria-expanded={showOff} onClick={() => setShowOff((v) => !v)}
              style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, color: 'var(--ink)', textDecoration: 'underline', textUnderlineOffset: 2 }}>
              {showOff ? 'Hide' : 'Show'}
            </button>
          </div>
          {showOff && (
            <div role="list" aria-label="Off the Schedule" style={{ marginTop: 6 }}>
              {data.offSchedule.map((p) => (
                <div role="listitem" key={p.email} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                  {managing && p.canEdit !== false && (
                    <LoadingButton className="secondary-btn" disabled={busy} onClick={() => answered(putBackOnSchedule(p))} busyLabel="Putting Back…" doneLabel="Back On"
                      style={{ fontSize: 12 }}>Put Back</LoadingButton>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {data && teamZoneLabel && (
        <div data-zone-note="" style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>Times in {teamZoneLabel}</div>
      )}
      {phone && data && teamFacts.length > 0 && (
        <div data-team-facts="" style={{ display: 'grid', gap: 6, marginTop: 12, fontSize: 13, color: 'var(--muted)' }}>{teamFacts.map((f, i) => <div key={i} style={{ minWidth: 0 }}>{f}</div>)}</div>
      )}

      {ghost && (
        <div style={{ position: 'fixed', left: ghost.x + 12, top: ghost.y + 10, zIndex: 1600, pointerEvents: 'none', fontSize: 12, fontWeight: 800, transform: reduce ? 'none' : 'rotate(-2deg)',
          background: 'var(--card)', border: '1px solid var(--wk-brand)', borderRadius: 6, padding: '4px 9px', boxShadow: '0 6px 18px rgba(0,0,0,0.18)' }}>
          {ghost.assign ? `Assign ${ghost.label} to ${ghost.assign}` : ghost.copy ? `Copy ${ghost.label}` : ghost.label}
        </div>
      )}
      {details && (
        <ShiftDetails at={details} shift={details.shift} name={details.shift.email ? names[details.shift.email] || nameOf(details.shift.email) : 'Open Shift'}
          status={shiftState(details.shift).text} onClose={() => setDetails(null)}
          onEdit={details.readOnly ? undefined : () => { const s = details.shift; setDetails(null); openShiftEditor(s, s.email, s.date); }} />
      )}
      {menu && <ShiftMenu menu={menu} groups={groups} assignees={freeFor(menu.shift)} presets={typesForTeams(presets, teamsForCell(groups, menu.email, menu.groupId), [data?.usual?.[menu.email]])} canTimeOff={canTimeOff} hasCopied={!!copied} onAction={menuAction} onClose={() => setMenu(null)} />}
      {personMenu && <PersonMenu menu={personMenu} groups={groups} presets={typesForTeams(presets, teamsForCell(groups, personMenu.emp.email, ''), [data?.usual?.[personMenu.emp.email]])} usualId={data?.usual?.[personMenu.emp.email] || ''} canTimeOff={canTimeOff} onAction={personAction} onClose={() => setPersonMenu(null)} />}
      {panel && (
        <ShiftPanel key={`${panel.cell.email}|${panel.cell.date}|${panel.cell.existing?.id || ''}|${panel.mode}|${panel.again || 0}`} cell={panel.cell} initialMode={panel.mode}
          presets={typesForTeams(presets, teamsForCell(groups, panel.cell.email, panel.cell.groupId), [panel.cell.existing?.shiftId, data?.usual?.[panel.cell.email]])} quickPicks={quickPicks} groups={groups.filter((g) => !g.archived)} people={Object.values(empByEmail).filter((e) => e.canEdit !== false)} nameOf={nameOf}
          teamZone={teamZoneLabel} busy={busy} canTimeOff={canTimeOff} jobsites={data?.jobsites || []}
          onSave={saveCell} onAssign={assignOpen} onDelete={delCell} onDiscard={discardCell}
          onCopy={copyShift} onToOpen={(s) => moveShift(s, '', s.date, false)}
          onSaveTimeOff={saveTimeOff} onClose={() => setPanel((p) => (p === panel ? null : p))} />
      )}
      {open === 'share' && (
        <ShareDialog defaultStart={start} defaultEnd={end} defaultGroupId={shareGroup} lastPublishedAt={data?.lastPublishedAt || ''} groups={groups.filter((g) => !g.archived)}
          totalCount={unsharedCount} thisWeek={{ start: isoDate(weekStartOf(new Date(), weekStart)) }}
          busy={busy} onPublish={publish} onJump={jumpToShift} onClose={closeOpen('share')} memo={shareMemo} onMemo={setShareMemo} />
      )}
      {/* A record, so a sheet from the right like the editor (12/29/2026) - it was a centered card. Nothing to save: closing never asks. */}
      {cellHistory && (
        <PlannerSheet label="History" onClose={() => setCellHistory(null)} noguard
          sub={`${formatWeekday(cellHistory.date)}, ${formatDate(cellHistory.date)} · ${names[cellHistory.email] || nameOf(cellHistory.email)}`}>
          <div style={{ fontSize: FS.body, color: 'var(--muted)', marginBottom: 12 }}>Shifts that were on this day and are not anymore.</div>
          <div className="nx-fill" style={{ overflowY: 'auto', display: 'block' }}>
            <HistoryList rows={cellHistory.entries} nameOf={nameOf} groupNameOf={groupName} />
          </div>
        </PlannerSheet>
      )}
      {open === 'note' && (
        <DayNoteDialog date={noteDate} onDateChange={setNoteDate} groups={groups.filter((g) => !g.archived)} notes={data?.dayNotes || []} busy={busy}
          onSave={saveDayNote} onClose={closeOpen('note')} />
      )}
      {weatherCall && (
        <WeatherCallDialog key={`${weatherCall.groupId}|${weatherCall.date}|${weatherCall.place || ''}`} groupId={weatherCall.groupId} date={weatherCall.date} place={weatherCall.place || ''} onClose={() => setWeatherCall(null)} onChanged={() => load()} toastOk={toastOk} toastErr={toastErr} />
      )}
      {open === 'view' && (
        <ViewOptionsDialog prefs={prefs} onPrefs={setPrefs} query={query} onQuery={setQuery} groupBy={groupBy} onGroupBy={setGroupBy}
          presetFilter={presetFilter} onPresetFilter={setPresetFilter} presets={presets} canViewByShift={view === 'week'}
          twoWeeks={view === 'twoweeks' || !!prefs.twoWeeks}
          coverage={showCoverage} onCoverage={groupBy === 'group' ? (on) => setPrefs({ ...prefs, coverage: on }) : null}
          onTwoWeeks={(on) => { setPrefs({ ...prefs, twoWeeks: on }); if (view === 'week' || view === 'twoweeks') setView(on ? 'twoweeks' : 'week'); }}
          onClose={closeOpen('view')} />
      )}
      {open === 'import' && <ImportModal employees={data?.employees || []} busy={busy} onImport={importRows} onClose={closeOpen('import')} />}
      {open === 'copy' && <CopyModal groups={groups.filter((g) => !g.archived)} defaultStart={start} defaultEnd={end} busy={busy} onApply={copySchedule} onClose={closeOpen('copy')} />}
      {open === 'clear' && <ClearModal groups={groups.filter((g) => !g.archived)} defaultStart={start} defaultEnd={end} busy={busy} onApply={clearSchedule} onClose={closeOpen('clear')} />}
      {open === 'fill' && (
        <BulkModal groups={groups.filter((g) => !g.archived)} shifts={presets} allEmails={[...visibleEmails]} defaultGroupId={groupFilter}
          usualOf={usualOf} nameOf={(e) => names[e] || nameOf(e)} defaultStart={start} defaultEnd={end} busy={busy} onApply={fillAuto} onClose={closeOpen('fill')} />
      )}
      {open === 'reorder' && <ReorderTeamsModal groups={groups} busy={busy} onClose={closeOpen('reorder')} onSave={saveOrder} />}
      {addTo && (
        <AddMembersModal team={addTo} busy={busy} onClose={() => setAddTo((t) => (t === addTo ? null : t))} onManage={() => { setAddTo(null); teamAction(addTo, 'manage'); }}
          onAdd={(emails) => run(() => api.timeShiftGroupMembers(addTo.id, { add: emails }), { ok: `Added ${emails.length} ${emails.length === 1 ? 'person' : 'people'} to ${addTo.name}.`, fail: 'Could not add them.', inSheet: true })} />
      )}

      {leaveAsk && (
        <UnsavedChangesPrompt title="Save Your Changes?" saveText="Save & Share" saving={busy}
          message={`${leaveAsk.count} change${leaveAsk.count === 1 ? '' : 's'} ${leaveAsk.groupId ? 'on this team ' : ''}${leaveAsk.count === 1 ? 'has' : 'have'} not been shared with the team yet. Save & Share sends ${leaveAsk.count === 1 ? 'it' : 'them'}; Discard throws ${leaveAsk.count === 1 ? 'it' : 'them'} away.`}
          onKeepEditing={() => answerLeave('keep')} onDiscard={() => answerLeave('discard')} onSave={() => answerLeave('save')} />
      )}
      {undo && (
        <div role="status" className="m-bar" style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', zIndex: 1450, display: 'flex', alignItems: 'center', gap: 14,
          background: 'var(--ink)', color: 'var(--card)', borderRadius: 12, padding: '10px 10px 10px 16px', fontSize: 13, fontWeight: 600, boxShadow: '0 12px 32px rgba(15,23,42,0.28)', maxWidth: 'min(560px, 92vw)' }}>
          <span style={{ minWidth: 0 }}>{undo.msg}</span>
          <button type="button" onClick={undoNow} style={{ border: 'none', background: 'color-mix(in srgb, var(--card) 16%, transparent)', color: 'inherit', borderRadius: 8, padding: '6px 12px',
            fontFamily: 'inherit', fontSize: 13, fontWeight: 800, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}><Undo2 size={13} /> Undo</button>
          <button type="button" aria-label="Dismiss" onClick={() => { clearTimeout(undoTimer.current); setUndo(null); }}
            style={{ border: 'none', background: 'none', color: 'inherit', opacity: 0.7, cursor: 'pointer', display: 'inline-flex', padding: 4 }}><XIcon size={14} /></button>
        </div>
      )}
      {/* A small reference card, centered (12/29/2026): the app's own card -
          it was a hand-built box 72% of the window wide, most of it empty,
          that Escape did not close (nothing put the keyboard inside it). */}
      {keysOpen && (
        <PlannerSheet label="Keyboard Shortcuts" placement="center" width={620} noguard onClose={() => setKeysOpen(false)}>
          <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 14px', alignItems: 'center' }}>
            {SHORTCUTS.map(([k, what]) => [
              <span key={`k${k}`} style={{ justifySelf: 'start', fontSize: FS.label, fontWeight: 700, padding: '2px 7px', borderRadius: 6, border: '1px solid var(--line)', background: 'var(--bg)', whiteSpace: 'nowrap' }}>{k}</span>,
              <span key={`w${k}`} style={{ fontSize: FS.body, color: 'var(--muted)' }}>{what}</span>,
            ])}
          </div>
        </PlannerSheet>
      )}

      <style>{`.sched-cell:hover .sched-add, .sched-cell:focus-visible .sched-add { opacity: 1 !important; }
        .sched-cell .sched-add { transition: opacity var(--m-fast) ease-out; }
        .sched-cell:focus-visible { outline: 2px solid var(--wk-brand) !important; outline-offset: -2px; }
        .sched-chip:focus-visible { outline: 2px solid var(--wk-brand); outline-offset: 1px; }
        .sched-person:hover .person-tools, .sched-person:focus-within .person-tools { opacity: 1 !important; }
        .sched-group:hover .group-tools, .sched-group:focus-within .group-tools { opacity: 1 !important; }
        .sched-hdr:hover .hdr-tools, .sched-hdr:focus-within .hdr-tools { opacity: 1 !important; }
        @media (pointer: coarse) { .person-tools, .group-tools, .hdr-tools { opacity: 1 !important; } }
        .shift-menu-item:hover:not(:disabled), .shift-menu-item:focus-visible { background: var(--bg) !important; outline: none; }
        body.sched-dragging, body.sched-dragging * { cursor: grabbing !important; user-select: none !important; }
        body.sched-dragging .sched-span { pointer-events: none; }`}</style>
    </div>
  );
}

export { fmtHrs };
