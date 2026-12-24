// A shift's breaks as the card counts them, and the break punches it does not
// (Neil, 12/23/2026: "Adjusting breaks in the time card was not working
// properly and removing them. It kept bugging out"). The card pairs one break
// at a time: a second start while one is running, or an end with none, counts
// for nothing and was drawn nowhere - so a fix that added one looked like it
// did nothing, and deleting a break brought the hidden one out. The walk here
// is the server's own (_compute_timecard); `strays` are what it drops.
import { utcToInputTz, inputToUtcTz } from './displayTz';
import { applyTypedTime, inputToTyped, shiftDays } from './timeTyping';

const ms = (iso) => Date.parse(`${(iso || '').slice(0, 19)}Z`);
const MAX_SHIFT_MS = 16 * 3600000;   // the server's _MAX_SHIFT_MIN

/** One shift (`seg` of the card, `punchMeta` its punches) ->
 *  { breaks: [{ start, startId, end, endId }], strays: [{ id, kind, at }],
 *    nextIn }. `end` is '' for a break that never ended, or is running now;
 *  `nextIn` is the clock-in that ends a shift with no clock-out. */
export function shiftBreaks(seg, punchMeta = {}) {
  if (!seg?.in) return { breaks: [], strays: [], nextIn: '' };
  const t0 = ms(seg.in), t1 = seg.out ? ms(seg.out) : Infinity;
  const all = Object.entries(punchMeta).filter(([, m]) => m?.at).map(([id, m]) => ({ id, kind: m.kind, at: m.at, t: ms(m.at) }));
  // A shift with no clock-out ends at the next clock-in or clock-out there is.
  const after = seg.out ? null : all.filter((p) => (p.kind === 'in' || p.kind === 'out') && p.id !== seg.inId && p.t > t0).sort((a, b) => a.t - b.t)[0];
  const next = after ? after.t : Infinity;
  const nextIn = after ? after.at : '';
  const mine = all.filter((p) => (p.kind === 'break_start' || p.kind === 'break_end') && p.t >= t0 && p.t <= t1 && p.t < next)
    .sort((a, b) => a.t - b.t);
  if (!mine.length && !punchMeta[seg.inId]) {
    // No punch list on this card: what the server paired is all there is to show.
    return { breaks: (seg.breaks || []).map((b) => ({ start: b.start, startId: b.startId || '', end: b.implicit ? '' : b.end, endId: b.implicit ? '' : (b.endId || '') })), strays: [], nextIn };
  }
  const breaks = [], strays = [];
  let open = null;
  mine.forEach((p) => {
    if (p.kind === 'break_start') { if (open) strays.push(p); else open = p; return; }
    if (!open) { strays.push(p); return; }
    breaks.push({ start: open.at, startId: open.id, end: p.at, endId: p.id });
    open = null;
  });
  if (open) breaks.push({ start: open.at, startId: open.id, end: '', endId: '' });
  return { breaks, strays: strays.map(({ id, kind, at }) => ({ id, kind, at })), nextIn };
}

/** The strays worth a line on the sheet: not a double press or a copy of a
 *  punch that does count (the same kind within a minute of it). */
export function straysToShow({ breaks, strays }) {
  return strays.filter((s) => !breaks.some((b) => {
    const at = s.kind === 'break_start' ? b.start : b.end;
    return at && Math.abs(ms(at) - ms(s.at)) <= 60000;
  }));
}

/** The shifts of one day an employee may ask for a break in: the ones on the
 *  card and the ones still waiting for approval, a clock-in and a clock-out
 *  paired whichever side each is on (a real clock-out with an asked-for
 *  clock-in, a clock-out dated the next morning). `segments` are the card's,
 *  this day's and the next's; `asks` the pending requests. */
export function shiftsWithAsks(ds, segments, asks) {
  const pts = [];
  segments.forEach((s) => {
    if (s.in && s.inId) pts.push({ t: ms(s.in), kind: 'in', at: s.in, id: s.inId, seg: s });
    if (s.out && s.outId) pts.push({ t: ms(s.out), kind: 'out', at: s.out, id: s.outId });
  });
  asks.filter((q) => (q.status || 'pending') === 'pending' && q.action === 'add' && q.at && (q.punchKind === 'in' || q.punchKind === 'out'))
    .forEach((q) => pts.push({ t: ms(q.at), kind: q.punchKind, at: q.at.slice(0, 19), id: q.id, day: q.localDate }));
  pts.sort((a, b) => a.t - b.t || (a.kind === 'out' ? -1 : 1));
  const own = new Set(segments.filter((s) => s.day === ds || !s.day).map((s) => s.inId));
  return pts.flatMap((p, i) => {
    if (p.kind !== 'in' || !(p.seg ? own.has(p.id) : p.day === ds)) return [];
    const n = pts[i + 1];
    const out = n && n.kind === 'out' && n.t - p.t <= MAX_SHIFT_MS ? n : null;
    if (p.seg && (p.seg.outId || '') === (out?.id || '')) return [p.seg];
    return [{ breaks: [], ...(p.seg || {}), in: p.at, inId: p.id, out: out?.at || '', outId: out?.id || '' }];
  });
}

export const addMinutes = (v, m) => new Date(Date.parse(`${v}:00Z`) + m * 60000).toISOString().slice(0, 16);
export const minutesBetween = (a, b) => (a && b ? Math.round((Date.parse(`${b}:00Z`) - Date.parse(`${a}:00Z`)) / 60000) : 0);

/** Where a shift's breaks may sit, as stored times: { in, out, limit, why }.
 *  `limit` is the last moment; with no clock-out that is the next punch, the
 *  longest shift there is, or now - the server's own bounds. */
export function breakWindow(seg, nextIn, nowUtc) {
  if (seg.out) return { in: seg.in, out: seg.out, limit: seg.out, why: 'out' };
  const ends = [[ms(nowUtc) + 5 * 60000, 'now'], [ms(seg.in) + MAX_SHIFT_MS, 'long'], ...(nextIn ? [[ms(nextIn), 'next']] : [])];
  const [t, why] = ends.sort((a, b) => a[0] - b[0])[0];
  return { in: seg.in, out: '', limit: new Date(t).toISOString().slice(0, 19), why };
}

/** A typed time as a "YYYY-MM-DDTHH:mm" inside the shift; '' when it cannot
 *  be read. No date to pick: a time before the clock-in is the next morning
 *  when the shift ran past midnight. */
export function typedInShift(text, near, win) {
  const from = utcToInputTz(win.in), to = utcToInputTz(win.limit);
  let v = applyTypedTime(near || from, text);
  if (!v) return '';
  v = `${from.slice(0, 10)}T${v.slice(11)}`;
  const next = shiftDays(v, 1);
  return v < from && next <= to ? next : v;
}

/** A row's stored time for one side: what the clock recorded while it reads
 *  the same (to the second), else what was typed. */
export const rawOf = (r, side) => {
  const was = side === 'start' ? r.was?.rawStart : r.was?.rawEnd;
  return r.was && r[side] === r.was[side] ? (was || '').slice(0, 19) : inputToUtcTz(r[side]);
};
export const untouched = (r) => !!r.was && !r.gone && r.start === r.was.start && r.end === r.was.end;

/** What is wrong with the breaks as typed, by row key; {} when they can save.
 *  The server checks the same (routers/shift_breaks._plan) - this says it at
 *  the row. A break left as the clock recorded it is never argued with. */
export function breakIssues(rows, win) {
  const out = {};
  const live = rows.filter((r) => !r.gone).sort((a, b) => (rawOf(a, 'start') || rawOf(a, 'end')).localeCompare(rawOf(b, 'start') || rawOf(b, 'end')));
  const clock = (iso) => inputToTyped(utcToInputTz(iso));
  live.forEach((r, i) => {
    const prev = live[i - 1];
    const a = rawOf(r, 'start'), z = rawOf(r, 'end'), pz = prev ? rawOf(prev, 'end') : '';
    // ...one the clock-out closed included: fixing lunch must not make anyone
    // invent an end for the break before they left.
    const kept = untouched(r) && !!a && (!!z || i === live.length - 1);
    if (r.badStart || r.badEnd) out[r.key] = 'Type a time like 12:00 PM or 1230p.';
    else if (!a) out[r.key] = 'Type when the break started, like 12:00 PM.';
    else if (!kept && a <= win.in) out[r.key] = `It has to start after the clock-in at ${clock(win.in)}.`;
    else if (!z && !kept && (win.out || i < live.length - 1)) out[r.key] = 'Type when the break ended.';
    else if (!kept && z && z <= a) out[r.key] = 'The end has to be after the start.';
    else if (!kept && (z || a) >= win.limit) {
      out[r.key] = win.why === 'out' ? `It has to end before the clock-out at ${clock(win.out)}. If they never came back, move the clock-out instead.`
        : win.why === 'next' ? `It has to end before the next shift at ${clock(win.limit)}.`
        : win.why === 'now' ? "A break can't be in the future." : `That is too long after the clock-in at ${clock(win.in)}. Add the missing clock-out first.`;
    } else if (pz && a <= pz && !(kept && untouched(prev))) out[r.key] = `It overlaps the break before it, which ends at ${clock(pz)}.`;
  });
  return out;
}

/** A start for a new break: noon when it is free, else the middle of the
 *  longest stretch of work, on a five-minute mark. */
export function newBreakAt(rows, win) {
  const from = utcToInputTz(win.in), end = utcToInputTz(win.limit);
  const live = rows.filter((r) => !r.gone && r.start && r.end).sort((a, b) => a.start.localeCompare(b.start));
  const free = (a, z) => a > from && z < end && live.every((r) => z < r.start || a > r.end);
  const noon = `${from.slice(0, 10)}T12:00`;
  if (free(noon, addMinutes(noon, 30))) return noon;
  const edges = [from, ...live.flatMap((r) => [r.start, r.end]), end];
  let best = [from, from];
  for (let i = 0; i < edges.length; i += 2) if (minutesBetween(edges[i], edges[i + 1]) > minutesBetween(...best)) best = [edges[i], edges[i + 1]];
  return addMinutes(best[0], Math.max(1, Math.round((minutesBetween(...best) / 2 - 15) / 5) * 5));
}

export const toInput = utcToInputTz;
