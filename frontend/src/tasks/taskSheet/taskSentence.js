// The one plain sentence under a task's title on a computer (Tasks Round 2,
// "a task is one conversation"): whose it is, when it is due, how urgent,
// where it lives - words, never pills (the 11/17 rule). The same idea as the
// ticket's header line (tickets/TicketDrawer.jsx).
//
//   "Yours, due today, Urgent, in Rocklin Expansion."
//   "Priya Shah's, 3 days late (due 12/07/2026), In Progress, only you can see it."
//
// Returns parts so the screen can color the late words red; `text` is the
// whole sentence for tests and screen readers.
import { addDays, todayISO, fmtDate, taskAssignees } from '../lib';

const lower = (s) => String(s || '').trim().toLowerCase();
const DAY = 86400000;

function daysBetween(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Number.isNaN(a) || Number.isNaN(b) ? 0 : Math.round((b - a) / DAY);
}

/** Possessive of a name: "Priya Shah's", "James'". */
const possessive = (name) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

export function taskSentence(task, { myEmail = '', nameOf = (e) => e, projectName = () => '', statusMeta = {}, shared = true, today = todayISO() } = {}) {
  if (!task) return { parts: [], text: '' };
  const parts = [];
  const push = (text, tone = '') => { if (text) parts.push({ text, tone }); };

  // Whose it is.
  const who = taskAssignees(task);
  const mine = who.some((e) => lower(e) === lower(myEmail));
  const others = who.filter((e) => lower(e) !== lower(myEmail));
  const first = (e) => (nameOf(e) || e || '').trim();
  if (mine && !others.length) push('Yours');
  else if (mine) push(others.length === 1 ? `Yours and ${possessive(first(others[0]))}` : `Yours and ${others.length} others'`);
  else if (others.length === 1) push(possessive(first(others[0])));
  else if (others.length > 1) push(`Shared by ${others.length} people`);
  else push('Unassigned');

  // When.
  if (task.status === 'missed') push('Missed', 'late');
  else if (task.completed) push('Completed', 'done');
  else if (task.dueOn) {
    const d = daysBetween(task.dueOn, today);
    if (d > 0) push(`${d === 1 ? '1 day' : `${d} days`} late (due ${fmtDate(task.dueOn)})`, 'late');
    else if (task.dueOn === today) push('due today', 'now');
    else if (task.dueOn === addDays(today, 1)) push('due tomorrow');
    else push(`due ${fmtDate(task.dueOn)}`);
  } else push('no due date');

  // How urgent - only when it is more than the usual.
  if (task.priority === 'urgent') push('Urgent', 'late');
  else if (task.priority === 'high') push('High Priority');

  // Where it stands, when that says something the date has not.
  const st = task.status;
  if (!task.completed && st && !['not_started', 'missed', 'completed', 'recurring'].includes(st)) {
    push(statusMeta[st]?.label || '');
  }

  // Where it lives, and who can see it.
  const home = task.projectId ? projectName(task.projectId) : '';
  if (home) push(`in ${home}`);
  if (!shared) push('only you can see it');

  const text = parts.map((p) => p.text).join(', ');
  return { parts, text: text ? `${text}.` : '' };
}
