// Task Module - My Tasks > Time (Oct 2026): the person's own time entries, a
// week at a time, grouped by day with totals. Effort against tasks, not Time
// Clock punches - nothing here touches a timesheet.
import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Clock, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useTasks } from './TasksContext';
import { NX, FONT, btn } from './theme';
import { EmptyState } from './components';
import { fmtDate, fmtMinutes, groupTimeByDay } from './lib';
import { LoadingState } from '../components/AsyncState';

const DAY = 86400000;
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Monday of the week containing `d`, local time. */
export function weekStart(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (x.getDay() + 6) % 7;   // Mon=0
  x.setDate(x.getDate() - dow);
  return x;
}

export default function TimeSheetView({ onOpen }) {
  const { applyServerTask, runningTimer } = useTasks();
  const [start, setStart] = useState(() => weekStart(new Date()));
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const end = useMemo(() => new Date(start.getTime() + 6 * DAY), [start]);
  const from = iso(start), to = iso(end);
  const thisWeek = iso(weekStart(new Date())) === from;

  useEffect(() => {
    let alive = true;
    setRows(null);
    // The server keeps UTC and this sheet is local days: ask a day wider on
    // each side and keep what falls in the week here, so an evening entry
    // does not land in next week's sheet.
    const wider = (d, n) => iso(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n));
    api.getMyTaskTime(wider(start, -1), wider(end, 1))
      .then((r) => { if (alive) setRows((r || []).filter((e) => { const k = iso(new Date(e.startedAt)); return k >= from && k <= to; })); })
      .catch(() => { if (alive) setRows([]); });
    return () => { alive = false; };
    // Refetch when a timer stops - the entry it closed belongs on this sheet.
  }, [start, end, from, to, runningTimer?.entry?.id]);

  const groups = useMemo(() => groupTimeByDay(rows || []), [rows]);
  const total = groups.reduce((n, g) => n + g.minutes, 0);
  const remove = async (e) => {
    setErr('');
    try {
      const res = await api.deleteTaskTime(e.id);
      if (res?.task) applyServerTask(res.task);
      setRows((prev) => prev.filter((x) => x.id !== e.id));
    } catch (ex) { setErr(ex?.message || 'That did not save.'); }
  };

  return (
    <div style={{ margin: 16, fontFamily: FONT }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        <button type="button" onClick={() => setStart(new Date(start.getTime() - 7 * DAY))} aria-label="Previous week" style={{ ...btn('ghost'), padding: 6 }}><ChevronLeft size={16} /></button>
        <div style={{ fontSize: 15, fontWeight: 700, color: NX.ink }}>{fmtDate(from)} - {fmtDate(to)}</div>
        <button type="button" onClick={() => setStart(new Date(start.getTime() + 7 * DAY))} disabled={thisWeek} aria-label="Next week" style={{ ...btn('ghost'), padding: 6, opacity: thisWeek ? 0.4 : 1 }}><ChevronRight size={16} /></button>
        {!thisWeek && <button type="button" onClick={() => setStart(weekStart(new Date()))} style={{ ...btn('outline'), padding: '4px 10px', fontSize: 12 }}>This Week</button>}
        <div style={{ marginLeft: 'auto', fontSize: 13, color: NX.dim }}>Week total <b style={{ color: NX.ink }}>{fmtMinutes(total)}</b></div>
      </div>
      {err && <div style={{ fontSize: 12, color: NX.redInk, marginBottom: 8 }}>{err}</div>}
      {rows === null ? <LoadingState />
        : groups.length === 0 ? <EmptyState icon={Clock} title="No Time This Week" hint="Start a timer or log time from any task's Time Tracking section." />
          : groups.map((g) => (
            <div key={g.day} style={{ border: `1px solid ${NX.border}`, borderRadius: 12, background: NX.surface, marginBottom: 10, overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 14px', background: NX.surface2, fontSize: 13 }}>
                <span style={{ fontWeight: 700, color: NX.ink }}>{fmtDate(g.day)}</span>
                <span style={{ color: NX.dim }}>{fmtMinutes(g.minutes)}</span>
              </div>
              {g.entries.map((e) => (
                <div key={e.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', borderTop: `1px solid ${NX.border2 || NX.border}`, fontSize: 13 }}>
                  <button type="button" onClick={() => onOpen?.(e.taskId)} style={{ ...btn('ghost'), padding: 0, fontWeight: 600, color: NX.ink, textAlign: 'left', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 320 }}>{e.taskTitle || 'Task'}</button>
                  <span style={{ flex: 1, minWidth: 0, color: NX.dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.note || (e.source === 'timer' ? 'Timer' : '')}</span>
                  {e.billable && <span style={{ fontSize: 11, fontWeight: 700, color: NX.green }}>Billable</span>}
                  <span style={{ fontWeight: 700, color: NX.ink, fontVariantNumeric: 'tabular-nums', width: 64, textAlign: 'right' }}>{fmtMinutes(e.minutes)}</span>
                  <button type="button" onClick={() => remove(e)} aria-label="Delete entry" style={{ ...btn('ghost'), padding: 4, color: NX.faint }}><Trash2 size={13} /></button>
                </div>
              ))}
            </div>
          ))}
      <TimeOnTasks from={from} to={to} refresh={runningTimer?.entry?.id} />
    </div>
  );
}

// Time on Tasks (Neil, 12/07/2026): the same week by who it is billed to, by
// project, and by person with their clocked hours beside it - "on the clock,
// on no task" is a figure. You see yourself; a manager sees the people their
// Time Sheets already show them (GET /tasks/time/report). Plain rows, no tiles.
export function TimeOnTasks({ from, to, refresh }) {
  const [rep, setRep] = useState(null);
  useEffect(() => {
    let alive = true;
    api.getTimeOnTasks(from, to).then((r) => { if (alive) setRep(r); }).catch(() => { if (alive) setRep(false); });
    return () => { alive = false; };
  }, [from, to, refresh]);
  if (!rep || !((rep.byProject || []).length || (rep.byPerson || []).length)) return null;
  const row = (key, left, right, sub) => (
    <div key={key} style={{ display: 'flex', alignItems: 'baseline', gap: 10, padding: '7px 0', borderTop: `1px solid ${NX.border}`, fontSize: 13 }}>
      <span style={{ flex: 1, minWidth: 0, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{left}</span>
      {sub && <span style={{ color: NX.dim, flexShrink: 0 }}>{sub}</span>}
      <span style={{ fontWeight: 700, color: NX.ink, fontVariantNumeric: 'tabular-nums', minWidth: 64, textAlign: 'right' }}>{right}</span>
    </div>
  );
  const head = (t) => <h3 style={{ margin: '18px 0 4px', fontSize: 15, fontWeight: 700, color: NX.ink }}>{t}</h3>;
  return (
    <section style={{ marginTop: 22 }} aria-label="Time on Tasks">
      <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: NX.ink }}>Time on Tasks</h2>
      <p style={{ margin: '4px 0 0', fontSize: 13, color: NX.dim }}>
        {fmtMinutes(rep.totalMinutes)} on tasks this week{(rep.byPerson || []).length > 1 ? ` across ${rep.byPerson.length} people` : ''}.
      </p>
      {(rep.byBilledTo || []).length > 0 && <>{head('By billed to')}{rep.byBilledTo.map((b) => row(b.billedTo, b.billedTo, fmtMinutes(b.minutes)))}</>}
      {(rep.byProject || []).length > 0 && <>{head('By project')}{rep.byProject.map((p) => row(p.projectId || p.name, p.name, fmtMinutes(p.minutes),
        p.billableMinutes ? `${fmtMinutes(p.billableMinutes)} billable` : ''))}</>}
      {(rep.byPerson || []).length > 0 && <>{head('By person')}{rep.byPerson.map((p) => row(p.email, p.name, fmtMinutes(p.taskMinutes),
        p.clockMinutes ? `${fmtMinutes(p.clockMinutes)} on the clock, ${fmtMinutes(p.noTaskMinutes)} on no task` : 'no clock time'))}</>}
    </section>
  );
}
