// Team widgets (phase 3 of the dashboard widget plan, Neil, Sep 25) - the
// supervisor / manager gaps the Team category did not cover: My Ticket Queue,
// Time Exceptions, Out Today and Pending Purchases. Role gating is the
// registry's `minRole` (widgets.jsx), same as the other Team tiles; these
// only read endpoints that already existed.
//
// Loaded lazily from widgets.jsx like panels.jsx / workdayWidgets.jsx. Row and
// noteStyle come from workdayWidgets.jsx so every list tile reads the same.
import { useState, useEffect } from 'react';

import { Ticket as TicketIcon, Timer, UserMinus, ShoppingCart } from 'lucide-react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import { formatDate, formatHHMM, formatWeekday } from '../lib/datetime';
import { setPendingOpen } from '../lib/pendingOpen';
import { TICKET_STATUS_META, CLOSED_STATES, slaState, ticketNoShort } from '../tickets/ticketMeta';
import { DashCard, navigate } from './widgets.jsx';
import { Row, noteStyle } from './workdayWidgets.jsx';
import { MoreRow, WidgetError, WidgetSkeleton } from './listParts.jsx';

const DAY_MS = 86400000;
const localKey = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
// How many rows each list tile shows before a "+N more" footer takes over.
const QUEUE_SHOWN = 8;
const EXCEPTIONS_SHOWN = 10;
const OUT_SHOWN = 8;
const PURCHASES_SHOWN = 10;
const sectionStyle = { fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.05em', margin: '10px 8px 4px' };

// ── My Ticket Queue ──────────────────────────────────────────────────────────
// Open tickets assigned to me, SLA breaches first, then priority, then age.
// Desk members also get the unassigned queue (the my-access endpoint says who
// is on the desk - for everyone else the list endpoint already scopes to
// their own requests, so the unassigned section would be empty noise).
// A row opens the ticket in place, the same way the bell does.
const PRIORITY_RANK = { urgent: 0, high: 1, medium: 2, low: 3 };
const PRIORITY_LABEL = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };

export function ticketQueueRows(tickets = [], myEmail = '', onDesk = false) {
  const me = (myEmail || '').toLowerCase();
  const open = tickets.filter(t => !CLOSED_STATES.includes(t.status));
  const decorate = (t) => {
    const sla = slaState(t);
    return {
      id: t.id, title: `${ticketNoShort(t.code) ? `${ticketNoShort(t.code)} · ` : ''}${t.subject || 'Untitled ticket'}`,
      meta: `${PRIORITY_LABEL[t.priority] || t.priority || 'Medium'} · ${TICKET_STATUS_META[t.status]?.label || t.status || 'Open'}`,
      status: sla === 'breached' ? 'overdue' : sla === 'at_risk' ? 'pending' : 'info',
      statusLabel: sla === 'breached' ? 'SLA Breached' : sla === 'at_risk' ? 'At Risk' : sla === 'paused' ? 'Paused' : (PRIORITY_LABEL[t.priority] || ''),
      sort: [sla === 'breached' ? 0 : sla === 'at_risk' ? 1 : 2, PRIORITY_RANK[t.priority] ?? 2, t.createdAt || ''],
    };
  };
  const byUrgency = (a, b) => (a.sort[0] - b.sort[0]) || (a.sort[1] - b.sort[1]) || (a.sort[2] < b.sort[2] ? -1 : a.sort[2] > b.sort[2] ? 1 : 0);
  const mine = open.filter(t => (t.assigneeId || '').toLowerCase() === me && me).map(decorate).sort(byUrgency);
  const unassigned = onDesk ? open.filter(t => !t.assigneeId).map(decorate).sort(byUrgency) : [];
  return { mine, unassigned };
}

// Where a ticket opens for this person - the same rule as the notification
// bell's ticketAwareView (components/NotificationBell.jsx): the Tickets desk
// for administrators and anyone granted the tickets module, the Support
// screen (their own requests, same drawer) for everyone else, who would
// otherwise land on a module they cannot open.
export function ticketViewFor(can, grantedModules) {
  const admin = typeof can === 'function' && can('administrator');
  return admin || grantedModules?.has?.('tickets') ? 'tickets' : 'support';
}

export function openTicket(id, view = 'tickets') {
  setPendingOpen('ticket', id);
  navigate(view);
  setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } })), 0);
}

export function TicketQueueWidget() {
  const { myEmail, can, myGrantedModules } = useRole();
  const ticketView = ticketViewFor(can, myGrantedModules);
  const [state, setState] = useState({ loading: true, error: false, mine: [], unassigned: [], onDesk: false });
  const [attempt, setAttempt] = useState(0);
  const retry = () => { setState(s => ({ ...s, loading: true, error: false })); setAttempt(n => n + 1); };
  useEffect(() => {
    let alive = true;
    // The ticket list failing is an error, not an empty queue. The desk check
    // failing only means "not on the desk" (no unassigned section).
    Promise.all([api.getTaskTickets(), api.getMyTicketAccess().catch(() => ({}))])
      .then(([tickets, access]) => {
        if (!alive) return;
        const onDesk = !!access?.onDesk;
        setState({ loading: false, error: false, onDesk, ...ticketQueueRows(tickets || [], myEmail, onDesk) });
      })
      .catch(() => { if (alive) setState({ loading: false, error: true, mine: [], unassigned: [], onDesk: false }); });
    return () => { alive = false; };
  }, [myEmail, attempt]);
  const sub = state.loading || state.error ? undefined
    : `${state.mine.length} assigned to you${state.onDesk ? `, ${state.unassigned.length} unassigned` : ''}`;
  const list = (rows, noun) => (
    <>
      {rows.slice(0, QUEUE_SHOWN).map(r => (
        <Row key={r.id} Icon={TicketIcon} title={r.title} meta={r.meta} status={r.status} statusLabel={r.statusLabel} onClick={() => openTicket(r.id, ticketView)} />
      ))}
      <MoreRow count={rows.length - QUEUE_SHOWN} noun={noun} onClick={() => navigate(ticketView)} />
    </>
  );
  return (
    <DashCard title="My Ticket Queue" sub={sub} action={<TicketIcon size={15} style={{ color: 'var(--muted)' }} />}>
      {state.loading ? (
        <WidgetSkeleton />
      ) : state.error ? (
        <WidgetError message="Couldn't load your tickets." onRetry={retry} />
      ) : state.mine.length === 0 && state.unassigned.length === 0 ? (
        <div style={noteStyle}>{state.onDesk ? 'No open tickets assigned to you, and nothing unassigned.' : 'No open tickets assigned to you.'}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {state.onDesk && state.mine.length > 0 && <div style={sectionStyle}>Assigned to Me</div>}
          {list(state.mine, state.onDesk ? 'more assigned to you' : 'more')}
          {state.onDesk && state.unassigned.length > 0 && <div style={sectionStyle}>Unassigned</div>}
          {list(state.unassigned, 'more unassigned')}
        </div>
      )}
    </DashCard>
  );
}

// ── Time Exceptions ──────────────────────────────────────────────────────────
// Direct reports with unresolved punch problems (missing / unmatched punches)
// in the last 14 days - the current bi-weekly pay period (Neil, Sep 25).
// Blocking exceptions (the ones that stop timesheet sign-off) first. The
// endpoint is keyed by email; names come from the Nexus People directory.
const EXCEPTION_WINDOW_DAYS = 14;

export function exceptionRows(perEmployee = [], people = []) {
  const name = new Map(people.map(p => [(p.email || '').toLowerCase(), p.name]));
  return perEmployee
    .filter(e => (e.exceptions || []).length > 0)
    .map(e => {
      const exc = e.exceptions || [];
      const blocking = exc.filter(x => x.blocking).length;
      const latest = exc.map(x => x.date).sort().pop();
      const kinds = [...new Set(exc.map(x => x.label).filter(Boolean))].slice(0, 2).join(', ');
      return {
        id: e.email, title: name.get((e.email || '').toLowerCase()) || e.email,
        meta: `${kinds || 'Punch exception'} · latest ${formatDate(latest)}`,
        status: blocking ? 'overdue' : 'pending',
        statusLabel: blocking ? `${blocking} blocking` : `${exc.length} to review`,
        sort: [-blocking, -exc.length],
      };
    })
    .sort((a, b) => (a.sort[0] - b.sort[0]) || (a.sort[1] - b.sort[1]) || a.title.localeCompare(b.title));
}

export function TimeExceptionsWidget() {
  const [state, setState] = useState({ loading: true, rows: [], denied: false, error: false });
  const [attempt, setAttempt] = useState(0);
  const retry = () => { setState(s => ({ ...s, loading: true, error: false })); setAttempt(n => n + 1); };
  useEffect(() => {
    let alive = true;
    const now = new Date();
    const start = localKey(new Date(now.getTime() - EXCEPTION_WINDOW_DAYS * DAY_MS));
    const end = localKey(now);
    // 403 is a real answer (no Time editor access); anything else failed.
    Promise.all([
      api.timeExceptions(start, end).then(r => ({ rows: r || [] })).catch(e => (e?.status === 403 ? { denied: true, rows: [] } : { error: true, rows: [] })),
      api.getPeopleDirectory().catch(() => []),
    ]).then(([res, people]) => { if (alive) setState({ loading: false, denied: !!res.denied, error: !!res.error, rows: exceptionRows(res.rows, people || []) }); });
    return () => { alive = false; };
  }, [attempt]);
  const blocking = state.rows.filter(r => r.status === 'overdue').length;
  return (
    <DashCard title="Time Exceptions" sub={state.loading || state.denied || state.error ? undefined : blocking ? `${blocking} blocking sign-off` : `Last ${EXCEPTION_WINDOW_DAYS} days`}
      action={<Timer size={15} style={{ color: 'var(--muted)' }} />}>
      {state.loading ? (
        <WidgetSkeleton />
      ) : state.denied ? (
        <div style={noteStyle}>This tile needs Time editor access in People.</div>
      ) : state.error ? (
        <WidgetError message="Couldn't load time exceptions." onRetry={retry} />
      ) : state.rows.length === 0 ? (
        <div style={noteStyle}>No punch exceptions on your team in the last {EXCEPTION_WINDOW_DAYS} days.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {state.rows.slice(0, EXCEPTIONS_SHOWN).map(r => (
            <Row key={r.id} Icon={Timer} title={r.title} meta={r.meta} status={r.status} statusLabel={r.statusLabel} onClick={() => navigate('hr', 'hr-time')} />
          ))}
          <MoreRow count={state.rows.length - EXCEPTIONS_SHOWN} noun={state.rows.length - EXCEPTIONS_SHOWN === 1 ? 'more person' : 'more people'} onClick={() => navigate('hr', 'hr-time')} />
        </div>
      )}
    </DashCard>
  );
}

// ── Out Today ────────────────────────────────────────────────────────────────
// Who on the team is on approved time off today, plus one compact line per
// upcoming day in the next 7 (Neil, Sep 25 - staffing at a glance). Uses the
// team time-off list (direct reports for a plain manager, wider for admins).
const TIMEOFF_TYPES = { vacation: 'Vacation', sick: 'Sick', personal: 'Personal', unpaid: 'Unpaid', other: 'Other' };
const UPCOMING_DAYS = 7;

// The first weekday (Mon-Fri) after a time-off request's last day - time off
// ending Friday is back Monday, not Saturday.
export function nextWorkday(endYmd) {
  let d = new Date(new Date(`${endYmd}T12:00:00`).getTime() + DAY_MS);
  while (d.getDay() === 0 || d.getDay() === 6) d = new Date(d.getTime() + DAY_MS);
  return d;
}

export function outRows(approved = [], now = new Date()) {
  const today = localKey(now);
  const horizon = localKey(new Date(now.getTime() + UPCOMING_DAYS * DAY_MS));
  const todayRows = [];
  const upcoming = new Map(); // date -> names
  for (const r of approved) {
    if (r.status && r.status !== 'approved') continue;
    const s = (r.startDate || '').slice(0, 10), e = (r.endDate || s).slice(0, 10);
    if (!s) continue;
    const who = r.name || r.email || 'Someone';
    if (s <= today && today <= e) {
      const back = nextWorkday(e);
      const partial = r.startTime && r.endTime ? `${formatHHMM(r.startTime, r.startTime)} - ${formatHHMM(r.endTime, r.endTime)}` : '';
      todayRows.push({ id: `to-${r.id}`, title: who, meta: `${TIMEOFF_TYPES[r.type] || r.type || 'Time off'}${partial ? ` · ${partial}` : ''} · back ${formatDate(back)}`, statusLabel: partial ? 'Partial' : 'Out', status: partial ? 'pending' : 'overdue', end: e });
    }
    // Every remaining day of the request inside the window counts - including
    // the rest of a range that already started, so someone out through Monday
    // shows on tomorrow's line too, not just today's.
    for (let d = new Date(`${s}T12:00:00`); localKey(d) <= e && localKey(d) <= horizon; d = new Date(d.getTime() + DAY_MS)) {
      const k = localKey(d);
      if (k <= today) continue;
      if (!upcoming.has(k)) upcoming.set(k, new Set());
      upcoming.get(k).add(who);
    }
  }
  todayRows.sort((a, b) => a.title.localeCompare(b.title));
  const upcomingRows = [...upcoming.entries()].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([k, names]) => ({ date: k, names: [...names].sort() }));
  return { today: todayRows, upcoming: upcomingRows };
}
const dayLabel = (k, now = new Date()) => {
  const d = new Date(`${k}T12:00:00`);
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / DAY_MS);
  return diff === 1 ? 'Tomorrow' : `${formatWeekday(d, 'short')} ${formatDate(d).slice(0, 5)}`;
};

export function OutTodayWidget() {
  const [state, setState] = useState({ loading: true, error: false, today: [], upcoming: [] });
  const [attempt, setAttempt] = useState(0);
  const retry = () => { setState(s => ({ ...s, loading: true, error: false })); setAttempt(n => n + 1); };
  useEffect(() => {
    let alive = true;
    api.timeOffList('approved').then(rows => { if (alive) setState({ loading: false, error: false, ...outRows(rows || []) }); })
      .catch(() => { if (alive) setState({ loading: false, error: true, today: [], upcoming: [] }); });
    return () => { alive = false; };
  }, [attempt]);
  // 'hr-time-off' opens People > Time on the time-off list for every manager
  // tier ('hr-leave' is not a tab the team-scoped manager tier has).
  const open = () => navigate('hr', 'hr-time-off');
  return (
    <DashCard title="Out Today" sub={state.loading || state.error ? undefined : state.today.length ? `${state.today.length} out` : 'Everyone is in'}
      action={<UserMinus size={15} style={{ color: 'var(--muted)' }} />}>
      {state.loading ? (
        <WidgetSkeleton />
      ) : state.error ? (
        <WidgetError message="Couldn't load time off." onRetry={retry} />
      ) : (
        <>
          {state.today.length === 0 ? (
            <div style={{ ...noteStyle, padding: '14px 8px' }}>Nobody on your team is out today.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {state.today.slice(0, OUT_SHOWN).map(r => (
                <Row key={r.id} Icon={UserMinus} title={r.title} meta={r.meta} status={r.status} statusLabel={r.statusLabel} onClick={open} />
              ))}
              <MoreRow count={state.today.length - OUT_SHOWN} noun="more out today" onClick={open} />
            </div>
          )}
          {state.upcoming.length > 0 && (
            <>
              <div style={sectionStyle}>Next {UPCOMING_DAYS} Days</div>
              {/* Names wrap rather than ellipsize: a busy day used to hide
                  everyone past the tile's width with no way to see them. */}
              {state.upcoming.map(u => (
                <div key={u.date} title={`${dayLabel(u.date)}: ${u.names.join(', ')}`} style={{ display: 'flex', gap: 10, padding: '4px 8px', fontSize: 13, lineHeight: 1.4 }}>
                  <span style={{ color: 'var(--muted)', flexShrink: 0, width: 92 }}>{dayLabel(u.date)}</span>
                  <span style={{ color: 'var(--ink)', minWidth: 0, overflowWrap: 'anywhere' }}>{u.names.join(', ')}</span>
                </div>
              ))}
            </>
          )}
        </>
      )}
    </DashCard>
  );
}

// ── Pending Purchases ────────────────────────────────────────────────────────
// The purchase requests still waiting on a manager's decision - the REAL ones
// (Workday > Purchase Requests, GET /requisitions), which the server already
// cuts to what this manager may see. Until 12/05/2026 this read the old
// purchase_requests table nobody files into any more, so it always read
// empty. A request's expected cost is optional: the amount shows where one
// was given, and the header adds up only those. Manager-only, like the list.
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

export function purchaseRows(requests = []) {
  return requests
    .filter(r => r.status === 'pending_manager')
    .map(r => {
      const total = Number(r.est_amount) || 0;
      const qty = Number(r.quantity) || 1;
      return {
        id: r.id, title: r.item || 'Purchase request',
        meta: [r.employee_name, r.employee_dept, r.vendor_name, qty > 1 ? `qty ${qty}` : ''].filter(Boolean).join(' · '),
        statusLabel: total ? usd.format(total) : '', status: 'pending', total, at: r.created_at || '',
      };
    })
    .sort((a, b) => (b.total - a.total) || String(b.at).localeCompare(String(a.at)));
}

export function PendingPurchasesWidget() {
  const [state, setState] = useState({ loading: true, error: false, rows: [] });
  const [attempt, setAttempt] = useState(0);
  const retry = () => { setState(s => ({ ...s, loading: true, error: false })); setAttempt(n => n + 1); };
  useEffect(() => {
    let alive = true;
    api.getRequisitions().then(r => { if (alive) setState({ loading: false, error: false, rows: purchaseRows(r || []) }); })
      .catch(() => { if (alive) setState({ loading: false, error: true, rows: [] }); });
    return () => { alive = false; };
  }, [attempt]);
  const total = state.rows.reduce((a, r) => a + r.total, 0);
  return (
    <DashCard title="Pending Purchases" sub={state.loading || state.error ? undefined : state.rows.length ? `${state.rows.length} pending${total ? ` · ${usd.format(total)} expected` : ''}` : undefined}
      action={<ShoppingCart size={15} style={{ color: 'var(--muted)' }} />}>
      {state.loading ? (
        <WidgetSkeleton />
      ) : state.error ? (
        <WidgetError message="Couldn't load purchase requests." onRetry={retry} />
      ) : state.rows.length === 0 ? (
        <div style={noteStyle}>No pending purchase requests.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {state.rows.slice(0, PURCHASES_SHOWN).map(r => (
            <Row key={r.id} Icon={ShoppingCart} title={r.title} meta={r.meta} status={r.status} statusLabel={r.statusLabel} onClick={() => navigate('myhr', 'purchase')} />
          ))}
          <MoreRow count={state.rows.length - PURCHASES_SHOWN} noun="more pending" onClick={() => navigate('myhr', 'purchase')} />
        </div>
      )}
    </DashCard>
  );
}
