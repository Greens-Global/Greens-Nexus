// Tasks > Recently Assigned (Neil, 12/11/2026): what I handed to someone else
// lately and whether they have moved on it. The server says WHAT I handed
// out (routers/task_handoffs.py - my own activity); this file joins that with
// the tasks the screen already holds and words each row. A task the person
// can no longer open is not in the store, so it is simply not shown.
import { taskAssignees } from './lib';

/** How far back the tab looks: today and the two working days before it
 *  (a Monday reaches back to Thursday). Local midnight, as an ISO string. */
export const WORKING_DAYS_BACK = 2;
export function recentSince(now = new Date(), back = WORKING_DAYS_BACK) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let n = 0;
  while (n < back) {
    d.setDate(d.getDate() - 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) n += 1;
  }
  return d;
}

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The rows, newest first, each with the task and its local day. */
export function handoffRows(items, tasks) {
  const byId = new Map((tasks || []).map((t) => [t.id, t]));
  const out = [];
  for (const it of items || []) {
    const task = byId.get(it.taskId);
    const at = new Date(it.at);
    if (!task || Number.isNaN(at.getTime())) continue;
    out.push({ ...it, task, when: at, day: dayKey(at) });
  }
  return out.sort((a, b) => b.when - a.when);
}

/** Today / Yesterday / the weekday, for a day's heading. */
export function dayHeading(day, now = new Date(), longDay = (d) => d) {
  const today = dayKey(now);
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (day === today) return 'Today';
  if (day === dayKey(y)) return 'Yesterday';
  return longDay(day);
}

const first = (name) => String(name || '').split(/\s+/)[0] || name;

/** Where the row stands, as words: { text, tone } with tone done | moving | quiet. */
export function handoffState(row, { nameOf = (e) => e, statusLabel = (s) => s } = {}) {
  const t = row.task;
  if (t.completed) return { text: 'Done', tone: 'done' };
  const status = t.status || 'not_started';
  if (status !== 'not_started') return { text: statusLabel(status), tone: 'moving' };
  if (row.heardAt) return { text: `Updated by ${first(nameOf(row.heardBy))}`, tone: 'moving' };
  return { text: 'No word yet', tone: 'quiet' };
}

/** "Now with Ana" when nobody I handed it to is on it any more. */
export function movedOn(row, nameOf = (e) => e) {
  const now = taskAssignees(row.task).map((e) => e.toLowerCase());
  if (!now.length || (row.to || []).some((e) => now.includes(e))) return '';
  return `Now with ${now.map(nameOf).join(', ')}`;
}
