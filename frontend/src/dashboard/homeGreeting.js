// The Dashboard's headline: "Working late, Neil." (Neil, 12/28/2026: "more fun
// and witty without losing its professionalism" and "not always, but it should
// feel intelligently relevant and applicable").
//
// 1. A line is said only when it is TRUE of the person. "Late" is past THEIR
//    shift, never past a time of day - the India team is on the clock from
//    about 7 PM to 3 AM, and 9 PM is the start of their day. Only people who
//    keep no time clock are read by the hour, and someone off the clock is
//    never told they are working.
// 2. Wit needs a reason: a late night, the last hour of a shift, a Friday, a
//    clear desk. With no reason it is a plain "Good morning" - and most lists
//    below hold a plain line too, so the wit is not there every time.
// 3. Never a joke about pay, hours owed, a break or the person themselves:
//    a break is theirs, not a reward, and extra hours are never praised.
// 4. A birthday or a holiday comes before everything but a break, and ends in
//    an exclamation point: "Merry Christmas Eve, Neil!" The server says which
//    day it is to them (backend/occasions.py).
//
// Every line is short: on a 360px phone it shares its row with the clock.
import { pickShift, shiftsOf, shiftSpan } from '../lib/shiftTrack';
import { toDateInputValue } from '../lib/datetime';

const MIN = 60_000, HOUR = 60 * MIN;
const LATE_AFTER = 30 * MIN;         // past the shift's end
const LONG_DAY = 9.5 * HOUR;         // on the clock with no shift to measure by
const SOON = 4 * HOUR;               // a shift this close: their day has not started yet
const AWAY_DAYS = 5;                 // a long weekend is not an absence

const utc = (s) => new Date(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// What the time clock says: 'in' | 'break' | 'out', or 'none' - no answer
// yet, or someone who keeps no clock (`exempt`).
function clockOf(status) {
  if (!status) return { state: 'none', exempt: false };
  if (status.timeTrackingExempt) return { state: 'none', exempt: true };
  const last = status.lastPunch;
  if (!last || last.kind === 'out' || status.staleOpenShift) return { state: 'out', exempt: false };
  return { state: last.kind === 'break_start' ? 'break' : 'in', exempt: false };
}

function lastInAt(status) {
  let at = null;
  for (const d of Object.values(status?.days || {})) {
    for (const p of d?.punches || []) {
      if (p?.kind !== 'in' || !p.at || p.voided) continue;
      const t = utc(p.at).getTime();
      if (at == null || t > at) at = t;
    }
  }
  if (at == null && status?.lastPunch?.kind === 'in' && status.lastPunch.at) at = utc(status.lastPunch.at).getTime();
  return at;
}

const daytime = (h) => (h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening');

/**
 * What is worth saying right now: { why, lines }. `why` names the reason (the
 * line is kept while it holds), `lines` what may be said for it. `desk` is
 * { waiting, openTasks } once both are known, else null; `occasion` the
 * server's answer for today.
 */
export function homeMoment({ now = new Date(), status = null, daysAway = 0, desk = null, occasion = null } = {}) {
  const t = now.getTime(), h = now.getHours(), part = daytime(h), day = WEEKDAY[now.getDay()];
  const { state, exempt } = clockOf(status);
  const span = shiftSpan(pickShift(shiftsOf(status), now, { state, days: status?.days }));
  const plain = part === 'morning' ? 'Good morning' : part === 'afternoon' ? 'Good afternoon' : 'Good evening';

  if (state === 'break') return { why: 'break', lines: ['Enjoy your break'] };
  if (occasion?.words) return { why: occasion.kind, lines: [occasion.words], mark: occasion.mark, festive: true };

  const inAt = state === 'in' ? lastInAt(status) : null;
  const pastShift = span ? t >= span.end.getTime() + LATE_AFTER : inAt != null && t - inAt >= LONG_DAY;
  const ownHours = !!span && t >= span.start.getTime() - SOON && t < span.end.getTime() + LATE_AFTER;
  const late = state === 'in' ? pastShift : exempt && !ownHours && (h >= 20 || h < 4);
  if (late) {
    if (h >= 5 && h < 17) return { why: 'over', lines: ['Still going', 'Still at it'] };
    if (h >= 23 || h < 5) return { why: 'midnight', lines: ['Working late', 'Midnight oil', 'Still at it'] };
    return { why: 'late', lines: ['Working late', 'Lights still on', 'Still at it'] };
  }

  // Just clocked out for the day - not a lunch or the gap in a split shift.
  if (state === 'out' && status.lastPunch?.kind === 'out' && status.lastPunch.at) {
    const ago = t - utc(status.lastPunch.at).getTime();
    const dayDone = span ? t >= span.end.getTime() - LATE_AFTER : h >= 16;
    if (ago >= 0 && ago < 2 * HOUR && dayDone) return { why: 'done', lines: ["That's a wrap", 'Nice work today'] };
  }

  if (daysAway >= AWAY_DAYS) return { why: 'back', lines: ['Welcome back', "Look who's back"] };

  const justIn = inAt != null && t - inAt < 2 * HOUR;
  if (h >= 4 && h < 7 && (exempt || justIn)) return { why: 'early', lines: ['Early start', 'Beat the rush'] };

  // The last hour of the shift they are on.
  if (state === 'in' && span && t >= span.end.getTime() - HOUR && t < span.end.getTime()) return { why: 'last-hour', lines: ['Home stretch', plain] };

  const weekend = day === 'Saturday' || day === 'Sunday';
  if (part === 'morning' || part === 'afternoon') {
    if (weekend) return { why: `weekend-${part}`, lines: exempt ? [`Even on a ${day}`, `Happy ${day}`] : [`Happy ${day}`, plain] };
    if (day === 'Friday') return { why: `friday-${part}`, lines: part === 'morning' ? ['Happy Friday', plain] : ['Finally Friday', plain] };
    if (day === 'Monday' && part === 'morning') return { why: 'monday', lines: ['Fresh week', plain] };
  }
  if (desk && desk.waiting === 0 && desk.openTasks === 0) return { why: 'clear', lines: ['Clean slate', plain] };
  if (day === 'Wednesday' && part === 'afternoon') return { why: 'midweek', lines: ['Halfway there', plain, plain] };
  if (part === 'morning' && h < 9) return { why: 'coffee', lines: [plain, 'Coffee first', plain] };
  return { why: part, lines: [plain] };
}

/** The line for this opening of the Dashboard: the next one each time, so the
 *  same reason does not say the same words twice in a row. */
export const lineFor = (moment, turn = 0) => moment.lines[turn % moment.lines.length];

/** Which sky the mark beside it draws. */
export function skyFor(now = new Date()) {
  const h = now.getHours();
  return h >= 5 && h < 8 ? 'dawn' : h >= 8 && h < 17 ? 'day' : h >= 17 && h < 20 ? 'dusk' : 'night';
}

// What this browser remembers of the person's visits, for "Welcome back" and
// for a new line each time. A miss only means an ordinary greeting.
const SAME_VISIT = 10 * MIN;         // moving between tabs is one opening
const seenKey = (email) => `nexus.home.seen:${(email || '').toLowerCase()}`;

/** { turn, daysAway } for this opening, and remembers it. */
export function openVisit(email, now = new Date()) {
  if (!email) return { turn: 0, daysAway: 0 };
  let was = {};
  try { was = JSON.parse(localStorage.getItem(seenKey(email)) || 'null') || {}; } catch { /* unreadable: a first visit */ }
  const today = toDateInputValue(now);
  const prev = was.day === today ? was.before : was.day;   // the last day before today
  const days = prev ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${prev}T00:00:00Z`)) / (24 * HOUR)) : 0;
  const turn = (Number(was.turn) || 0) + (was.at && now.getTime() - was.at >= SAME_VISIT ? 1 : 0);
  try { localStorage.setItem(seenKey(email), JSON.stringify({ day: today, before: prev || '', at: now.getTime(), turn })); } catch { /* private window */ }
  return { turn, daysAway: days > 0 ? days : 0 };
}

/** True once a day on this browser: the confetti is for the first opening. */
export function firstToday(email, now = new Date()) {
  const key = `nexus.home.confetti:${(email || '').toLowerCase()}`, today = toDateInputValue(now);
  try {
    if (localStorage.getItem(key) === today) return false;
    localStorage.setItem(key, today);
    return true;
  } catch { return false; }
}
