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
//    clear desk, a trip starting tomorrow. With no reason it is a plain "Good
//    morning" - and most lists below hold a plain line too, so the wit is not
//    there every time.
// 3. The reason is said: a line that could puzzle someone carries a `note`,
//    one short true sentence ("Your time off starts tomorrow.").
// 4. Never a joke about pay, a break or the person themselves: a break is
//    theirs, not a reward, and extra hours are never praised. And never a joke
//    at all while `quiet` - they are just back from sick, bereavement or
//    another leave (backend/occasions.py).
// 5. A birthday, an anniversary or a holiday comes before everything but a
//    break, and ends in an exclamation point: "Merry Christmas Eve, Neil!"
//
// Every line is short: on a phone it shares its row with the name and the clock.
import { pickShift, shiftsOf, shiftSpan } from '../lib/shiftTrack';
import { toDateInputValue } from '../lib/datetime';
import { isFullMoon } from '../lib/realSky';

const MIN = 60_000, HOUR = 60 * MIN;
const LATE_AFTER = 30 * MIN;         // past the shift's end
const LONG_DAY = 9.5 * HOUR;         // on the clock with no shift to measure by
const SOON = 4 * HOUR;               // a shift this close: their day has not started yet
const GOOD_DAY = 5;                  // tasks finished: about one day in five (12/2026)
const TOLD_DONE = 3;                 // from here the day's count is worth saying at its end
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

// The clocks changed in the last day or so (Sunday, and Monday morning when
// people feel it): -1 an hour lost, 1 an hour gained, 0 neither.
function clockChange(now) {
  const back = now.getDay() === 0 ? 1 : now.getDay() === 1 ? 2 : 0;
  if (!back) return 0;
  const then = new Date(now); then.setDate(then.getDate() - back); then.setHours(12);
  const noon = new Date(now); noon.setHours(12);
  return Math.sign(noon.getTimezoneOffset() - then.getTimezoneOffset());
}

/**
 * What is worth saying right now: { why, lines, note?, mark?, festive?, hush? }.
 * `why` names the reason, `lines` what may be said for it.
 * `hush`: on a day off the count of what is waiting is left to the list below.
 *   desk      { waiting, openTasks, cleared } once known, else null
 *   occasion  the server's answer for today (GET /me/occasion)
 *   visit     { daysAway, trip } from openVisit
 */
export function homeMoment({ now = new Date(), status = null, visit = {}, desk = null, occasion = null } = {}) {
  const t = now.getTime(), h = now.getHours(), part = daytime(h), day = WEEKDAY[now.getDay()];
  const { state, exempt } = clockOf(status);
  const span = shiftSpan(pickShift(shiftsOf(status), now, { state, days: status?.days }));
  const plain = part === 'morning' ? 'Good morning' : part === 'afternoon' ? 'Good afternoon' : 'Good evening';
  const { daysAway = 0, trip = '' } = visit;
  const { done = 0, quiet = false, off = null } = occasion || {};
  const doneNote = done >= TOLD_DONE ? `${done} of your tasks done today.` : '';

  if (state === 'break') return { why: 'break', lines: ['Enjoy your break'], mark: 'mug' };

  // A weekend birthday told again on Monday is only for someone who was not here for it.
  const missedIt = !occasion?.since || (daysAway > occasion.since);
  if (occasion?.words && occasion.kind !== 'wink' && missedIt) {
    return { why: occasion.kind, lines: [occasion.words], note: occasion.note || '', mark: occasion.mark, years: occasion.years, festive: true };
  }
  if (quiet) return { why: 'quiet', lines: [plain] };

  if (off?.state === 'now') return { why: 'off', lines: ["It's your day off"], note: "This will all be here when you're back.", mark: 'palm', hush: true };

  const inAt = state === 'in' ? lastInAt(status) : null;
  const pastShift = span ? t >= span.end.getTime() + LATE_AFTER : inAt != null && t - inAt >= LONG_DAY;
  const ownHours = !!span && t >= span.start.getTime() - SOON && t < span.end.getTime() + LATE_AFTER;
  const late = state === 'in' ? pastShift : exempt && !ownHours && (h >= 20 || h < 4);
  if (late) {
    if (h >= 5 && h < 17) return { why: 'over', lines: ['Still going', 'Still at it'], note: doneNote };
    const moon = isFullMoon(now) ? ['Full moon tonight'] : [];
    if (h >= 23 || h < 5) return { why: 'midnight', lines: ['Working late', 'Midnight oil', ...moon, 'Still at it'], note: doneNote };
    return { why: 'late', lines: ['Working late', 'Lights still on', ...moon, 'Still at it'], note: doneNote };
  }

  // Just clocked out for the day - not a lunch or the gap in a split shift.
  if (state === 'out' && status.lastPunch?.kind === 'out' && status.lastPunch.at) {
    const ago = t - utc(status.lastPunch.at).getTime();
    const dayDone = span ? t >= span.end.getTime() - LATE_AFTER : h >= 16;
    if (ago >= 0 && ago < 2 * HOUR && dayDone) return { why: 'done', lines: ["That's a wrap", 'Nice work today'], note: doneNote };
  }

  // The last thing waiting on them just went, while Nexus was open.
  if (desk?.cleared && desk.waiting === 0) return { why: 'cleared', lines: ['Nothing waiting'], note: 'That was the last one.', mark: 'check' };

  if (off?.state === 'soon') return { why: 'off-soon', lines: ['Almost there', 'Nearly away'], note: `Your time off starts ${off.day}.`, mark: 'palm' };
  if (off?.state === 'back') return { why: 'off-back', lines: ['Welcome back', "Look who's back"], note: 'Hope it was a good one.' };
  // Away for a reason nobody told us: warm, never playful.
  if (daysAway >= AWAY_DAYS) return { why: 'back', lines: ['Welcome back'] };

  if (trip === 'away') return { why: 'trip', lines: ['On the road', plain], mark: 'plane' };
  if (trip === 'home') return { why: 'trip-home', lines: ['Home again', plain] };

  const lost = clockChange(now);
  if (lost && (part === 'morning' || part === 'afternoon')) {
    return lost < 0
      ? { why: 'clocks', lines: ['An hour short'], note: 'The clocks went forward on Sunday.', mark: 'clock' }
      : { why: 'clocks', lines: ['An hour richer'], note: 'The clocks went back on Sunday.', mark: 'clock' };
  }
  if (occasion?.kind === 'wink') return { why: 'wink', lines: [occasion.words, plain], mark: occasion.mark, festive: true };

  const justIn = inAt != null && t - inAt < 2 * HOUR;
  if (h >= 4 && h < 7 && (exempt || justIn)) return { why: 'early', lines: ['Early start', 'Beat the rush'] };

  // The last hour of the shift they are on.
  if (state === 'in' && span && t >= span.end.getTime() - HOUR && t < span.end.getTime()) return { why: 'last-hour', lines: ['Home stretch', plain], note: doneNote };
  if (done >= GOOD_DAY) return { why: 'good-day', lines: ['On a roll', 'Good day so far'], note: doneNote };

  if (part === 'morning' || part === 'afternoon') {
    if (day === 'Saturday' || day === 'Sunday') return { why: `weekend-${part}`, lines: exempt ? [`Even on a ${day}`, `Happy ${day}`] : [`Happy ${day}`, plain] };
    if (now.getDate() === 13 && day === 'Friday') return { why: 'friday-13', lines: ['Friday the 13th', 'Happy Friday'], note: 'So far, so good.' };
    if (day === 'Friday') return { why: `friday-${part}`, lines: part === 'morning' ? ['Happy Friday', plain] : ['Finally Friday', plain] };
    if (day === 'Monday' && part === 'morning') return { why: 'monday', lines: ['Fresh week', plain] };
  }
  if (desk && desk.waiting === 0 && desk.openTasks === 0) return { why: 'clear', lines: ['Clean slate', plain] };
  if (day === 'Wednesday' && part === 'afternoon') return { why: 'midweek', lines: ['Halfway there', plain, plain] };
  if (part === 'morning' && h < 9) return { why: 'coffee', lines: [plain, 'Coffee first', plain], marks: { 'Coffee first': 'mug' } };
  return { why: part, lines: [plain] };
}

const PLAIN = /^Good (morning|afternoon|evening)$/;

/** What the page draws for this opening: { phrase, note, mark, years, festive }.
 *  The next line each time, so the same reason does not say the same words
 *  twice in a row; a plain line keeps the sky and its period. */
export function headline(moment, turn = 0) {
  const phrase = moment.lines[turn % moment.lines.length];
  const plain = PLAIN.test(phrase);
  return {
    phrase, note: moment.note || '', years: moment.years || 0,
    mark: plain ? '' : moment.marks?.[phrase] || moment.mark || '',
    festive: !plain && !!moment.festive, hush: !!moment.hush,
  };
}

/** How the whole headline sits on a phone's one row, beside the clock (Neil,
 *  12/31/2026: "make the greeting fit on that line correctly always"): its
 *  natural size when there is room, else just small enough. Under 16px it would
 *  stop reading as a headline, so the name takes a line of its own instead.
 *  Never cut with "...". `needs` is its width at `px`. */
export const SMALLEST_HEADLINE = 16;
export function headlineFit({ room, needs, px }) {
  if (!room || !needs || needs <= room) return { scale: 1, lines: 1 };
  const scale = Math.floor(((room - 1) / needs) * 100) / 100;
  return px * scale >= SMALLEST_HEADLINE ? { scale, lines: 1 } : { scale: 1, lines: 2 };
}

// What this browser remembers of the person's visits, for "Welcome back",
// "On the road", and for a new line each time. A miss only means an ordinary greeting.
const SAME_VISIT = 10 * MIN;         // moving between tabs is one opening
const seenKey = (email) => `nexus.home.seen:${(email || '').toLowerCase()}`;

const TRIP_NEWS = 3;                 // days a change of time zone is still news

/** { turn, daysAway, trip } for this opening, and remembers it. `trip` is
 *  'away' for a few days after this device leaves the time zone the person
 *  works in, 'home' the day it is back - never for someone who simply lives in
 *  another zone than the company's (the zone has to CHANGE). */
export function openVisit(email, now = new Date(), { zone = '', home = '' } = {}) {
  if (!email) return { turn: 0, daysAway: 0, trip: '' };
  let was = {};
  try { was = JSON.parse(localStorage.getItem(seenKey(email)) || 'null') || {}; } catch { /* unreadable: a first visit */ }
  const today = toDateInputValue(now);
  const prev = was.day === today ? was.before : was.day;   // the last day before today
  const days = prev ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${prev}T00:00:00Z`)) / (24 * HOUR)) : 0;
  const turn = (Number(was.turn) || 0) + (was.at && now.getTime() - was.at >= SAME_VISIT ? 1 : 0);
  const moved = !!was.zone && !!zone && was.zone !== zone;
  const from = moved ? was.zone : was.from || '', movedOn = moved ? today : was.movedOn || '';
  const since = movedOn ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${movedOn}T00:00:00Z`)) / (24 * HOUR)) : 99;
  const trip = !from || !home ? '' : zone !== home && from === home && since < TRIP_NEWS ? 'away' : zone === home && since < 1 ? 'home' : '';
  try { localStorage.setItem(seenKey(email), JSON.stringify({ day: today, before: prev || '', at: now.getTime(), turn, zone: zone || was.zone || '', from, movedOn })); } catch { /* private window */ }
  return { turn, daysAway: days > 0 ? days : 0, trip };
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

// Something was waiting on them earlier in this tab: when it all goes, that is
// worth a word ("Nothing waiting") for a while, whichever screen they cleared
// it from.
const CLEARED_FOR = 20 * MIN;
let _waited = '', _clearedAt = 0;
export function clearedJustNow(email, waiting, now = new Date()) {
  const key = `${email}|${toDateInputValue(now)}`;
  if (waiting > 0) { _waited = key; _clearedAt = 0; return false; }
  if (_waited !== key) return false;
  if (!_clearedAt) _clearedAt = now.getTime();
  return now.getTime() - _clearedAt < CLEARED_FOR;
}
