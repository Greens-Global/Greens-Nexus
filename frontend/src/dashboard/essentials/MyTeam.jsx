// My Team (Essentials, Oct 7) - "Who is in today, and who is stuck?" for
// supervisors and up. Registered as 'my-team' in widgets.jsx (minRole
// 'supervisor'), its own lazy chunk so it loads only when the tile is on the
// board. Two reads, both from routers/my_team.py:
//   api.getMyTeamToday()   -> In / Out / On Leave / Late buckets (one person in
//                             exactly one; Late only when the schedule module
//                             has shifts for anyone on the team)
//   api.getMyTeamOverdue() -> people with overdue tasks / SLA-breached tickets,
//                             worst first, with their single worst item
// A tile toggles the names beneath it; a name opens the person in People the
// way the directory does (lib/personNav). A Needs a Push row opens its worst
// item - a task through the Tasks module's nexus:open-task hand-off, a ticket
// through teamWidgets' openTicket - and carries a Message action (the Teams
// chat deep link PersonHoverCard uses; there is no shared helper for it).
// Refreshes on mount, when the tab becomes visible, and every 60s while it is.
// DashCard / navigate come from widgets.jsx, Row / noteStyle from
// workdayWidgets.jsx, so this tile reads like every other one.
import { useState, useEffect, useCallback, useRef } from 'react';
import { ListTodo, Ticket as TicketIcon, MessageSquare, ArrowRight } from 'lucide-react';

import { api } from '../../api';
import { useRole } from '../../contexts/RoleContext';
import { useIsMobile } from '../../lib/useIsMobile';
import { formatDate, formatTime } from '../../lib/datetime';
import { FS } from '../../lib/typeScale';
import { openPersonProfile } from '../../lib/personNav';
import { setPendingOpen } from '../../lib/pendingOpen';
import { DashCard, navigate } from '../widgets.jsx';
import { Row, noteStyle } from '../workdayWidgets.jsx';
import { WidgetError, WidgetSkeleton, MoreRow } from '../listParts.jsx';
import { openTicket, ticketViewFor } from '../teamWidgets.jsx';
import MarkOutSheet, { nextHalfHour } from '../../components/MarkOutSheet.jsx';

export const REFRESH_MS = 60_000;
export const PUSH_CAP = 7;
// An open In / Out / Late list shows this many people, then Show All.
export const BUCKET_CAP = 8;

export const TILES = [
  { key: 'in',      label: 'In' },
  { key: 'out',     label: 'Out' },
  { key: 'onLeave', label: 'On Leave' },
  { key: 'late',    label: 'Late' },
];

const EMPTY_TODAY = { in: [], out: [], onLeave: [], late: [], counts: { in: 0, out: 0, onLeave: 0, late: 0 }, scheduleAvailable: false };

// Teams 1:1 chat deep link - the one helper every person surface uses.
import { teamsChatUrl } from '../../lib/teamsLinks';
export { teamsChatUrl };

// One line under a name in a bucket list.
export function bucketMeta(kind, p) {
  const t = p.since ? formatTime(p.since) : '';
  if (kind === 'in') return `${t ? `Since ${t}` : 'Clocked in'}${p.onBreak ? ' - On Break' : ''}`;
  if (kind === 'late') return t ? `Shift started ${t}` : 'Shift started';
  if (kind === 'onLeave') {
    const until = p.until && p.until !== p.since ? ` through ${formatDate(p.until)}` : ' today';
    return `${p.detail || 'Time off'}${until}`;
  }
  if (p.detail === 'Clocked out') return t ? `Clocked out ${t}` : 'Clocked out';
  if (p.detail === 'Shift later today') return t ? `Shift at ${t}` : 'Shift later today';
  return p.detail || 'Not clocked in';
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// One line under a name in Needs a Push (12/15/2026): what slipped this week
// leads - that is who is falling behind NOW - then the backlog in plain
// counts. The item it names is the newest slip when there is one (the one
// still worth saving), else the oldest.
export function pushMeta(p) {
  const parts = [];
  if (p.slipped) parts.push(`${p.slipped} slipped this week`);
  const behind = [];
  if (p.overdueTasks) behind.push(plural(p.overdueTasks, 'overdue task'));
  if (p.breachedTickets) behind.push(plural(p.breachedTickets, 'breached ticket'));
  if (behind.length) parts.push(p.slipped ? `${behind.join(', ')} in all` : behind.join(', '));
  const w = p.latest || p.worst;
  if (w) parts.push(`${p.latest ? 'Latest' : 'Oldest'}: ${w.code ? `${w.code} ` : ''}${w.title || ''}${w.dueOn ? ` (due ${formatDate(w.dueOn)})` : ''}`.trim());
  return parts.join(' - ');
}

export function openTask(id) {
  if (!id) return;
  setPendingOpen('task', id);
  navigate('tasks', 'mine');
  setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-task', { detail: { taskId: id } })), 0);
}

const sectionHead = { fontSize: 12, fontWeight: 600, color: 'var(--muted)', letterSpacing: 0.2, padding: '10px 8px 4px' };
const linkBtn = { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-blue))', background: 'none', border: 'none', cursor: 'pointer', padding: '8px 8px', minHeight: 44, fontFamily: 'var(--wk-font)' };

/** Who is where today, as ONE line of words (12/15/2026, the 11/17 rule:
 *  never a grid of boxed numbers). Each part - "6 In" - is a button that
 *  opens its names under the line; the open one is underlined. Late is red
 *  only when someone is late. */
function TeamLine({ tiles, counts, openKey, onToggle, mobile }) {
  return (
    <div data-testid="team-tiles" role="group" aria-label="Today" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', padding: '2px 8px 4px' }}>
      {tiles.map((t, i) => {
        const n = counts?.[t.key] || 0;
        const on = openKey === t.key;
        const alert = t.key === 'late' && n > 0;
        return (
          <span key={t.key} style={{ display: 'inline-flex', alignItems: 'baseline' }}>
            {i > 0 && <span aria-hidden="true" style={{ color: 'var(--muted)', padding: '0 8px', fontSize: FS.read }}>·</span>}
            <button type="button" onClick={() => onToggle(t.key)} aria-pressed={on} aria-label={`${t.label}: ${n}`}
              style={{ display: 'inline-flex', alignItems: 'baseline', gap: 5, padding: mobile ? '10px 0' : '2px 0', minHeight: mobile ? 44 : 0, border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'var(--wk-font)',
                color: alert ? 'hsl(var(--color-red))' : 'var(--ink)', textDecoration: on ? 'underline' : 'none', textUnderlineOffset: 4, textDecorationThickness: 2 }}>
              <span style={{ fontSize: FS.section, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{n}</span>
              <span style={{ fontSize: FS.read, fontWeight: on ? 700 : 500, color: alert ? 'inherit' : on ? 'var(--ink)' : 'var(--muted)' }}>{t.label}</span>
            </button>
          </span>
        );
      })}
    </div>
  );
}

export default function MyTeam({ phone }) {
  const { can, myGrantedModules, canAccessModule } = useRole();
  // Mark Out (Neil, 12/13/2026): the time-off route takes a Manager and up
  // or an HR editor - the same people get the button.
  const mayMarkOut = can('manager') || canAccessModule('hr', 'manager', 'editor');
  const [markOut, setMarkOut] = useState(null);   // { person, initial } | null
  const isMobileViewport = useIsMobile();
  // The grid says when the board is a phone stack; outside it, the viewport.
  const isMobile = phone ?? isMobileViewport;
  const [today, setToday] = useState(null);
  const [overdue, setOverdue] = useState(null);
  const [error, setError] = useState('');
  // The today read failed with nothing on screen: its counts would read as
  // "In 0 / Out 0" and the empty line as "No one reports to you" - both false.
  const [todayFailed, setTodayFailed] = useState(false);
  const [openBucket, setOpenBucket] = useState(null);
  const [bucketAll, setBucketAll] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const [t, o] = await Promise.allSettled([api.getMyTeamToday(), api.getMyTeamOverdue()]);
    if (!alive.current) return;
    if (t.status === 'fulfilled' && t.value) setToday(t.value);
    setTodayFailed(t.status === 'rejected');
    if (o.status === 'fulfilled' && o.value) setOverdue(o.value);
    const failed = [t, o].filter(r => r.status === 'rejected');
    setError(failed.length ? (failed[0].reason?.message || 'Could not load your team') : '');
  }, []);

  // Mount, tab visible, and every minute while the tab is visible.
  useEffect(() => {
    alive.current = true;
    let timer = null;
    const start = () => { if (!timer) timer = setInterval(load, REFRESH_MS); };
    const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
    const onVis = () => { if (document.visibilityState === 'visible') { load(); start(); } else stop(); };
    load();
    if (document.visibilityState !== 'hidden') start();
    document.addEventListener('visibilitychange', onVis);
    return () => { alive.current = false; stop(); document.removeEventListener('visibilitychange', onVis); };
  }, [load]);

  // A today answer that failed is NOT an empty team: no stand-in counts then.
  const todayMissing = !today && todayFailed;
  const data = today || (overdue && !todayMissing ? EMPTY_TODAY : null);
  const people = overdue?.people || [];
  const loading = !data && !overdue && !error;
  const tiles = TILES.filter(t => t.key !== 'late' || data?.scheduleAvailable);
  const teamSize = data ? TILES.reduce((n, t) => n + (data.counts?.[t.key] || 0), 0) : 0;
  const anyTasks = people.some(p => p.overdueTasks > 0);

  function openWorst(p) {
    const w = p.latest || p.worst;
    if (!w) return openPersonProfile(p.email);
    if (w.kind === 'ticket') return openTicket(w.id, ticketViewFor(can, myGrantedModules));
    return openTask(w.id);
  }

  function viewAll() {
    if (anyTasks) navigate('tasks', 'teams');
    else navigate(ticketViewFor(can, myGrantedModules));
  }

  // Shared by the full card and the today-failed card.
  const pushSection = (
    <>
      {/* Every row here is behind - the heading says so once; a red
          "Overdue" on each row only took the line's room (12/15/2026). */}
      <div style={sectionHead}>Needs a Push</div>
      {error && !overdue && <div style={{ ...noteStyle, padding: '8px' }}>Could not load overdue work. <button type="button" style={{ ...linkBtn, minHeight: 0, padding: 0 }} onClick={load}>Retry</button></div>}
      {overdue && people.length === 0 && <div style={{ ...noteStyle, padding: '12px 8px' }}>Everyone is on track.</div>}
      {people.slice(0, PUSH_CAP).map(p => (
        <div key={p.email} style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <Row Icon={p.worst?.kind === 'ticket' ? TicketIcon : ListTodo} title={p.name || p.email} meta={pushMeta(p)}
              metaLines={2} onClick={() => openWorst(p)} />
          </div>
          <a href={teamsChatUrl(p.email)} target="_blank" rel="noreferrer" aria-label={`Message ${p.name || p.email} on Teams`} title="Message on Teams"
            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 44, height: 44, borderRadius: 8, color: 'var(--muted)', flexShrink: 0 }}>
            <MessageSquare size={16} />
          </a>
        </div>
      ))}
      {people.length > PUSH_CAP && (
        <button type="button" style={linkBtn} onClick={viewAll}>View All ({overdue?.total || people.length}) <ArrowRight size={13} /></button>
      )}
    </>
  );

  return (
    <DashCard title="My Team" sub={data?.date ? `Today, ${formatDate(data.date)}` : undefined}>
      {loading && <WidgetSkeleton />}
      {!loading && !data && (
        <WidgetError message={todayMissing ? "Couldn't load who is in today." : "Couldn't load your team."} onRetry={load} />
      )}
      {/* Today failed but the overdue read landed: still show who needs a push. */}
      {!data && people.length > 0 && pushSection}
      {data && (
        <>
          <TeamLine tiles={tiles} counts={data.counts} openKey={openBucket} mobile={isMobile}
            onToggle={(k) => { setOpenBucket(openBucket === k ? null : k); setBucketAll(false); }} />
          {openBucket && (
            <div data-testid={`bucket-${openBucket}`} style={{ marginTop: 6 }}>
              {(data[openBucket] || []).length === 0 && (
                <div style={{ ...noteStyle, padding: '12px 8px' }}>No one here right now.</div>
              )}
              {(bucketAll ? (data[openBucket] || []) : (data[openBucket] || []).slice(0, BUCKET_CAP)).map(p => (
                <div key={p.email} className="nx-markout-row" style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Row title={p.name || p.email} meta={bucketMeta(openBucket, p)} onClick={() => openPersonProfile(p.email)} />
                  </div>
                  {/* Someone already off needs no button; someone In who went
                      home is marked out for the rest of today. */}
                  {mayMarkOut && openBucket !== 'onLeave' && (
                    <button type="button" data-testid="mark-out-btn" style={{ ...linkBtn, color: 'var(--muted)', fontWeight: 500, flexShrink: 0 }}
                      aria-label={`Mark ${p.name || p.email} out`}
                      onClick={() => setMarkOut({ person: { email: p.email, name: p.name }, initial: openBucket === 'in' ? { partial: true, from: nextHalfHour() } : {} })}>
                      Mark Out
                    </button>
                  )}
                </div>
              ))}
              {!bucketAll && (
                <MoreRow count={(data[openBucket] || []).length - BUCKET_CAP} label={`Show All (${(data[openBucket] || []).length})`} onClick={() => setBucketAll(true)} />
              )}
            </div>
          )}
          {teamSize === 0 && people.length === 0 && (
            <div style={noteStyle}>No one reports to you in People yet.</div>
          )}
          {(teamSize > 0 || people.length > 0) && pushSection}
          {/* Their goals and our 1:1s (Performance, Oct 27 2026) - Workday > Performance > My Team. */}
          {(teamSize > 0 || people.length > 0) && (
            <button type="button" style={linkBtn} onClick={() => navigate('myhr', 'performance:team')}>Goals and 1:1s <ArrowRight size={13} /></button>
          )}
        </>
      )}
      {markOut && (
        <MarkOutSheet person={markOut.person} initial={markOut.initial} onClose={() => setMarkOut(null)}
          onDone={() => { setMarkOut(null); load(); }} />
      )}
    </DashCard>
  );
}
