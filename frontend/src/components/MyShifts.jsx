import { useEffect, useMemo, useRef, useState, useCallback, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, ChevronDown, ChevronUp, CalendarDays, Info, StickyNote, ArrowLeftRight, CloudRain, Check, CalendarCheck, Copy, RefreshCw, ClipboardList } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { zoneClock, formatHHMM, formatMonthDay, formatDate, formatDateTime } from '../lib/datetime';
import { offlineRead } from '../lib/offline/read';
import { FS } from '../lib/typeScale';
import { utcToInputTz } from '../lib/displayTz';
import { zoneOptionLabel } from '../lib/worldClockZones';
import { useNameResolver } from '../lib/useNameResolver';
import { useRole } from '../contexts/RoleContext';
import { useIsMobile } from '../lib/useIsMobile';
import { ErrorBanner, SkeletonBlocks } from './AsyncState';
import { shiftPhase } from './shiftScheduleLib';
import TeamShiftGrid from './TeamShiftGrid';
import { ALL_TEAMS } from './shifts/TeamPicker';
import ShiftRequestDialog, { PENDING } from './shifts/ShiftRequestDialog';
import { ShiftBlock, TimeOffBlock } from './shifts/ShiftBlock';
import DateBlock from './shifts/DateBlock';
import ScheduleMonth from './shifts/ScheduleMonth';
import { isoDate, parseIso, weekStartOf, paidMinutes, fmtHrs, dayFullyOff, dayShort, shortTime, shiftShortText, actualFor, viewDays } from './shifts/shiftLib';
import { useShiftRequests } from './useShiftRequests';
import MyAvailability from './MyAvailability';
import { formsForShift, jobOfShift } from '../forms/formRules';
import { ModalLoading } from './AsyncState';
import { PlaceIndexProvider } from '../lib/placeIndex';

// "Today" is the person's own day, in the zone they work in (/roles/me
// home_zone - RoleContext's myHomeZone), not the phone's: with the two apart,
// Shifts and the Time Sheet named different days today (phone review,
// 11/13/2026). It used to read the Time Sheet's display zone, which is
// California unless a Time Sheet is on screen - so an India-based person saw
// the Today mark on yesterday until early afternoon (11/17/2026). Before the
// role has answered (no zone yet) it falls back to that display zone.
const ownToday = (zone = '') => (zone ? zoneClock(zone).date : utcToInputTz(new Date().toISOString().slice(0, 19)).slice(0, 10));
// Fill a Form (Forms & Checklists, Neil 11/02/2026): a shift card's "Fill
// <title>" opens the fill sheet with the shift - loaded on first use.
const FillForm = lazy(() => import('../forms/FillForm'));

// Shifts > My Shifts (Sep 29; rebuilt Oct 2026; decluttered 10/02). A
// read-only week of the signed-in person's own SHARED shifts, with time off
// and holidays beside them: one line that says the week ("This week: 2
// shifts · 15:30 Hrs · no time off · next shift Tue 9:00a"), the 7-day
// strip of their own days, then their group's week (TeamShiftGrid) and
// their availability. A day with nothing shared shows the usual hours of
// their shift type as a reminder (never a shift, never counted) - and
// nothing at all otherwise (it used to say "Off", which reads as time
// off). Asking for a swap, an offer or an open shift lives in Workday >
// Time Off; the "Request" link under a shift here opens that same dialog
// with the shift filled in.
//
// `part` (Neil, Oct 13 2026): 'mine' is Workday > My Shifts - your own days,
// weather calls, availability; 'team' is Team > Shifts - your group's week.
// One component, one fetch: the group grid is built from the same week.

const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
// Team > Shifts' Week | Month choice (Neil, 11/04/2026), remembered in this browser.
const RANGE_KEY = 'nexus.shifts.teamRange';

// `embedded` (Pranshu, Oct 15 2026): the Workday Overview's My Schedule card.
// A My Week | Team switch in the toolbar flips between the two parts, so your
// group's week is one click away without leaving Workday; availability sits
// behind a toggle and the footer note is left out, so the card stays short.
// `focusConfirm` (Phase 3a): the publish a bell or email asked to have
// confirmed - its banner goes in front; the email's link is
// /shifts/mine?confirm=<publish id>, read once on mount.
// `trail` (Neil, 11/08/2026): what Workday appends to the week line - the
// year's time off, since its tile went.
// `pickerInto` (Neil, 12/12/2026): on a phone Workday hands in the card
// title's line, and the week picker stands there, at the end of "My
// Schedule", instead of taking a line of its own.
export default function MyShifts(props) {
  // One read of the place index for the card: a shift's site opens its property (One Place, 12/05/2026).
  return <PlaceIndexProvider><MyShiftsBody {...props} /></PlaceIndexProvider>;
}

function MyShiftsBody({ part: partProp = 'mine', embedded = false, focusConfirm = '', trail = null, pickerInto = null }) {
  const [partState, setPart] = useState(partProp);
  const part = embedded ? partState : partProp;
  const mine = part !== 'team';
  const [availOpen, setAvailOpen] = useState(false);
  const nameOf = useNameResolver();
  // `|| {}`: the role context is null outside RoleProvider (render tests).
  const { myHomeZone = '' } = useRole() || {};
  const phone = useIsMobile();
  // The small Fill / Request buttons under a shift, big enough for a thumb on a phone.
  const smallTap = phone ? { minHeight: 28, padding: '4px 9px' } : null;
  const [weekStart, setWeekStartPref] = useState('monday');
  const [cursor, setCursor] = useState(() => new Date());
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 30000); return () => clearInterval(t); }, []);
  const [teamId, setTeamId] = useState('');
  const [range, setRangeState] = useState(() => { try { return localStorage.getItem(RANGE_KEY) === 'month' ? 'month' : 'week'; } catch { return 'week'; } });
  const setRange = (r) => { setRangeState(r); try { localStorage.setItem(RANGE_KEY, r); } catch { /* private mode */ } };
  // Team > Shifts for someone in no shift group (Neil, 11/08/2026): the week
  // still draws (EmptyWeek) with one line saying why, Month is not offered
  // and a remembered Month is ignored. Kept as state from the answer, not
  // derived from `data`: a derived flag would flip back while the week
  // re-fetches and loop the range between month and week.
  const [groupless, setGroupless] = useState(false);
  const noGroup = !mine && groupless;
  // Month is Team > Shifts only: My Week (and the Workday card) stays a week.
  const monthView = !mine && !embedded && range === 'month' && !groupless;
  const monthDays = useMemo(() => (monthView ? viewDays('month', cursor) : null), [monthView, cursor]);
  const first = useMemo(() => weekStartOf(cursor, weekStart), [cursor, weekStart]);
  // Month loads just its own days: the calendar leaves the days around it blank.
  const start = isoDate(monthDays ? monthDays[0] : first), end = isoDate(monthDays ? monthDays[monthDays.length - 1] : addDays(first, 6));
  const [reload, setReload] = useState(0);
  // The forms with Show On Shift Cards this person may fill (GET /forms/mine);
  // which ones a card offers is formsForShift. A failed load is no buttons.
  const [shiftForms, setShiftForms] = useState([]);
  const [fillForm, setFillForm] = useState(null);   // { form, shift }
  useEffect(() => {
    if (!mine || typeof api.formsMine !== 'function') return undefined;
    let live = true;
    // Through the phone (forms/formsOffline.js): the buttons are there with no signal too.
    import('../forms/formsOffline').then((m) => m.loadMyForms())
      .then((r) => { if (live) setShiftForms((Array.isArray(r) ? r : r?.forms || []).filter((f) => f.showOnShifts)); }).catch(() => {});
    return () => { live = false; };
  }, [mine]);
  // Through the phone (01/01/2027): at a dead spot the week is the one this
  // phone saved, and the card says so - it used to be an error, with the
  // shift's Fill a Form button gone too. Coming back to the app reads it
  // again without clearing it (a manager may have changed it meanwhile).
  const [savedAt, setSavedAt] = useState('');
  const [back, setBack] = useState(0);
  const shownFor = useRef('');      // the week on screen, so a re-read never blanks it
  const readAt = useRef(0);
  useEffect(() => {
    let live = true;
    const week = `${start}|${end}|${reload}`;
    if (shownFor.current !== week) { setData(null); setSavedAt(''); }
    setError(null);
    readAt.current = Date.now();
    let from = '';
    offlineRead(`shifts:mine:${start}|${end}`, () => api.timeMySchedule(start, end), { onCache: (at) => { from = at; } }).then((r) => {
      if (!live) return;
      shownFor.current = week;
      setSavedAt(from);
      setData(r);
      setGroupless(!(r?.teams || []).length);
      if (r?.weekStart === 'sunday' || r?.weekStart === 'monday') setWeekStartPref(r.weekStart);
    }).catch((e) => { if (live && shownFor.current !== week) setError(e?.message || 'Your shifts could not be loaded.'); });
    return () => { live = false; };
  }, [start, end, reload, back]);
  // Actuals (Phase 1, Oct 14): what the clock said on my own past and
  // running shifts - a bar on the block, the details on hover. Fetched
  // beside the week, never blocking it; a failed call is no bars.
  // Kept with the range it was fetched for, so another week shows nothing
  // until its own answer lands (no state reset inside the effect).
  const [fetched, setFetched] = useState(null);   // { key: 'start|end', data }
  useEffect(() => {
    if (!data || monthView || start > ownToday(myHomeZone)) return undefined;
    let live = true;
    const key = `${start}|${end}`;
    Promise.resolve().then(() => api.timeSchedActuals(start, end))
      .then((r) => { if (live) setFetched({ key, data: r && typeof r === 'object' && r.cells ? r : null }); })
      .catch(() => { if (live) setFetched({ key, data: null }); });
    return () => { live = false; };
  }, [data, monthView, start, end, myHomeZone]);
  const actuals = fetched && fetched.key === `${start}|${end}` ? fetched.data : null;
  const actualOf = useCallback((s, sole) => actualFor(actuals?.cells?.[`${s.email}|${s.date}`], s, sole), [actuals]);
  const [reqs, reloadReqs] = useShiftRequests(start, end);
  const [ask, setAsk] = useState(null);          // { shift } while the request dialog is open
  // What an action did, or why it did not (11/17/2026): { text, ok, at }.
  // `ok` false is a failure, drawn in the error color; null is plain news.
  // `at` is where it is drawn - beside the control that was used ('weather',
  // 'calendar', 'texts'), else under the week. It used to be one line under
  // the week for everything, always in success green, and it never cleared.
  // Now it goes after a few seconds, or when the next action speaks.
  const [flash, setFlash] = useState(null);
  const say = useCallback((text, ok = true, at = '') => setFlash(text ? { text, ok, at } : null), []);
  useEffect(() => {
    if (!flash) return undefined;
    const t = setTimeout(() => setFlash(null), 7000);
    return () => clearTimeout(t);
  }, [flash]);
  const flashLine = (at, style) => (flash && flash.at === at ? (
    <div role={flash.ok === false ? 'alert' : 'status'} data-flash={at || 'week'}
      style={{ fontSize: 13, fontWeight: 600, color: flash.ok === false ? 'hsl(var(--color-red))' : flash.ok ? 'hsl(var(--color-green))' : 'var(--muted)', ...style }}>{flash.text}</div>
  ) : null);
  const done = (msg) => { setAsk(null); say(msg); reloadReqs(); setReload((n) => n + 1); };
  const [busyOpen, setBusyOpen] = useState('');
  // Weather calls on my days (Weather Call, Oct 2026): what a manager
  // decided and whether I have acknowledged it - one tap here does it.
  // And my own switch for the texts a weather call sends.
  const [calls, setCalls] = useState([]);
  const [prefs, setPrefs] = useState(null);
  const [acking, setAcking] = useState('');
  useEffect(() => {
    let live = true;
    api.weatherCallMine().then((r) => { if (live) setCalls(Array.isArray(r?.calls) ? r.calls : []); }).catch(() => {});
    api.weatherCallMyPrefs().then((r) => { if (live && r) setPrefs(r); }).catch(() => {});
    return () => { live = false; };
  }, [reload]);
  async function acknowledge(c) {
    setAcking(c.id);
    try { await api.weatherCallAck(c.id); setCalls((cs) => cs.map((x) => (x.id === c.id ? { ...x, ackAt: new Date().toISOString() } : x))); say('Acknowledged. Your manager can see you saw it.', true, 'weather'); }
    catch (e) { say(e?.message || 'Could not acknowledge.', false, 'weather'); }
    setAcking('');
  }
  async function setWeatherSms(on) {
    const before = prefs;
    setPrefs((p) => ({ ...p, weatherSms: on }));
    try { setPrefs(await api.weatherCallMyPrefsSave({ weatherSms: on })); }
    catch { setPrefs(before); say('Could not save that.', false, 'texts'); }
  }
  const openCalls = calls.filter((c) => !c.ackAt);
  // Shifts Phase 3a (Oct 14): the schedule comes to people. The shared
  // schedules I have not confirmed yet (newest first - the banner shows one
  // at a time), my Outlook calendar switch, and my iCal subscription link.
  // All three load beside the week and fail quiet: a failed call is simply
  // no banner, no switch, no link.
  const [confirms, setConfirms] = useState(null);   // null until the first answer
  const [confirmErr, setConfirmErr] = useState('');
  const [confirming, setConfirming] = useState('');
  const [calPrefs, setCalPrefs] = useState(null);
  // The share a bell or email pointed at: the prop (a bell, consumed by
  // Shifts.jsx right away, so it is kept here) or ?confirm= in the address
  // (the email), stripped once read so a refresh does not ask again.
  const [wanted, setWanted] = useState(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const id = params.get('confirm') || '';
      if (id) {
        params.delete('confirm');
        const rest = params.toString();
        window.history.replaceState(window.history.state, '', window.location.pathname + (rest ? `?${rest}` : ''));
      }
      return focusConfirm || id;
    } catch { return focusConfirm || ''; }
  });
  // A bell clicked while this is already up may name a share announced
  // after the list loaded: ask again (the list goes back to loading so the
  // "not waiting" check below waits for the fresh answer). State adjusted
  // during render, the React way for a prop change - not in an effect.
  const [confirmTick, setConfirmTick] = useState(0);
  const [seenFocus, setSeenFocus] = useState(focusConfirm);
  if (focusConfirm !== seenFocus) {
    setSeenFocus(focusConfirm);
    if (focusConfirm) { setWanted(focusConfirm); setConfirms(null); setConfirmTick((n) => n + 1); }
  }
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.timeMyConfirmations())
      .then((r) => { if (live) setConfirms(Array.isArray(r?.pending) ? r.pending : []); })
      .catch(() => { if (live) setConfirms((c) => c || []); });
    return () => { live = false; };
  }, [reload, confirmTick]);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.timeMyPrefsGet()).then((r) => { if (live && r && typeof r === 'object') setCalPrefs(r); }).catch(() => {});
    return () => { live = false; };
  }, [reload]);
  // The share asked for is not waiting on me (confirmed already, or it was
  // superseded and went with a later confirm): say so once, quietly.
  if (wanted && confirms && !confirms.some((c) => c.publishId === wanted)) {
    setWanted('');
    setFlash({ text: 'No confirmation is waiting for that schedule.', ok: null, at: '' });
  }
  async function confirmSchedule(c) {
    setConfirming(c.publishId); setConfirmErr('');
    setConfirms((cs) => cs.filter((x) => x.publishId !== c.publishId));   // optimistic: the next one (if any) steps up
    try { await api.timeSchedConfirm(c.publishId); }
    catch { setConfirms((cs) => (cs.some((x) => x.publishId === c.publishId) ? cs : [c, ...cs])); setConfirmErr('Could not confirm - try again.'); }
    setConfirming('');
  }
  async function setShiftCalendar(on) {
    const before = calPrefs;
    setCalPrefs((p) => ({ ...p, shiftCalendar: on }));
    try { const r = await api.timeMyPrefsSet({ shiftCalendar: on }); if (r && typeof r === 'object') setCalPrefs(r); }
    catch { setCalPrefs(before); say('Could not save that.', false, 'calendar'); }
  }
  const toConfirm = (wanted && (confirms || []).find((c) => c.publishId === wanted)) || (confirms || [])[0] || null;
  const moreWaiting = (confirms || []).length - 1;
  async function requestOpen(s) {
    setBusyOpen(s.id);
    try { await api.shiftRequestCreate({ kind: 'open', shift_id: s.id }); done('Request sent. A manager will approve it.'); }
    catch (e) { say(e?.message || 'Could not send the request.', false); }
    setBusyOpen('');
  }

  // Read on every render (the 30 s `now` tick redraws this), so the Today
  // mark moves at the person's own midnight.
  const todayKey = ownToday(myHomeZone);
  // Back in front of the person: read the week again, and when the day has
  // changed since and they were on this week, move to the week it is now.
  const dayRef = useRef(todayKey);
  const firstRef = useRef('');
  useEffect(() => { firstRef.current = start; }, [start]);
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'hidden') return;
      const today = ownToday(myHomeZone);
      const was = dayRef.current;
      dayRef.current = today;
      const weekOf = (k) => isoDate(weekStartOf(parseIso(k), weekStart));
      if (today !== was && firstRef.current === weekOf(was) && weekOf(today) !== weekOf(was)) { setCursor(parseIso(today)); return; }
      if (Date.now() - readAt.current > 30000) setBack((n) => n + 1);
    };
    const online = () => { readAt.current = 0; again(); };
    document.addEventListener('visibilitychange', again);
    window.addEventListener('pageshow', again);
    window.addEventListener('online', online);
    return () => {
      document.removeEventListener('visibilitychange', again);
      window.removeEventListener('pageshow', again);
      window.removeEventListener('online', online);
    };
  }, [myHomeZone, weekStart]);
  const days = useMemo(() => {
    if (!data) return [];
    const placed = {};
    for (const s of data.scheduled || []) (placed[s.date] ||= []).push(s);
    const off = data.timeoff || [];
    const hol = {};
    const holList = Array.isArray(data.holidays) ? data.holidays
      : Object.entries(data.holidays || {}).map(([date, h]) => ({ date, ...(h && typeof h === 'object' ? h : { name: String(h || '') }) }));
    for (const h of holList) if (h?.date) hol[h.date] = h.name || h.title || h.label || 'Company holiday';
    const dayNote = {};
    for (const n of (Array.isArray(data.dayNotes) ? data.dayNotes : [])) dayNote[n.date] = dayNote[n.date] ? `${dayNote[n.date]} · ${n.note}` : n.note;
    return (monthDays || Array.from({ length: 7 }, (_, i) => addDays(first, i))).map((d) => {
      const key = isoDate(d);
      const iso = String(d.getDay() === 0 ? 7 : d.getDay());
      const shifts = placed[key] || [];
      const p = data.shift;
      const usual = !shifts.length && p && (p.days || '').split(',').includes(iso) ? { start: p.start, end: p.end } : null;
      return { date: d, key, shifts, usual, timeoff: off.filter((t) => t.startDate <= key && t.endDate >= key), holiday: hol[key] || null, note: dayNote[key] || '', isToday: key === todayKey };
    });
  }, [data, first, monthDays, todayKey]);
  const thisWeek = !monthView && start === isoDate(weekStartOf(parseIso(todayKey), weekStart));
  const thisMonth = !!monthDays && start === `${todayKey.slice(0, 7)}-01`;
  const atNow = monthView ? thisMonth : thisWeek;
  const step = (n) => setCursor((c) => (monthView ? new Date(c.getFullYear(), c.getMonth() + n, 1) : addDays(c, 7 * n)));
  const unit = monthView ? 'Month' : 'Week';
  const clockOf = useMemo(() => {
    const seen = {};
    return (s) => (seen[s.timeZone || s.timezone || ''] ||= zoneClock(s.timeZone || s.timezone || data?.timeZone, now));
  }, [data, now]);

  // At a glance: the shift they are on (or the next one), the week's paid
  // hours, and time off. A whole approved day off takes its shifts out.
  // A week with no shift at all keeps its day boxes short (Neil, 11/08/2026).
  const anyShift = days.some((d) => d.shifts.length);
  const glance = useMemo(() => {
    if (!data) return null;
    let on = null, next = null;
    for (const d of days) {
      if (dayFullyOff(d.timeoff)) continue;
      for (const s of d.shifts) {
        const phase = shiftPhase(s, d.key, clockOf(s));
        if (phase === 'on' && !on) on = { d, s };
        else if (phase === 'ahead' && !next) next = { d, s };
      }
    }
    const worked = days.filter((d) => d.shifts.length && !dayFullyOff(d.timeoff));
    const mins = worked.reduce((m, d) => m + d.shifts.reduce((a, s) => a + paidMinutes(s), 0), 0);
    const offDays = days.filter((d) => d.timeoff.length).length;
    const pending = days.some((d) => d.timeoff.some((t) => t.status === 'pending'));
    const late = days.reduce((n, d) => n + d.shifts.filter((s) => actualOf(s, d.shifts.length === 1)?.status === 'late').length, 0);
    return { on, next, mins, shiftCount: worked.reduce((n, d) => n + d.shifts.length, 0), offDays, pending, late };
  }, [data, days, clockOf, actualOf]);

  const teams = data?.teams || [];
  // All Teams: everyone on any of your teams, once each, one under the other.
  const allTeam = useMemo(() => {
    if (teams.length < 2) return null;
    const seen = new Set();
    return { id: ALL_TEAMS, name: 'All Teams', members: teams.flatMap((t) => t.members || []).filter((m) => !seen.has(m.email) && seen.add(m.email)) };
  }, [teams]);
  const team = (teamId === ALL_TEAMS && allTeam) || teams.find((t) => t.id === teamId) || teams[0] || null;
  const teamRows = useMemo(() => {
    if (!team) return [];
    return team.members.map((m) => ({
      ...m, name: nameOf(m.email, m.name),
      days: days.map((d) => {
        const iso = String(d.date.getDay() === 0 ? 7 : d.date.getDay());
        const shifts = (m.scheduled || []).filter((s) => s.date === d.key);
        const p = m.shift;
        return { key: d.key, isToday: d.isToday, shifts, usual: !shifts.length && p && (p.days || '').split(',').includes(iso) ? { start: p.start, end: p.end } : null,
          off: (m.timeoff || []).filter((t) => t.startDate <= d.key && t.endDate >= d.key) };
      }),
    }));
  }, [team, days, nameOf]);
  const onNow = useMemo(() => {
    if (!team || !thisWeek) return [];
    return teamRows.filter((r) => r.days.some((d) => !dayFullyOff(d.off) && d.shifts.some((s) => shiftPhase(s, d.key, clockOf(s)) === 'on')));
  }, [team, teamRows, clockOf, thisWeek]);
  // Live status (Miranda, Oct 21): who in the group is working, on a break
  // or clocked out, from today's punches. This week only, again every
  // minute while the tab is in view. A failed call keeps the last map, and
  // the schedule never waits on it.
  const [liveMap, setLiveMap] = useState(null);
  const [liveLate, setLiveLate] = useState([]);   // who the server says is late right now (the strip)
  const hasTeam = !!team;
  useEffect(() => {
    if (mine || !thisWeek || !hasTeam) return undefined;
    let alive = true;
    const pull = () => {
      if (document.visibilityState === 'hidden') return;
      Promise.resolve().then(() => api.timeMyScheduleLive())
        .then((r) => { if (alive && r?.people && typeof r.people === 'object') { setLiveMap(r.people); setLiveLate(Array.isArray(r.late) ? r.late : []); } })
        .catch(() => {});
    };
    pull();
    const t = setInterval(pull, 60000);
    document.addEventListener('visibilitychange', pull);
    window.addEventListener('nexus:timeclock-changed', pull);   // my own punch shows at once
    return () => { alive = false; clearInterval(t); document.removeEventListener('visibilitychange', pull); window.removeEventListener('nexus:timeclock-changed', pull); };
  }, [mine, thisWeek, hasTeam]);
  const teamZone = data?.timeZone || '';
  const teamZoneLabel = teamZone ? zoneOptionLabel(teamZone) : '';
  const cfg = reqs?.settings || {};
  // Phase 3b: a release needs no teammate - the shift goes to the open pool.
  const canRelease = cfg.releaseShifts === true;
  const canAsk = ((reqs?.teammates || []).length > 0 && (cfg.swaps === true || cfg.offers === true)) || canRelease;
  const pendingIds = new Set((reqs?.mine || []).filter((r) => PENDING.includes(r.status)).map((r) => r.shift?.id));
  const openList = cfg.openShifts ? reqs?.openShifts || [] : [];
  const whenText = (x) => (x.d.isToday ? 'today' : x.d.key === isoDate(addDays(parseIso(todayKey), 1)) ? 'tomorrow' : dayShort(x.d.date));

  const calendarRow = (
    <>
      {mine && glance && !error && calPrefs && (
        <CalendarRow prefs={calPrefs} companyOn={calPrefs.companyOutlookCalendar === true} hasMailbox={calPrefs.hasMailbox !== false}
          onToggle={setShiftCalendar} onFlash={(text, ok = true) => say(text, ok, 'calendar')} />
      )}
      {mine && flashLine('calendar', { marginTop: -6, marginBottom: 12 })}
    </>
  );

  // Week | Month on Team > Shifts, the planner's view switch. Phones too, as the planner offers Month there.
  // It ends the team line (Neil, 12/11/2026: a line of its own wasted the space), so TeamShiftGrid draws it.
  const rangeSwitch = !mine && !embedded && !noGroup ? (
    <div role="group" aria-label="View" style={{ display: 'inline-flex', border: '1px solid var(--line)', borderRadius: 9, overflow: 'hidden', background: 'var(--card)' }}>
      {[['week', 'Week'], ['month', 'Month']].map(([k, label]) => {
        const on = (monthView ? 'month' : 'week') === k;
        return (
          <button key={k} type="button" onClick={() => setRange(k)} aria-pressed={on}
            style={{ border: 'none', padding: '6px 12px', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit',
              background: on ? 'var(--wk-brand-tint)' : 'transparent', color: on ? 'var(--wk-brand-ink)' : 'var(--muted)' }}>{label}</button>
        );
      })}
    </div>
  ) : null;

  const oneLine = phone && !embedded;
  const pickerAbove = embedded && phone && pickerInto ? pickerInto : null;
  const weekPicker = (
    <div style={{ display: 'inline-flex', alignItems: 'center', border: '1px solid var(--wk-line2)', borderRadius: 10, overflow: 'hidden', background: 'var(--card)',
      ...(oneLine ? { order: 2, marginLeft: 'auto', flexShrink: 0 } : {}) }}>
      <button type="button" onClick={() => step(-1)} title={`Previous ${unit}`} aria-label={`Previous ${unit.toLowerCase()}`}
        style={{ border: 'none', background: 'none', padding: oneLine ? '7px 7px' : '7px 9px', cursor: 'pointer', color: 'var(--muted)', display: 'flex' }}><ChevronLeft size={16} /></button>
      <button type="button" onClick={() => setCursor(parseIso(todayKey))} disabled={atNow}
        style={{ border: 'none', borderLeft: '1px solid var(--wk-line2)', borderRight: '1px solid var(--wk-line2)', background: 'none', padding: oneLine ? '7px 10px' : '7px 12px', cursor: atNow ? 'default' : 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>
        {oneLine ? 'Today' : `This ${unit}`}
      </button>
      <button type="button" onClick={() => step(1)} title={`Next ${unit}`} aria-label={`Next ${unit.toLowerCase()}`}
        style={{ border: 'none', background: 'none', padding: oneLine ? '7px 7px' : '7px 9px', cursor: 'pointer', color: 'var(--muted)', display: 'flex' }}><ChevronRight size={16} /></button>
    </div>
  );

  return (
    <div>
      {pickerAbove && createPortal(weekPicker, pickerAbove)}
      {/* A phone keeps the date and the arrows on ONE line (Neil, 12/11/2026: two lines wasted the
          room): the date leads, the arrows end the line, and the middle button says Today - the
          industry's word for "back to now" - so the date's caption still fits on a 390px screen. */}
      {/* On Workday's phone card the date and My Week | Team keep one line too
          (Neil, 12/12/2026): the date's caption ends in "..." before the switch wraps. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: oneLine || (embedded && phone) ? 'nowrap' : 'wrap', marginBottom: 10 }}>
        {!pickerAbove && weekPicker}
        {/* The decorated date, same as the Schedule's: calendar tile, "Sep 28 - Oct 4",
            the year and week under it; a click picks a week from a month calendar. */}
        <DateBlock view={monthView ? 'month' : 'week'} first={start} last={end} weekStart={weekStart} compact={phone} onPick={(ds) => setCursor(parseIso(ds))} />
        {embedded && (
          <div role="tablist" aria-label="Whose week" style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex', gap: 2, background: 'var(--wk-line2)', borderRadius: 9, padding: 2 }}>
            {[['mine', 'My Week'], ['team', 'Team']].map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={part === k} onClick={() => setPart(k)}
                style={{ border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, padding: phone ? '5px 10px' : '5px 12px', borderRadius: 7, whiteSpace: 'nowrap',
                  background: part === k ? 'var(--card)' : 'transparent', color: part === k ? 'var(--ink)' : 'var(--muted)', boxShadow: part === k ? '0 1px 2px rgba(0,0,0,0.08)' : 'none' }}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {mine && toConfirm && (
        <div role="note" aria-label="Confirm your schedule" data-confirm-banner={toConfirm.publishId} className="nx-needs-you--card"
          style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px', borderRadius: 12, marginBottom: 12,
            background: 'var(--wk-brand-tint)', border: '1px solid var(--wk-brand)' }}>
          <CalendarCheck size={16} style={{ color: 'var(--wk-brand-ink)', flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 200, fontSize: 13 }}>
            Your schedule was shared{toConfirm.at ? ` on ${formatDate(toConfirm.at)}` : ''}{toConfirm.by ? ` by ${nameOf(toConfirm.by, toConfirm.by)}` : ''}
            {Number(toConfirm.changes) > 0 ? ` (${toConfirm.changes} change${Number(toConfirm.changes) === 1 ? '' : 's'})` : ''} - have a look and confirm.
            {moreWaiting > 0 && <span style={{ color: 'var(--muted)', fontSize: 12 }}> {moreWaiting} more waiting.</span>}
            {confirmErr && <span role="status" style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{confirmErr}</span>}
          </div>
          <button type="button" className="primary-btn" onClick={() => confirmSchedule(toConfirm)} disabled={confirming === toConfirm.publishId} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <Check size={13} /> Confirm
          </button>
        </div>
      )}

      {mine && openCalls.length > 0 && (
        <div style={{ display: 'grid', gap: 8, marginBottom: 12 }}>
          {openCalls.map((c) => (
            <div key={c.id} role="alert" data-weather-call={c.id} className="nx-needs-you--card" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px', borderRadius: 12,
              background: c.status === 'reinstated' ? 'hsl(var(--color-green) / 0.1)' : 'hsl(var(--color-orange) / 0.1)', border: `1px solid ${c.status === 'reinstated' ? 'hsl(var(--color-green) / 0.4)' : 'hsl(var(--color-orange) / 0.4)'}` }}>
              <CloudRain size={16} style={{ color: c.status === 'reinstated' ? 'hsl(var(--color-green))' : 'hsl(var(--color-orange))', flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ fontSize: 13, fontWeight: 800 }}>{c.headline}</div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>{c.groupName} · {formatMonthDay(parseIso(c.date))}{c.reason ? ` · ${c.reason}` : ''}{c.outcome === 'cancelled' && c.status === 'active' ? ' · The day is unpaid.' : ''}</div>
              </div>
              <button type="button" className="primary-btn" onClick={() => acknowledge(c)} disabled={acking === c.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <Check size={13} /> Acknowledge
              </button>
            </div>
          ))}
        </div>
      )}
      {/* Beside the weather calls, and still there once the last one is acknowledged. */}
      {mine && flashLine('weather', { marginBottom: 12 })}

      {mine && glance && !error && (
        <div role="status" aria-label="Week summary" style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12, lineHeight: 1.5 }}>
          {thisWeek ? 'This week' : 'That week'}: <b style={{ color: 'var(--ink)' }}>{glance.shiftCount} shift{glance.shiftCount === 1 ? '' : 's'}</b>
          {' · '}<b style={{ color: 'var(--ink)' }}>{fmtHrs(glance.mins)}</b>
          {' · '}{glance.offDays ? <b style={{ color: 'hsl(var(--color-orange))' }}>{glance.offDays} day{glance.offDays === 1 ? '' : 's'} off{glance.pending ? ' (one requested)' : ''}</b> : 'no time off'}
          {' · '}{glance.on ? <><b style={{ color: 'hsl(var(--color-green))' }}>on shift now</b> until {shortTime(glance.on.s.end)}</>
            : glance.next ? <>next shift <b style={{ color: 'var(--ink)' }}>{whenText(glance.next)} {shiftShortText(glance.next.s)}</b></>
              : 'next shift none'}
          {glance.late > 0 && <> · <b style={{ color: 'hsl(var(--color-orange))' }}>{glance.late} late</b></>}
        </div>
      )}
      {/* The year's time off (Workday's `trail`) is its own line: it never
          waits on the shifts fetch, the Team toggle or an error, and it does
          not read "That week: ... Time off this year" when stepping weeks. */}
      {trail && (
        <div data-trail style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12, lineHeight: 1.5 }}>{trail}</div>
      )}
      {/* Workday (embedded) keeps the calendar link under the week, so the
          days come right after the week line (UI pass, 12/02/2026). */}
      {!embedded && calendarRow}

      {savedAt && !error && <p role="status" style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 10px' }}>Opened from this phone (saved {formatDateTime(savedAt)}).</p>}
      {error ? (
        <ErrorBanner message="Your shifts could not be loaded right now." onRetry={() => setReload((n) => n + 1)} />
      ) : !data ? (
        <SkeletonBlocks count={7} height={96} gridTemplateColumns="repeat(auto-fill, minmax(150px, 1fr))" />
      ) : !mine ? null : (phone && days.every(quietDay)) ? <QuietWeek days={days} /> : (
        /* Workday (embedded) reads the week as a LIST of days - the day on
           the left, its shifts in full beside it, hairlines between (UI
           pass, 12/02/2026: seven narrow cards cut "9:00a - 6:00p" and the
           site's name short). Team > Shifts keeps its day cards. */
        <div data-week-list={embedded ? '' : undefined} style={embedded ? { display: 'grid' }
          : { display: 'grid', gridTemplateColumns: phone ? '1fr' : 'repeat(auto-fill, minmax(150px, 1fr))', gap: phone ? 6 : 10 }}>
          {days.map((d, i) => (
            <div key={d.key} data-day={d.key} style={embedded ? {
              display: 'grid', gridTemplateColumns: '92px minmax(0, 1fr)', columnGap: 14, alignItems: 'start', padding: '10px 0',
              borderTop: i ? '1px solid var(--line)' : 'none',
            } : {
              background: 'var(--card)', border: `1px solid ${d.isToday ? 'var(--wk-brand)' : 'var(--wk-line2)'}`, borderRadius: 12, padding: '10px 11px', minHeight: phone ? 0 : anyShift ? 96 : 56,
              boxShadow: d.isToday ? '0 0 0 3px var(--wk-brand-tint)' : 'var(--wk-shadow)', display: 'flex', flexDirection: 'column', gap: 5,
            }}>
              <DayHead d={d} first={i === 0} row={embedded} />
              <DayBody row={embedded}>
              {d.holiday && <div style={{ fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-blue))', display: 'flex', alignItems: 'center', gap: 5 }}><CalendarDays size={11} /> {d.holiday}</div>}
              {d.note && <div title={d.note} style={{ fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-orange))', display: 'flex', alignItems: 'flex-start', gap: 5 }}><StickyNote size={11} style={{ flexShrink: 0, marginTop: 2 }} /> <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.note}</span></div>}
              {d.timeoff.map((t, i2) => <TimeOffBlock key={t.id || i2} off={t} style={{ marginBottom: 0 }} />)}
              {d.shifts.map((s) => {
                const askable = canAsk && s.date >= todayKey && !pendingIds.has(s.id);
                return (
                  <ShiftBlock key={s.id} shift={s} teamZone={teamZone} actual={actualOf(s, d.shifts.length === 1)} tapActual
                    style={{ marginBottom: 0, ...(embedded ? { border: 'none', background: 'transparent', padding: 0, borderRadius: 0, maxWidth: 380 } : null) }}>
                    {s.note && <div style={{ fontSize: 11, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.note}</div>}
                    {formsForShift(shiftForms, s, data?.teams).map((f) => (
                      <button key={f.id} type="button" onClick={() => setFillForm({ form: f, shift: s })} aria-label={`Fill ${f.title}`}
                        style={{ alignSelf: 'flex-start', marginTop: 3, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, padding: '1px 7px', borderRadius: 6,
                          border: '1px solid var(--wk-line2)', background: 'var(--card)', color: 'var(--ink)', cursor: 'pointer', fontFamily: 'inherit', maxWidth: '100%', ...smallTap }}>
                        <ClipboardList size={10} style={{ flexShrink: 0 }} /> <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Fill {f.title}</span>
                      </button>
                    ))}
                    {pendingIds.has(s.id) ? <div style={{ fontSize: 11, color: 'hsl(var(--color-orange))', fontWeight: 600, marginTop: 2 }}>Request Pending</div>
                      : askable && (
                        <button type="button" onClick={() => setAsk({ shift: s })} aria-label={`Request a swap${canRelease ? ', offer or release' : ' or offer'} for ${formatHHMM(s.start)} - ${formatHHMM(s.end)}`}
                          style={{ alignSelf: 'flex-start', marginTop: 3, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, padding: '1px 7px', borderRadius: 6,
                            border: '1px solid var(--wk-line2)', background: 'var(--card)', color: 'var(--ink)', cursor: 'pointer', fontFamily: 'inherit', ...smallTap }}>
                          <ArrowLeftRight size={10} /> Request
                        </button>
                      )}
                  </ShiftBlock>
                );
              })}
              {!d.shifts.length && !d.holiday && !d.timeoff.length && d.usual && (
                <div title="Your regular hours. No shift is shared for this day yet." style={{ marginTop: 'auto', border: '1px dashed var(--wk-line2, var(--line))', borderRadius: 6, padding: '4px 8px' }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)' }}>Usual Hours</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>{formatHHMM(d.usual.start)} - {formatHHMM(d.usual.end)}</div>
                </div>
              )}
              {embedded && !d.shifts.length && !d.holiday && !d.timeoff.length && !d.note && !d.usual && (
                <span style={{ fontSize: FS.body, color: 'var(--wk-faint, var(--muted))' }}>No shift</span>
              )}
              </DayBody>
            </div>
          ))}
        </div>
      )}

      {flashLine('', { marginTop: 12 })}
      {fillForm && (
        <Suspense fallback={<ModalLoading zIndex={4100} />}>
          <FillForm templateId={fillForm.form.id} shiftId={fillForm.shift.id} workSiteId={fillForm.form.workSiteId || ''} projectId={jobOfShift(fillForm.shift)} onClose={() => setFillForm(null)}
            onSent={(entry) => say(`${entry?.title || fillForm.form.title} sent`)} />
        </Suspense>
      )}
      {ask && reqs && (
        <ShiftRequestDialog reqs={reqs} myShifts={(data?.scheduled || []).filter((s) => s.date >= todayKey)} shift={ask.shift} kind={cfg.swaps === true ? 'swap' : cfg.offers === true ? 'offer' : 'release'}
          nameOf={nameOf} onClose={() => setAsk(null)} onDone={done} />
      )}

      {mine ? null : data && team ? (
        <TeamShiftGrid teams={teams} team={team} allTeam={allTeam} onPickTeam={setTeamId} days={days} rows={teamRows} onNow={onNow}
          openShifts={openList} onRequestOpen={requestOpen} busyOpenId={busyOpen} thisWeek={thisWeek} live={thisWeek ? liveMap : null} late={thisWeek ? liveLate : []}
          timeZoneLabel={teamZoneLabel} teamZone={teamZone} trailing={rangeSwitch}
          body={monthView ? (
            // Read-only: a day opens its week, never an editor.
            <ScheduleMonth days={days.map((d) => d.date)} shifts={team.members.flatMap((m) => m.scheduled || [])} openShifts={openList}
              timeoff={team.members.flatMap((m) => (m.timeoff || []).map((t) => ({ status: 'approved', ...t, email: String(m.email || '').toLowerCase() })))}
              holidayDates={new Set(days.filter((d) => d.holiday).map((d) => d.key))} holidayNames={Object.fromEntries(days.filter((d) => d.holiday).map((d) => [d.key, d.holiday]))}
              notes={Object.fromEntries(days.filter((d) => d.note).map((d) => [d.key, d.note]))} visibleEmails={new Set(teamRows.map((r) => String(r.email || '').toLowerCase()))}
              names={Object.fromEntries(teamRows.map((r) => [String(r.email || '').toLowerCase(), r.name]))}
              people={Object.fromEntries(teamRows.map((r) => [String(r.email || '').toLowerCase(), { name: r.name, photoUrl: r.photoUrl }]))}
              weekStart={weekStart} teamZone={teamZone} showHours={false} onOpenDay={(ds) => { setCursor(parseIso(ds)); setRange('week'); }} />
          ) : null} />
      ) : data ? (
        <div>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12 }}>Your manager shares shifts here. Swaps and open-shift requests are in Workday &gt; Time Off.</div>
          <EmptyWeek days={days} phone={phone} embedded={embedded} />
          {teamZoneLabel && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>Times in {teamZoneLabel}</div>}
        </div>
      ) : null}

      {embedded && <div style={{ marginTop: 14 }}>{calendarRow}</div>}
      {mine && embedded && (
        <button type="button" onClick={() => setAvailOpen((v) => !v)} aria-expanded={availOpen}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 12, padding: 0, border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>
          {availOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />} My Availability
        </button>
      )}
      {mine && (!embedded || availOpen) && <MyAvailability />}

      {!embedded && !noGroup && <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 14, fontSize: 12, color: 'var(--muted)' }}>
        <Info size={13} style={{ flexShrink: 0 }} />
        <span>
          Shifts are set by your manager. Only shifts they have shared appear here - ask them if something looks wrong.
          {mine && data?.shift && ' Usual hours are your regular schedule, shown on days with no shared shift.'}
          {' '}Swaps, offers{canRelease ? ', releases' : ''} and open-shift requests are in Workday &gt; Time Off.
        </span>
      </div>}
      {/* The texts switch is for people in a weather department only (10/29/2026). */}
      {mine && prefs && prefs.weatherOn !== false && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 13, cursor: 'pointer', color: 'var(--ink)' }}>
          <input type="checkbox" checked={prefs.weatherSms !== false} onChange={(e) => setWeatherSms(e.target.checked)} aria-label="Text me when a weather call changes my shift" />
          Text me when a weather call changes my shift{prefs.phone ? '' : ' (no phone number on file - ask HR to add one)'}
        </label>
      )}
      {mine && flashLine('texts', { marginTop: 6 })}
    </div>
  );
}

// A day card's header: the day ("Mon 16"), the month on the week's first day
// and on the 1st, and Today. In a narrow column (the Workday card's seven
// across) the three did not fit and the next card cut Today off - "Mon 16 Nov
// Tod" (11/17/2026). Today's own card drops the month (Today already says
// where the week is), and the row wraps rather than run under its neighbor,
// so the day, the date and Today are whole at every width. Plain colored
// text, on the type scale (FS.body for the day, FS.meta for the rest).
function DayHead({ d, first, row = false }) {
  const month = (first || d.date.getDate() === 1) && !d.isToday;
  return (
    <div data-day-head="" style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: 5, rowGap: 0, minWidth: 0 }}>
      <span style={{ fontSize: FS.body, fontWeight: row ? 600 : 800, color: d.isToday ? 'var(--wk-brand-ink)' : 'var(--ink)', whiteSpace: 'nowrap' }}>{dayShort(d.date)}</span>
      {month && <span style={{ fontSize: FS.meta, fontWeight: 600, color: 'var(--muted)', whiteSpace: 'nowrap' }}>{formatMonthDay(d.date).replace(/ \d+$/, '')}</span>}
      {d.isToday && <span style={{ fontSize: FS.meta, fontWeight: 700, color: 'var(--wk-brand-ink)', whiteSpace: 'nowrap', marginLeft: row ? 0 : 'auto' }}>Today</span>}
    </div>
  );
}

// A day's contents: beside the day in Workday's week list, straight into the
// day card everywhere else.
function DayBody({ row, children }) {
  return row ? <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>{children}</div> : children;
}

// A week with nothing in it, on a phone (Neil, 11/13/2026: yes to the phone
// review's "one line, not seven No shifts cards"): one card saying so, with a
// company holiday named under it. A computer keeps the seven day cells.
const quietDay = (d) => !d.shifts?.length && !d.timeoff?.length && !d.note;   // a holiday is named on the card
function QuietWeek({ days }) {
  const holidays = days.filter((d) => d.holiday);
  return (
    <div data-quiet-week="" style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 12, padding: '12px 14px',
      boxShadow: 'var(--wk-shadow)', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 13, color: 'var(--muted)' }}>No shifts this week</div>
      {holidays.map((d) => (
        <div key={d.key} style={{ fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-blue))', display: 'flex', alignItems: 'center', gap: 5 }}>
          <CalendarDays size={11} /> {dayShort(d.date)} {formatMonthDay(d.date)} - {d.holiday}
        </div>
      ))}
    </div>
  );
}

// The group's week for someone in no shift group (Neil, 11/08/2026): seven
// day cells - the day, a company holiday's name, else "No shifts". Nothing
// personal (own shifts, time off, Request, actuals): a group view, not My Week.
function EmptyWeek({ days, phone, embedded }) {
  if (phone) return <QuietWeek days={days} />;
  return (
    <div data-empty-week="" style={{ display: 'grid', gridTemplateColumns: phone ? '1fr' : embedded ? 'repeat(7, minmax(0, 1fr))' : 'repeat(auto-fill, minmax(150px, 1fr))', gap: phone ? 6 : 10 }}>
      {days.map((d, i) => (
        <div key={d.key} style={{
          background: 'var(--card)', border: `1px solid ${d.isToday ? 'var(--wk-brand)' : 'var(--wk-line2)'}`, borderRadius: 12, padding: '10px 11px', minHeight: phone ? 0 : 96,
          boxShadow: d.isToday ? '0 0 0 3px var(--wk-brand-tint)' : 'var(--wk-shadow)', display: 'flex', flexDirection: 'column', gap: 5,
        }}>
          <DayHead d={d} first={i === 0} />
          {d.holiday ? <div style={{ fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-blue))', display: 'flex', alignItems: 'center', gap: 5 }}><CalendarDays size={11} /> {d.holiday}</div>
            : <div style={{ fontSize: 13, color: 'var(--muted)' }}>No shifts</div>}
        </div>
      ))}
    </div>
  );
}

// The Calendar row under the week line (Shifts Phase 3a): my Outlook
// calendar switch (a personal opt-out; the company's own switch off = no
// switch, one line that says so; no Microsoft 365 mailbox on file = the
// same, the switch would do nothing) and "Subscribe in another calendar",
// which reveals my iCal link with Copy and New Link. The link is fetched
// only when asked for; a new link is confirmed first because the old one
// stops working in every calendar that uses it. `prefs` is GET
// /timeclock/my-prefs: {shiftCalendar, companyOutlookCalendar, hasMailbox}.
export function CalendarRow({ prefs, companyOn, hasMailbox = true, onToggle, onFlash }) {
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState(null);     // { url } | { error }
  const [copied, setCopied] = useState(false);
  const [rotating, setRotating] = useState(false);
  const urlRef = useRef(null);
  useEffect(() => {
    if (!open || link) return undefined;
    let live = true;
    Promise.resolve().then(() => api.timeMyIcalLink())
      .then((r) => { if (live) setLink(r?.url ? { url: r.url } : { error: 'The link is not available right now.' }); })
      .catch(() => { if (live) setLink({ error: 'The link is not available right now.' }); });
    return () => { live = false; };
  }, [open, link]);
  async function copy() {
    const url = link?.url || '';
    let ok = false;
    try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(url); ok = true; } } catch { ok = false; }
    if (!ok) {
      // No clipboard API (or it was refused): select the text so Ctrl+C takes it.
      try { urlRef.current?.focus(); urlRef.current?.select(); ok = typeof document.execCommand === 'function' && document.execCommand('copy'); } catch { ok = false; }
    }
    setCopied(!!ok);
    if (ok) setTimeout(() => setCopied(false), 1600);
  }
  async function rotate() {
    const sure = await dialog.confirm('Make a new link? The old one stops working in every calendar that uses it - you will need to subscribe again with the new link.', { title: 'New Link', confirmText: 'New Link' });
    if (!sure) return;
    setRotating(true);
    try { const r = await api.timeMyIcalRotate(); setLink(r?.url ? { url: r.url } : { error: 'The link is not available right now.' }); setCopied(false); onFlash?.('New link made. The old one no longer works.'); }
    catch (e) { onFlash?.(e?.message || 'Could not make a new link.', false); }
    setRotating(false);
  }
  const on = !!prefs && prefs.shiftCalendar !== false;
  return (
    <div data-calendar-row="" style={{ marginBottom: 12, fontSize: 13 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <CalendarDays size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
        {/* Off by default (Oct 15 2026): with the company switch off there
            is no Outlook line at all, only the subscribe link. */}
        {!companyOn ? null : !hasMailbox ? (
          <span style={{ color: 'var(--muted)' }} title="Your shifts cannot be added to an Outlook calendar until your Nexus profile is linked to a Microsoft 365 account.">Outlook calendar: no Microsoft 365 mailbox on file</span>
        ) : (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: prefs ? 'pointer' : 'default', color: 'var(--ink)' }}>
            <span>In your Outlook calendar</span>
            <button type="button" role="switch" aria-checked={on} aria-label="In your Outlook calendar" onClick={() => onToggle(!on)} disabled={!prefs}
              title={on ? 'Your shared shifts are added to your Outlook calendar. Turn this off to keep them out.' : 'Your shifts stay out of your Outlook calendar.'}
              style={{ border: 'none', background: 'none', padding: 0, cursor: prefs ? 'pointer' : 'default', display: 'inline-flex' }}>
              <span aria-hidden="true" style={{ width: 26, height: 15, borderRadius: 999, background: on ? 'var(--wk-brand)' : 'var(--line)', position: 'relative', flexShrink: 0, transition: 'background .15s' }}>
                <span style={{ position: 'absolute', top: 2, left: on ? 13 : 2, width: 11, height: 11, borderRadius: '50%', background: '#fff', transition: 'left .15s', boxShadow: '0 1px 2px rgba(0,0,0,.2)' }} />
              </span>
            </button>
          </label>
        )}
        {companyOn && <span aria-hidden="true" style={{ color: 'var(--muted)' }}>·</span>}
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
          style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, color: 'var(--wk-brand-ink)' }}>
          Subscribe in another calendar
        </button>
      </div>
      {open && (
        <div data-ical="" style={{ marginTop: 8, padding: '8px 10px', border: '1px solid var(--wk-line2)', borderRadius: 10, background: 'var(--card)', display: 'grid', gap: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>Add this link as a calendar subscription in Google Calendar, Apple Calendar or any calendar app. Anyone with the link sees your shifts, so keep it to yourself.</div>
          {!link ? <div style={{ fontSize: 12, color: 'var(--muted)' }}>Getting your link...</div>
            : link.error ? <div style={{ fontSize: 12, color: 'var(--muted)' }}>{link.error}</div> : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <input ref={urlRef} readOnly value={link.url} aria-label="Calendar subscription link" className="form-input" onFocus={(e) => e.target.select()}
                  style={{ flex: 1, minWidth: 200, fontSize: 12, padding: '4px 8px', fontFamily: 'inherit' }} />
                <button type="button" className="secondary-btn" onClick={copy} style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  {copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
                </button>
                <button type="button" className="secondary-btn" onClick={rotate} disabled={rotating} title="A new link; the old one stops working" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <RefreshCw size={12} /> New Link
                </button>
              </div>
            )}
        </div>
      )}
    </div>
  );
}
