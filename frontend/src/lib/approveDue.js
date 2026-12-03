// When a Time Sheet must be approved by (Neil, 12/02/2026). The deadline is
// the server's (backend/timesheet_approve_due.py - the ONE rule: the
// period's last day + N days at a time of day, on the employee's company
// clock) and arrives as `approveDue` ({ dueAt, dueDay, dueWords }) on the
// approver's payloads only - the employee never gets it (Neil: "Managers
// only"). This file only words it, in the VIEWER's own time, for the review
// panel, its sticky approve bar and Timesheets to Review. It never blocks
// an approval.
import { formatDate, formatTime, formatWeekday } from './datetime';

const DAY_MS = 86400000;
const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** { tone: 'ahead' | 'today' | 'overdue', when, time, left } or null.
 *  `when` = "Monday, 11/30/2026 at 5:00 PM"; `left` = "3 days left" /
 *  "Due today" / "2 days overdue" (counted in calendar days, so a deadline
 *  missed this afternoon is "overdue" until midnight). */
export function approveDueState(due, now = new Date()) {
  const at = due?.dueAt ? new Date(due.dueAt) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  const days = Math.round((dayStart(at) - dayStart(now)) / DAY_MS);
  const time = formatTime(at);
  const when = `${formatWeekday(at)}, ${formatDate(at)} at ${time}`;
  if (now.getTime() >= at.getTime()) {
    const late = Math.max(0, -days);
    return { tone: 'overdue', when, time, left: late ? plural(late, 'day overdue', 'days overdue') : 'overdue' };
  }
  if (days <= 0) return { tone: 'today', when, time, left: 'Due today' };
  return { tone: 'ahead', when, time, left: plural(days, 'day left', 'days left') };
}

/** One short phrase for a list row or the approve bar:
 *  "Approve by 11/30/2026" / "Due today at 5:00 PM" / "2 days overdue". */
export function approveDueShort(due, now = new Date()) {
  const s = approveDueState(due, now);
  if (!s) return null;
  if (s.tone === 'overdue') return { tone: s.tone, text: s.left === 'overdue' ? 'Overdue for approval' : s.left };
  if (s.tone === 'today') return { tone: s.tone, text: `Due today at ${s.time}` };
  return { tone: s.tone, text: `Approve by ${formatDate(new Date(due.dueAt))}` };
}

// The state is words in its own color (the 11/17 design rule): muted while
// there is time, the warning amber on the day, red once it is overdue.
export const DUE_INK = { ahead: 'var(--muted)', today: '#b45309', overdue: 'hsl(var(--color-red))' };

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The weekday a period ending on a Saturday is due `days` later, by the
 *  server's rule (a Saturday or a Sunday moves to Monday) - the example
 *  line in Settings > Time & Pay > Time Sheet Approval Due. */
export function dueWeekdayAfterSaturday(days) {
  const d = (6 + (Number(days) || 0)) % 7;
  return WEEKDAYS[d === 6 || d === 0 ? 1 : d];
}
