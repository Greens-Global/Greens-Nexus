// Tasks > Recently Assigned (Neil, 12/11/2026): the tasks I handed to someone
// else in the last three working days, by day, and whether each has moved -
// Done, its status, "Updated by Ben" or "No word yet". The rule is the
// server's (routers/task_handoffs.py: my own activity); the words are
// recentlyAssigned.js. Nudge is Waiting On Others' Nudge - it opens the task
// with a comment waiting, it never sends. The 11/17 look: a sentence, day
// titles over hairlines, states as words.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BellRing } from 'lucide-react';
import { api } from '../api';
import { NX, FONT, btn } from './theme';
import { nudgeDraft } from './waitingWords';
import { handoffRows, handoffState, movedOn, recentSince, dayHeading } from './recentlyAssigned';
import { formatDayLong, formatTime, formatWeekday } from '../lib/datetime';
import { SkeletonBlocks } from '../components/AsyncState';

const TONE = { done: NX.green, moving: NX.ink, quiet: NX.dim };

export default function RecentlyAssignedView({ tasks, nameOf, statusMeta, onOpen, isMobile = false }) {
  const since = useMemo(() => recentSince(), []);
  const [items, setItems] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    api.getRecentHandoffs(since.toISOString())
      .then((r) => { if (live) setItems(r?.items || []); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [since, attempt]);
  const load = useCallback(() => { setFailed(false); setAttempt((n) => n + 1); }, []);

  const rows = useMemo(() => handoffRows(items, tasks), [items, tasks]);
  const pad = isMobile ? '12px 12px 0' : '8px 24px 0';
  const sinceWord = formatWeekday(since);

  if (failed) {
    return (
      <div style={{ padding: pad, fontFamily: FONT, fontSize: 14, color: NX.dim, display: 'flex', alignItems: 'center', gap: 12 }}>
        Couldn't load Recently Assigned.
        <button type="button" onClick={load} style={{ ...btn('outline'), padding: '5px 10px', fontSize: 12 }}>Try Again</button>
      </div>
    );
  }
  if (items === null) {
    return <div style={{ padding: pad }}><SkeletonBlocks count={4} height={44} /></div>;
  }
  if (!rows.length) {
    return (
      <div style={{ padding: '40px 24px', fontFamily: FONT, color: NX.dim, fontSize: 14 }}>
        You haven't handed a task to anyone since {sinceWord}. A task you make for someone else, or assign to someone, shows here for three working days.
      </div>
    );
  }

  const statusLabel = (s) => statusMeta?.[s]?.label || s;
  const quiet = rows.filter((r) => handoffState(r).tone === 'quiet').length;
  const days = [];
  for (const r of rows) {
    const last = days[days.length - 1];
    if (last && last.day === r.day) last.rows.push(r);
    else days.push({ day: r.day, rows: [r] });
  }
  const nudge = (t) => { nudgeDraft(t, nameOf); onOpen(t.id); };

  return (
    <div style={{ fontFamily: FONT, padding: pad, maxWidth: 1100 }}>
      <p style={{ margin: '0 0 8px', fontSize: 14, color: NX.dim }}>
        {rows.length} {rows.length === 1 ? 'task' : 'tasks'} you handed to someone since {sinceWord}
        {quiet ? <> - {quiet} with no word yet</> : null}.
      </p>
      {days.map((g) => {
        const title = dayHeading(g.day, new Date(), (d) => formatDayLong(d));
        return (
          <section key={g.day} aria-label={title} style={{ marginTop: 18 }}>
            <h3 style={{ margin: 0, padding: '0 0 6px', fontSize: 15, fontWeight: 700, color: NX.ink, borderBottom: `1px solid ${NX.border}` }}>
              {title} <span style={{ fontSize: 12, fontWeight: 500, color: NX.faint }}>{g.rows.length}</span>
            </h3>
            {g.rows.map((r) => {
              const t = r.task;
              const state = handoffState(r, { nameOf, statusLabel });
              const moved = movedOn(r, nameOf);
              return (
                <div key={t.id} data-handoff-row={t.id} className="nx-row-hover"
                  style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderBottom: `1px solid ${NX.border2}` }}>
                  <button type="button" onClick={() => onOpen(t.id)}
                    style={{ all: 'unset', cursor: 'pointer', flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: t.completed ? NX.dim : NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</div>
                    <div style={{ fontSize: 12, color: NX.dim, marginTop: 2 }}>
                      To {r.to.map((e) => nameOf(e)).join(', ')}
                      {' - '}{formatTime(r.when)}
                      {' - '}<span style={{ color: TONE[state.tone], fontWeight: state.tone === 'quiet' ? 400 : 600 }}>{state.text}</span>
                      {moved ? <> - {moved}</> : null}
                    </div>
                  </button>
                  {!t.completed && (
                    <button type="button" onClick={() => nudge(t)} title="Open the task with a comment ready to send"
                      style={{ ...btn('outline'), padding: '5px 10px', fontSize: 12, color: NX.dim, flexShrink: 0 }}>
                      <BellRing size={13} />Nudge
                    </button>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
