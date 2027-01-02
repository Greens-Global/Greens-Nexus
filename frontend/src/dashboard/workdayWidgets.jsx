// Workday widgets (phase 2 of the dashboard widget plan, Neil, Sep 24) - the
// four tiles every employee can use, all backed by endpoints that already
// existed: Time Clock (status + hours, hands off to the Time Clock screen for
// the punch itself), My Requests (time off + punch corrections + Ask HR in one
// list), Due Back Soon (my checkouts by due date + assignments waiting on my
// accept) and Coming Up (birthdays and company holidays as a short list).
//
// Loaded lazily from widgets.jsx (same as panels.jsx) so the main dashboard
// bundle does not grow; DashCard / navigate come from widgets.jsx so these
// read exactly like every other tile.
import { useState, useEffect } from 'react';
import { ArrowRight, ArrowUpRight, Cake, CalendarDays, Clock, Package, HandCoins } from 'lucide-react';
import { api } from '../api';
import { useTimeStatus } from '../lib/useTimeStatus';
import { useRole } from '../contexts/RoleContext';
import { formatDate, formatTime, formatMonthDay } from '../lib/datetime';
import { DashCard, navigate } from './widgets.jsx';
import { MoreRow, WidgetError, WidgetSkeleton } from './listParts.jsx';
import { openSession } from './essentials/punchMath.js';

export const noteStyle = { fontSize: 13, color: 'var(--muted)', padding: 'var(--dash-empty-pad, 24px 8px)', textAlign: 'center', lineHeight: 1.5 };
const fmtH = (m) => `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
const DAY_MS = 86400000;
// Local calendar date as YYYY-MM-DD - the key the time clock's `days` map uses.
const localKey = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
// Server timestamps in the time clock are UTC without a zone marker.
const utc = (s) => new Date(/Z|[+-]\d\d:\d\d$/.test(s) ? s : s + 'Z');
// Midnight-to-midnight day difference in local time (negative = past).
const daysUntil = (d, now) => Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / DAY_MS);

// One list row: icon chip, title + meta, a status word on the right. Flat -
// color is a dot and the word, never a pill (Neil's editorial style).
const STATUS_TONE = {
  pending: 'orange', open: 'orange', approved: 'green', resolved: 'green',
  rejected: 'red', overdue: 'red', cancelled: 'muted', canceled: 'muted',
};
// `metaLines`: clamp the second line to that many lines (the whole text stays
// in its tooltip) - a long "worst item" sentence ran five lines on a phone.
export function Row({ Icon, title, meta, status, statusLabel, onClick, metaLines = 0 }) {
  const tone = STATUS_TONE[status] || 'blue';
  const color = tone === 'muted' ? 'var(--muted)' : `hsl(var(--color-${tone}))`;
  // No onClick = a plain, non-interactive row (Coming Up: there is no screen
  // an employee can open for a birthday - People is supervisor-only).
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag onClick={onClick} className={onClick ? 'dash-link-row' : undefined}
      style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 8px', border: 'none', background: 'none', borderRadius: 8, cursor: onClick ? 'pointer' : 'default', textAlign: 'left', fontFamily: 'var(--wk-font)', width: '100%', color: 'var(--ink)', boxSizing: 'border-box' }}
      onMouseEnter={onClick ? (e => e.currentTarget.style.background = 'var(--mist)') : undefined}
      onMouseLeave={onClick ? (e => e.currentTarget.style.background = 'none') : undefined}>
      {Icon && <span className="dk-chip dk-chip--blue" style={{ width: 28, height: 28, borderRadius: 7, flexShrink: 0 }}><Icon size={14} /></span>}
      <span style={{ flex: 1, minWidth: 0 }}>
        <span title={typeof title === 'string' ? title : undefined} style={{ display: 'block', fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</span>
        {meta && <span title={metaLines && typeof meta === 'string' ? meta : undefined}
          style={{ display: metaLines ? '-webkit-box' : 'block', fontSize: 12, color: 'var(--muted)',
            ...(metaLines ? { WebkitLineClamp: metaLines, WebkitBoxOrient: 'vertical', overflow: 'hidden' } : null) }}>{meta}</span>}
      </span>
      {statusLabel && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600, color, flexShrink: 0 }}>
          <span style={{ width: 6, height: 6, borderRadius: 99, background: color }} /> {statusLabel}
        </span>
      )}
    </Tag>
  );
}

// ── Time Clock ───────────────────────────────────────────────────────────────
// Status, a live "today" total and the last 7 days, from /timeclock/status -
// the same call Home's "My hours" pane makes. The punch itself stays on the
// Time Clock screen (day-message gate, geolocation, agent pairing, the
// never-lose-a-punch queue) - this tile only hands off there. Re-fetches when
// the tab regains focus so a punch made on the Time Clock screen or from the
// floating pill shows up here without a reload.
//
// Shaped like a stat tile (Neil, Sep 29: the old 3-row card with its own
// header, status line, two stacked numerals and a full button was "too
// big"): the dk-stat anatomy at two rows - chip + status on one line, today
// and the week side by side on one baseline, one quiet action line with the
// last punch opposite it - and the whole tile is the click target, so it sits
// next to KPI tiles as an equal.
const PUNCH_WORD = { in: 'in', out: 'out', break_start: 'break', break_end: 'back' };
export function TimeClockWidget() {
  // The shared read (lib/useTimeStatus): one request for this tile, the
  // floating timer and anything else on screen. null = pending,
  // { error: true } = it has never answered.
  const { status: shared, loaded, failed, reload } = useTimeStatus({ pollMs: 120000 });
  const status = shared ?? (loaded ? {} : failed ? { error: true } : null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const onFocus = () => { if (document.visibilityState !== 'hidden') reload(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [reload]);
  // The totals are whole minutes, so a 15s tick keeps them honest without
  // re-rendering the board every second.
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 15000); return () => clearInterval(t); }, []);

  const last = status?.lastPunch;
  const stale = !!status?.staleOpenShift;
  const clockedIn = !!(last && last.kind !== 'out') && !stale;
  const onBreak = clockedIn && last?.kind === 'break_start';
  const days = status?.days || {};
  // The open shift's minutes so far, breaks excluded - the same number My
  // Time shows (essentials/punchMath.js). This used to be "minutes since the
  // last punch", which after a break dropped everything before it.
  const elapsedMin = clockedIn ? (openSession(days, last, now)?.workedMin || 0) : 0;
  const todayMin = (days[localKey(now)]?.workedMin || 0) + elapsedMin;
  let weekMin = elapsedMin;
  for (let i = 0; i < 7; i++) weekMin += days[localKey(new Date(now.getTime() - i * DAY_MS))]?.workedMin || 0;

  const state = !status ? 'Loading' : status.error ? 'Unavailable' : stale ? 'Shift Not Closed' : onBreak ? 'On Break' : clockedIn ? 'Clocked In' : 'Clocked Out';
  const tone = stale ? 'red' : onBreak ? 'orange' : clockedIn ? 'green' : 'muted';
  const stateColor = tone === 'muted' ? 'var(--wk-faint)' : `var(--wk-${tone})`;
  // "in at 9:02 AM" - the last punch, on the action row opposite the link
  // (on the status line it truncated at three columns).
  const since = status && !status.error && last?.at ? `${PUNCH_WORD[last.kind] || last.kind} at ${formatTime(utc(last.at))}` : '';
  const cta = !status || status.error ? 'Open Time Clock' : clockedIn || stale ? 'Open Time Clock' : 'Punch In';
  const go = () => navigate('timeclock', 'overview');

  // Exempt with a shift still open (the flag was set mid-shift): keep the
  // live tile so they can still punch out (Oct 16).
  if (status?.timeTrackingExempt && !clockedIn && !stale) {
    return (
      <div className="dk-stat" role="button" onClick={go} style={{ height: '100%', boxSizing: 'border-box', justifyContent: 'center' }}>
        <span className="dk-stat-top"><span className="dk-chip dk-chip--green"><Clock /></span><ArrowUpRight size={15} className="dk-stat-arrow" /></span>
        <span className="dk-stat-label" style={{ marginTop: 12 }}>Time Clock</span>
        <span className="dk-stat-sub">Time tracking is not required for your role.</span>
      </div>
    );
  }
  // Sized to fit a 2-row tile (130px on desktop, 1px border + 10px padding
  // each side = 108px of content): 26 chip + 6 + 26 numeral + 15 label + 6 +
  // 16 action line = 95px, so nothing is cut at three or four columns.
  const num = { fontSize: 24, fontWeight: 800, letterSpacing: '-.02em', lineHeight: 1, fontVariantNumeric: 'tabular-nums', color: 'var(--wk-ink)', whiteSpace: 'nowrap' };
  const lbl = { fontSize: 12, lineHeight: 1.3, color: 'var(--wk-faint)', marginTop: 1, whiteSpace: 'nowrap' };
  return (
    <div className="dk-stat" role="button" onClick={go} title={cta}
      style={{ height: '100%', boxSizing: 'border-box', justifyContent: 'center', padding: '10px 16px', gap: 0, overflow: 'hidden' }}>
      <span className="dk-stat-top" style={{ gap: 10 }}>
        <span className={`dk-chip dk-chip--${tone === 'muted' ? 'blue' : tone}`} style={{ width: 26, height: 26, borderRadius: 7 }}><Clock /></span>
        <span style={{ flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: stateColor, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          <span style={{ width: 7, height: 7, borderRadius: 99, background: stateColor, flexShrink: 0 }} />
          {state}
        </span>
        <ArrowUpRight size={15} className="dk-stat-arrow" />
      </span>
      <span style={{ display: 'flex', alignItems: 'flex-end', gap: 22, marginTop: 6, minWidth: 0 }}>
        <span style={{ minWidth: 0 }}>
          <span style={{ display: 'block', ...num }}>{status && !status.error ? fmtH(todayMin) : '--'}</span>
          <span style={{ display: 'block', ...lbl }}>Today</span>
        </span>
        <span style={{ minWidth: 0 }}>
          <span style={{ display: 'block', ...num, fontSize: 18, color: 'var(--wk-dim)' }}>{status && !status.error ? fmtH(weekMin) : '--'}</span>
          <span style={{ display: 'block', ...lbl }}>Last 7 days</span>
        </span>
      </span>
      <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginTop: 6, width: '100%', minWidth: 0, lineHeight: 1.3 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, fontWeight: 600, color: 'var(--wk-green)', whiteSpace: 'nowrap' }}>
          {cta} <ArrowRight size={12} />
        </span>
        {since && <span style={{ fontSize: 12, color: 'var(--wk-faint)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{since}</span>}
      </span>
    </div>
  );
}

// ── My Requests ──────────────────────────────────────────────────────────────
// Time off, punch corrections and Ask HR requests are three separate lists on
// two screens; here they are one. Pending first, then anything decided in the
// last 14 days (Neil, Sep 24) so an approval or rejection is not missed.
// Each row opens the screen that owns it.
const TIMEOFF_TYPES = { vacation: 'Vacation', sick: 'Sick', personal: 'Personal', unpaid: 'Unpaid', other: 'Other' };
const HR_REQ_LABEL = { document: 'Document update', profile: 'Profile change', question: 'Question', other: 'Request' };
const PUNCH_KIND = { in: 'Punch In', out: 'Punch Out', break_start: 'Break Start', break_end: 'Break End' };
const DECIDED_WINDOW_DAYS = 14;
const REQUESTS_SHOWN = 10;
const DUE_SHOWN = 10;
const COMING_SHOWN = 8;

export function normalizeRequests({ timeOff = [], punch = [], hr = [] }, now = new Date()) {
  const rows = [];
  for (const r of timeOff) {
    const range = r.endDate && r.endDate !== r.startDate ? `${formatDate(r.startDate)} - ${formatDate(r.endDate)}` : formatDate(r.startDate);
    rows.push({ id: `to-${r.id}`, Icon: CalendarDays, title: `${TIMEOFF_TYPES[r.type] || r.type || 'Time off'} · ${range}`, meta: 'Time off',
      status: r.status, at: r.decidedAt || r.createdAt, createdAt: r.createdAt, nav: ['timeclock', 'timeoff'] });
  }
  for (const r of punch) {
    const what = `${r.action === 'add' ? 'Add' : r.action === 'remove' ? 'Remove' : 'Fix'} ${PUNCH_KIND[r.punchKind] || r.punchKind || 'punch'}`;
    rows.push({ id: `pr-${r.id}`, Icon: Clock, title: `${what} · ${formatDate(r.localDate || r.at)}`, meta: 'Punch correction',
      status: r.status, at: r.decidedAt || r.createdAt, createdAt: r.createdAt, nav: ['timeclock', 'timesheet'] });
  }
  for (const r of hr) {
    rows.push({ id: `hr-${r.id}`, Icon: HandCoins, title: HR_REQ_LABEL[r.type] || 'HR request', meta: (r.message || '').slice(0, 60) || 'Ask HR',
      status: r.status === 'open' ? 'pending' : r.status, at: r.resolvedAt || r.createdAt, createdAt: r.createdAt, nav: ['myhr', null] });
  }
  const cutoff = now.getTime() - DECIDED_WINDOW_DAYS * DAY_MS;
  const isPending = (s) => s === 'pending' || s === 'open';
  return rows
    .filter(r => isPending(r.status) || (r.at && new Date(r.at).getTime() >= cutoff))
    .sort((a, b) => (isPending(b.status) - isPending(a.status)) || (new Date(b.at || 0) - new Date(a.at || 0)));
}

// A status word as a label, Title Case ("Pending", "In Review").
const statusWord = (s) => String(s || '').split('_').map(w => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(' ');

export function MyRequestsWidget() {
  const [state, setState] = useState({ loading: true, error: false, rows: [] });
  const [attempt, setAttempt] = useState(0);
  const [all, setAll] = useState(false);
  const retry = () => { setState(s => ({ ...s, loading: true, error: false })); setAttempt(n => n + 1); };
  useEffect(() => {
    let alive = true;
    // One list of three sources: a source that fails is dropped, but if all
    // three fail the tile says so instead of claiming there is nothing open.
    let failed = 0;
    const soft = (p) => p.catch(() => { failed += 1; return []; });
    Promise.all([soft(api.timeOffMine()), soft(api.timeMyPunchRequests()), soft(api.myHrRequests())])
      .then(([timeOff, punch, hr]) => {
        if (!alive) return;
        if (failed === 3) { setState({ loading: false, error: true, rows: [] }); return; }
        setState({ loading: false, error: false, rows: normalizeRequests({ timeOff: timeOff || [], punch: punch || [], hr: hr || [] }) });
      });
    return () => { alive = false; };
  }, [attempt]);
  const pending = state.rows.filter(r => r.status === 'pending').length;
  // The rows belong to three different screens, so "+N more" opens the rest
  // here rather than sending you to one of them.
  const shown = all ? state.rows : state.rows.slice(0, REQUESTS_SHOWN);
  return (
    <DashCard title="My Requests" sub={state.loading || state.error ? undefined : pending ? `${pending} waiting on a decision` : 'Nothing waiting'}>
      {state.loading ? (
        <WidgetSkeleton />
      ) : state.error ? (
        <WidgetError message="Couldn't load your requests." onRetry={retry} />
      ) : state.rows.length === 0 ? (
        <div style={noteStyle}>No open requests. Time off, punch corrections and HR requests show up here.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {shown.map(r => (
            <Row key={r.id} Icon={r.Icon} title={r.title} meta={r.meta} status={r.status}
              statusLabel={statusWord(r.status)}
              onClick={() => navigate(r.nav[0], r.nav[1])} />
          ))}
          <MoreRow count={state.rows.length - shown.length} onClick={() => setAll(true)} />
        </div>
      )}
    </DashCard>
  );
}

// ── Due Back Soon ────────────────────────────────────────────────────────────
// My transient checkouts by due date - the SERVER'S due date (`dueDate`, from
// the handover, in the borrower's own zone: item_due.due_fields) - plus any
// permanent assignment still waiting for my one-click accept. Overdue first.
// Both lists arrive in camelCase (items.py _checkout_to_dict and
// _assignment_to_dict).
const WITH_ME = new Set(['approved', 'pending_receipt', 'allocated']);

export function dueRows(checkouts = [], assignments = [], myEmail = '', now = new Date()) {
  const me = (myEmail || '').toLowerCase();
  const rows = [];
  for (const c of checkouts) {
    if (!WITH_ME.has(c.status)) continue;
    if (me && (c.requestedByEmail || '').toLowerCase() !== me) continue;
    let due = null, dayDiff = null;
    if (c.dueDate) {
      due = new Date(`${c.dueDate}T12:00:00`);
      dayDiff = daysUntil(due, now);
    }
    const status = dayDiff == null ? 'pending' : dayDiff < 0 ? 'overdue' : dayDiff <= 1 ? 'soon' : 'ok';
    const label = dayDiff == null ? 'Awaiting Handover'
      : dayDiff < 0 ? `Overdue ${-dayDiff} ${-dayDiff === 1 ? 'Day' : 'Days'}`
      : dayDiff === 0 ? 'Due Today' : dayDiff === 1 ? 'Due Tomorrow' : `Due in ${dayDiff} Days`;
    rows.push({ id: `co-${c.id}`, Icon: Package, title: c.itemName, meta: due ? `Return by ${formatDate(due)}` : 'Approved, not yet handed over',
      status, statusLabel: label, sort: dayDiff == null ? 1e6 : dayDiff, nav: ['inventory', 'checkouts'] });
  }
  for (const a of assignments) {
    if (a.status !== 'pending_acceptance') continue;
    if (me && (a.assigneeEmail || '').toLowerCase() !== me) continue;
    rows.push({ id: `as-${a.id}`, Icon: HandCoins, title: a.itemName, meta: `Assigned by ${a.assignedBy || 'your manager'}`,
      status: 'pending', statusLabel: 'Accept', sort: -1e6, nav: ['inventory', null] });
  }
  return rows.sort((a, b) => a.sort - b.sort);
}

export function DueBackWidget() {
  const { myEmail } = useRole();
  const [state, setState] = useState({ loading: true, error: false, rows: [] });
  const [attempt, setAttempt] = useState(0);
  const retry = () => { setState(s => ({ ...s, loading: true, error: false })); setAttempt(n => n + 1); };
  useEffect(() => {
    let alive = true;
    // Checkouts are the list; assignments waiting on an accept are extra.
    Promise.all([api.getItemCheckouts(), api.getAssignments().catch(() => [])])
      .then(([c, a]) => { if (alive) setState({ loading: false, error: false, rows: dueRows(c || [], a || [], myEmail) }); })
      .catch(() => { if (alive) setState({ loading: false, error: true, rows: [] }); });
    return () => { alive = false; };
  }, [myEmail, attempt]);
  const overdue = state.rows.filter(r => r.status === 'overdue').length;
  return (
    <DashCard title="Due Back Soon" sub={state.loading || state.error ? undefined : overdue ? `${overdue} overdue` : state.rows.length ? `${state.rows.length} with you` : undefined}>
      {state.loading ? (
        <WidgetSkeleton />
      ) : state.error ? (
        <WidgetError message="Couldn't load your checkouts." onRetry={retry} />
      ) : state.rows.length === 0 ? (
        <div style={noteStyle}>Nothing due back. Items you check out show up here as their return date nears.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {state.rows.slice(0, DUE_SHOWN).map(r => (
            <Row key={r.id} Icon={r.Icon} title={r.title} meta={r.meta} status={r.status === 'soon' ? 'pending' : r.status === 'ok' ? 'approved' : r.status}
              statusLabel={r.statusLabel} onClick={() => navigate(r.nav[0], r.nav[1])} />
          ))}
          <MoreRow count={state.rows.length - DUE_SHOWN} noun="more items" onClick={() => navigate('inventory', 'checkouts')} />
        </div>
      )}
    </DashCard>
  );
}

// ── Coming Up ────────────────────────────────────────────────────────────────
// The next birthdays (roster-wide, month/day only) and company holidays as a
// short list. The Calendar widget overlays the same data on its month grid;
// this is the cheap 3x3 version for boards without an 8x5 calendar.
const LOOKAHEAD_DAYS = 30;

export function comingUpRows(birthdays = [], holidays = [], now = new Date()) {
  const rows = [];
  for (const b of birthdays) {
    let d = new Date(now.getFullYear(), b.month - 1, b.day);
    let diff = daysUntil(d, now);
    if (diff < 0) { d = new Date(now.getFullYear() + 1, b.month - 1, b.day); diff = daysUntil(d, now); }
    if (diff <= LOOKAHEAD_DAYS) rows.push({ id: `b-${b.name}-${b.month}-${b.day}`, Icon: Cake, title: b.name, meta: 'Birthday', diff, date: d });
  }
  for (const h of holidays) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(h.date || '');
    if (!m) continue;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const diff = daysUntil(d, now);
    if (diff >= 0 && diff <= LOOKAHEAD_DAYS) rows.push({ id: `h-${h.date}-${h.name}`, Icon: CalendarDays, title: h.name, meta: h.type === 'optional' ? 'Optional holiday' : 'Company holiday', diff, date: d });
  }
  return rows.sort((a, b) => a.diff - b.diff || a.title.localeCompare(b.title));
}
// Short on purpose ("Oct 14", the year is implied inside a 30-day window) so
// the names keep the room at three columns.
const whenLabel = (r) => r.diff === 0 ? 'Today' : r.diff === 1 ? 'Tomorrow' : formatMonthDay(r.date);

export function ComingUpWidget() {
  const [state, setState] = useState({ loading: true, error: false, rows: [] });
  const [attempt, setAttempt] = useState(0);
  const [all, setAll] = useState(false);
  const retry = () => { setState(s => ({ ...s, loading: true, error: false })); setAttempt(n => n + 1); };
  useEffect(() => {
    let alive = true;
    // Either source alone is still a useful list; both failing is an error.
    let failed = 0;
    const soft = (p) => p.catch(() => { failed += 1; return {}; });
    Promise.all([soft(api.dashBirthdays()), soft(api.dashHolidays())])
      .then(([b, h]) => {
        if (!alive) return;
        if (failed === 2) { setState({ loading: false, error: true, rows: [] }); return; }
        setState({ loading: false, error: false, rows: comingUpRows(b?.birthdays || [], h?.holidays || []) });
      });
    return () => { alive = false; };
  }, [attempt]);
  // No screen holds birthdays for every employee (People is supervisor-only),
  // so "+N more" opens the rest in the tile itself.
  const shown = all ? state.rows : state.rows.slice(0, COMING_SHOWN);
  return (
    <DashCard title="Coming Up" sub="Next 30 days" action={<Cake size={15} style={{ color: 'var(--muted)' }} />}>
      {state.loading ? (
        <WidgetSkeleton />
      ) : state.error ? (
        <WidgetError message="Couldn't load birthdays and holidays." onRetry={retry} />
      ) : state.rows.length === 0 ? (
        <div style={noteStyle}>No birthdays or holidays in the next 30 days.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {shown.map(r => (
            <Row key={r.id} Icon={r.Icon} title={r.title} meta={r.meta} statusLabel={whenLabel(r)} status={r.diff === 0 ? 'approved' : 'info'} />
          ))}
          <MoreRow count={state.rows.length - shown.length} onClick={() => setAll(true)} />
        </div>
      )}
    </DashCard>
  );
}
