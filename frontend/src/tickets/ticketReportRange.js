// Tickets > Reports helpers (TicketReports.jsx): the date presets, the
// duration wording and the Weekly Email hint. Kept apart from the component so it stays a
// components-only module (fast refresh) and the presets can be tested.
import { formatHoursWords } from '../lib/hoursText';

// Local YYYY-MM-DD (what the API takes) - never shown to anyone.
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const mondayOf = (d) => addDays(d, -((d.getDay() + 6) % 7));

export function presetRange(key, today = new Date()) {
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (key === 'this_week') return [iso(mondayOf(t)), iso(t)];
  if (key === 'last_week') { const m = addDays(mondayOf(t), -7); return [iso(m), iso(addDays(m, 6))]; }
  if (key === 'this_quarter') return [iso(new Date(t.getFullYear(), Math.floor(t.getMonth() / 3) * 3, 1)), iso(t)];
  return [iso(addDays(t, -29)), iso(t)];
}

// Under two days as hours and minutes ("2h 30m", never "2.5 hrs" - Neil,
// 11/04/2026), longer in days.
export function fmtHours(h) {
  if (h == null) return '-';
  return h < 48 ? formatHoursWords(h, { compact: true }) : `${(h / 24).toFixed(1)} days`;
}

// What the Weekly Email switch means for this person (the server decides
// who is mailed - backend/ticket_reports.py weekly_status).
export function weeklyHint(pref) {
  if (!pref) return '';
  if (!pref.deskEnabled) return 'The Monday email is turned off for the whole desk in the ticket notification settings.';
  if (pref.defaultOn) {
    return pref.on
      ? 'As a desk supervisor you get last week\'s report every Monday morning. You can turn it off.'
      : 'You turned off the Monday report. Desk supervisors get it unless they turn it off.';
  }
  return pref.on
    ? 'You turned on last week\'s report every Monday morning.'
    : 'Off unless you turn it on - each supervisor chooses for themselves.';
}

// The report's opening words (Neil, 11/17/2026: numbers as words in a
// sentence, never a grid of boxed figures). Nothing is worked out here: every
// figure is the server's (ticket_reports.build_report), only worded.
//   -> { lead, lines: [{ text, tone }] }   tone: '' | 'late' | 'good'
const many = (n, one, more) => `${n} ${n === 1 ? one : more}`;
export function reportWords(k) {
  if (!k) return { lead: '', lines: [] };
  const lead = `${many(k.created ?? 0, 'ticket came in', 'tickets came in')} and ${many(k.resolved ?? 0, 'was resolved', 'were resolved')}.`;
  const lines = [];
  const open = k.openNow ?? 0;
  lines.push({ text: `${many(open, 'is open now', 'are open now')}.`, tone: '' });
  const d = k.backlogChange ?? 0;
  lines.push({
    text: d > 0 ? `The backlog grew by ${d}.` : d < 0 ? `The backlog shrank by ${-d}.` : 'The backlog held level.',
    tone: d < 0 ? 'good' : '',
  });
  if (k.breachedNow) lines.push({ text: `${many(k.breachedNow, 'is past its SLA', 'are past their SLA')}.`, tone: 'late' });
  return { lead, lines };
}
