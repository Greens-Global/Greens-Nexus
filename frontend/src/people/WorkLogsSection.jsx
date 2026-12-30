// People: a person's Work Logs tab.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useRef, useCallback } from 'react';
import { CheckCircle } from 'lucide-react';
import { api } from '../api';
import { formatDate, formatWeekday } from '../lib/datetime';
import { SkeletonBlocks, ErrorBanner } from '../components/AsyncState';
import { useRole } from '../contexts/RoleContext';
import { setPendingOpen } from '../lib/pendingOpen';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { TaskChecklist, punchTime } from '../components/WorkLogDrawer';
import { DateField } from '../tasks/components';
import { openTaskAnywhere } from '../tasks/openTask';

// day.toISOString().slice(0,10) but in local time, not UTC - a UTC-based cut
// would flip to the wrong calendar day for anyone west of Greenwich.
function localIsoDate(d) {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
function lastWeekRange() {
  const end = new Date();
  const start = new Date();
  start.setDate(end.getDate() - 6);
  return [localIsoDate(start), localIsoDate(end)];
}

// Read-only log of a person's Beginning/End-of-day posts (Section: Time Clock's
// BOD/EOD composer). Source of truth stays in timeclock.py's TimeBod table;
// this only reads, newest first, so a manager doesn't have to scroll Teams to
// see what someone said they'd do and what was left pending. Defaults to the
// trailing week; the date filter pages back through older history. BOD and
// EOD render together on the same card for each day.
export function WorkLogsSection({ employee }) {
  const { can, myGrantedModules } = useRole() || {};
  const onDesk = (typeof can === 'function' && can('administrator')) || !!myGrantedModules?.has?.('tickets');
  const [[start, end], setRange] = useState(lastWeekRange);
  const [logs, setLogs] = useState(null);
  const [closed, setClosed] = useState({});   // day -> what they closed that day (Neil, 12/27/2026)
  const [closedFailed, setClosedFailed] = useState(false);
  const [allOf, setAllOf] = useState({});     // day -> the whole list is open
  // A failed read says so with Retry - never "Nothing posted" (People review, 12/29/2026).
  const [loadError, setLoadError] = useState('');
  // Each read of a range has a number: an older range's answer that lands
  // late is dropped. The quiet poll rides the number of the range on screen.
  const reqN = useRef(0);
  const load = useCallback((quiet = false) => {
    const n = quiet ? reqN.current : ++reqN.current;
    if (!quiet) { setLogs(null); setLoadError(''); }
    api.getEmployeeBod(employee.id, start, end).then(r => {
      if (n !== reqN.current) return;
      setLogs(r.logs || []); setClosed(r.closed || {}); setClosedFailed(r.closed === null); setLoadError('');
    }).catch(err => {
      // A failed background poll keeps the last good data on screen.
      if (quiet || n !== reqN.current) return;
      setLoadError(err?.message || 'Could not load work logs.');
    });
  }, [employee.id, start, end]);
  useEffect(() => { load(); }, [load]);
  // Live while viewing this range: a manager watching a report shouldn't have
  // to reopen the tab to see a punch that just landed. Quiet refresh (keeps
  // the current cards on screen) only while the range covers today, and only
  // while the tab is actually visible - same pattern as TimeClock's own poll.
  useEffect(() => {
    const today = localIsoDate(new Date());
    if (today < start || today > end) return undefined;
    return pollWhileVisible(() => load(true), 15000);
  }, [load, start, end]);

  // Group the flat, newest-first list into one card per WORKDAY (BOD + EOD together) -
  // an overnight shift's EOD and clock-out sit on the day the shift began.
  // EVERY message is kept (Oct 3): a day can hold two EODs - a re-sent one,
  // or an old row filed before the shift-day fix next to the right one - and
  // keeping only one silently hid the other (whichever came first won).
  // Oldest first inside a day, each with its send time when there are several.
  const byDate = [];
  for (const l of logs || []) {
    let group = byDate.find(g => g.date === l.date);
    if (!group) { group = { date: l.date, bod: [], eod: [] }; byDate.push(group); }
    group[l.kind].unshift(l);
  }
  // A day with work closed and no post is still a day (Neil, 12/27/2026).
  for (const date of Object.keys(closed)) if (!byDate.some(g => g.date === date)) byDate.push({ date, bod: [], eod: [] });
  byDate.sort((a, b) => b.date.localeCompare(a.date));
  const many = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const closedWords = (c) => [c.taskCount && many(c.taskCount, 'task'), c.ticketCount && many(c.ticketCount, 'ticket')].filter(Boolean).join(' and ');
  // A ticket opens the way the bell and search open one: the note for a module
  // still loading, the desk for someone who has it (Support otherwise), then the event.
  const openTicket = (id) => {
    setPendingOpen('ticket', id);
    window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: onDesk ? 'tickets' : 'support' } }));
    setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } })), 0);
  };

  // Its own tab again (Neil, 12/16/2026): the first line says what this is
  // and for which days, the range ends it; each day is a title over a
  // hairline with its two posts side by side - no boxes (the 11/17 rule).
  const posted = byDate.filter(g => g.bod.length || g.eod.length).length;
  const sums = Object.values(closed).reduce((a, c) => ({ taskCount: a.taskCount + c.taskCount, ticketCount: a.ticketCount + c.ticketCount }), { taskCount: 0, ticketCount: 0 });
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, color: 'var(--muted)', flex: '1 1 260px', minWidth: 0 }}>
          {logs === null ? 'Work logs' : `${formatDate(`${start}T12:00:00`)} to ${formatDate(`${end}T12:00:00`)} - posted on ${many(posted, 'day')}${closedWords(sums) ? `, closed ${closedWords(sums)}` : ''}`}{closedFailed ? ' - couldn\u2019t load what they closed' : ''}
        </span>
        <button className="secondary-btn" onClick={() => setRange(lastWeekRange())} style={{ fontSize: 12, padding: '4px 10px' }}>This Week</button>
        <DateField value={start} onChange={v => v && setRange([v, end])} title="From" style={{ fontSize: 12, width: 140, height: 32, padding: '0 10px', border: '1px solid var(--line)', borderRadius: 8 }} />
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>to</span>
        <DateField value={end} onChange={v => v && setRange([start, v])} title="To" style={{ fontSize: 12, width: 140, height: 32, padding: '0 10px', border: '1px solid var(--line)', borderRadius: 8 }} />
      </div>
      {loadError ? (
        <ErrorBanner message={loadError} onRetry={() => load()} />
      ) : logs === null ? (
        <SkeletonBlocks count={3} height={54} />
      ) : byDate.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>
          {!employee.workEmail ? 'No work email yet - work logs key off it.' : 'Nothing posted and nothing closed in this date range.'}
        </div>
      ) : (
        <div>
          {byDate.map(g => (
            <div key={g.date} style={{ borderTop: '1px solid var(--line)', padding: '14px 0 16px' }}>
              {/* The WORKDAY - the day the shift began (shift_day.py, Oct 2). */}
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
                <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>{formatWeekday(`${g.date}T12:00:00`, 'short')}, {formatDate(`${g.date}T12:00:00`)}</span>
                {closed[g.date] && <span data-testid="day-closed" style={{ fontSize: 13, color: 'var(--muted)' }}>Closed {closedWords(closed[g.date])}</span>}
              </div>
              {!g.bod.length && !g.eod.length ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>No message posted that day.</div> : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px 40px' }}>
                {[['Beginning of Day', g.bod, 'bod', 'Punched in'], ['End of Day', g.eod, 'eod', 'Punched out']].map(([label, posts, kind, punchLabel]) => {
                  const slot = posts.find(x => x.punchAt) || posts[0];
                  return (
                  <div key={label}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
                      <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)', flex: 1 }}>{label}</span>
                      {slot?.punchAt && (
                        <span style={{ fontSize: 12, color: 'var(--muted)' }} title={`${punchLabel} at ${punchTime(slot.punchAt, slot.punchTz, g.date)}, on the employee's clock`}>
                          {punchLabel} {punchTime(slot.punchAt, slot.punchTz, g.date)}
                        </span>
                      )}
                    </div>
                    {posts.length ? posts.map((post, i) => (
                      <div key={post.id} style={i ? { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--line)' } : undefined}>
                        {posts.length > 1 && (
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)', marginBottom: 3 }}>
                            Sent {punchTime(post.at, slot?.punchTz, g.date)}
                          </div>
                        )}
                        <div style={{ fontSize: 13, color: 'var(--ink)', whiteSpace: 'pre-wrap' }}>{post.message || <span style={{ color: 'var(--muted)' }}>(no message)</span>}</div>
                        <TaskChecklist tasks={post.tasks} kind={kind} />
                      </div>
                    )) : (
                      <span style={{ fontSize: 12, color: 'var(--muted)' }}>-</span>
                    )}
                  </div>
                  );
                })}
              </div>
              )}
              {closed[g.date] && (() => {
                // What they closed that day: names where the reader may open them, the rest counted.
                const c = closed[g.date];
                const rows = [...c.tickets.map(t => ({ ...t, kind: 'Ticket', name: t.subject, open: () => openTicket(t.id) })),
                  ...c.tasks.map(t => ({ ...t, kind: 'Task', name: t.title, open: () => openTaskAnywhere(t.id) }))];
                const shown = allOf[g.date] ? rows : rows.slice(0, 5);
                const unnamed = c.taskCount + c.ticketCount - rows.length;
                return (
                  <div className="pr-closed" data-testid="closed-list">
                    <div className="pr-fact-label">Closed That Day</div>
                    {shown.map(r => (
                      <div key={`${r.kind}-${r.id}`} className="pr-closed-row">
                        <CheckCircle size={13} aria-hidden="true" />
                        <button type="button" className="pr-doc-name" style={{ fontWeight: 400 }} onClick={r.open}>{r.name}</button>
                        <span className="pr-closed-kind">{r.kind}{r.code ? ` ${r.code}` : ''}</span>
                      </div>
                    ))}
                    {rows.length > 5 && <button type="button" className="pr-quiet" style={{ marginTop: 4 }} onClick={() => setAllOf(o => ({ ...o, [g.date]: !o[g.date] }))}>{allOf[g.date] ? 'Show Fewer' : `Show All ${rows.length}`}</button>}
                    {unnamed > 0 && <div className="pr-line-sub" style={{ marginTop: 4 }}>{rows.length ? `And ${unnamed} more` : many(unnamed, 'item')} you cannot open from here.</div>}
                  </div>
                );
              })()}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
