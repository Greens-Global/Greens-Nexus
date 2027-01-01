// MRE > Exceptions, the rules (Neil, 12/02/2026: "an exceptions report and
// review ... for what needs to be actioned or followed up on which would
// eventually create a task directly to handle the issue that has come up.
// Think about this and the workflow"; and of the month notes: "summarized on
// the exceptions report in an intelligent manner").
//
// Everything here is worked out from the grid's own cells - the server judges
// a month (accounting_mre.grid), this only sorts what it judged. Plain rules,
// no AI. Three groups, by what there is to do:
//
//   Fix The Line           the line's own setting is out of date: most of its
//                          months read Over or Short, or its latest payments
//                          all post one new amount. A change is suggested
//                          with its effect; nothing changes until the person
//                          presses the button.
//   Needs A Look           the one-offs. A note, or a task.
//   Waiting On The Books   the month that just ended and reads Missed, until
//                          the 15th: the books may still be open.
//
// A month is To Review or Reviewed, nothing else. A note and a task are facts
// on the month, not states to move through. A reviewed month comes back by
// itself when the ledger no longer shows the figure the reviewer saw.

import { pacificToday } from '../../lib/pacificToday';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STEP = { monthly: 1, quarterly: 3, semi_annual: 6, annual: 12 };
const VARIANCES = Array.from({ length: 11 }, (_v, i) => i * 5);

export const REASONS = [
  { key: 'usage', label: 'Usage' },
  { key: 'rate_change', label: 'Rate Change' },
  { key: 'one_time', label: 'One-Time Charge' },
  { key: 'timing', label: 'Timing' },
  { key: 'billing_error', label: 'Billing Error' },
];
export const REASON = Object.fromEntries(REASONS.map((r) => [r.key, r.label]));
/** The month just ended is not counted until this day of the next month. */
export const WAIT_DAY = 15;
/** A suggested setting must turn at least this share of the line's off months to Paid. */
export const FIX_SHARE = 0.75;
const WIDEST = 30;      // a suggestion never widens the variance past this
const CHRONIC_MIN = 4;  // months off before a line reads as out of date

const POSTED = 0.5;
const num = (v) => Number(v) || 0;
const r2 = (v) => Math.round(num(v) * 100) / 100;
export const money = (v) => {
  const x = r2(v);
  const abs = Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return x < 0 ? `(${abs})` : abs;
};
export const monthText = (key) => (key ? `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}` : '');
const shortMonth = (key) => MONTHS[Number(key.slice(5, 7)) - 1];
const index = (key) => Number(key.slice(0, 4)) * 12 + Number(key.slice(5, 7)) - 1;
const stepOf = (line) => {
  if (line?.frequency === 'custom') {
    const n = Math.floor(num(line.frequencyMonths));
    return n >= 1 && n <= 60 ? n : 1;
  }
  return STEP[line?.frequency] || 1;
};
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  return s.length % 2 ? s[(s.length - 1) / 2] : r2((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
};
const tolerance = (expected, pct) => Math.max(0.01, r2(Math.abs(expected) * num(pct) / 100));
const within = (paid, expected, pct) => Math.abs(paid - expected) <= tolerance(expected, pct) + 1e-9;

/** "Jun to Aug 2026", "Aug, Oct 2026", "Dec 2025, Feb 2026" - months as people say them. */
export function monthsText(keys) {
  const ks = [...new Set(keys)].sort();
  if (!ks.length) return '';
  const runs = [];
  ks.forEach((k) => {
    const last = runs[runs.length - 1];
    if (last && index(k) === index(last[last.length - 1]) + 1) last.push(k);
    else runs.push([k]);
  });
  const oneYear = ks[0].slice(0, 4) === ks[ks.length - 1].slice(0, 4);
  const say = (k) => (oneYear ? shortMonth(k) : monthText(k));
  const text = runs.map((r) => (r.length >= 3 ? `${say(r[0])} to ${say(r[r.length - 1])}` : r.map(say).join(', '))).join(', ');
  return oneYear ? `${text} ${ks[0].slice(0, 4)}` : text;
}

const KIND = { over: 'Over', short: 'Short', missed: 'Missed', overdue: 'Overdue' };
export const kindLabel = (k) => KIND[k] || '';

/** The figures a month is judged on: a periodic line's period, a catch-up's net, else the month. */
function figures(cell) {
  const p = cell.period;
  if (p && (cell.status === 'over' || cell.status === 'short')) return { expected: num(p.expected), paid: num(p.paid) };
  return { expected: num(cell.expected), paid: num(cell.paid) - num(cell.applied) + num(cell.covered) };
}

const noteKey = (lineId, month) => `${lineId}|${month}`;
/** The months list from the API as a lookup. */
export function notesIndex(list) {
  const out = {};
  (list || []).forEach((n) => { if (n?.lineId && n?.month) out[noteKey(n.lineId, n.month)] = n; });
  return out;
}
export const noteOf = (notes, lineId, month) => (notes || {})[noteKey(lineId, month)] || null;

/** Reviewed, and the ledger still shows the figure the reviewer saw. */
export function isReviewed(note, paid) {
  return !!(note && note.reviewedAt && Math.abs(num(note.reviewedPaid) - num(paid)) < 0.005);
}

/** "Note by Charmi Patel", "Task open, due 12/09/2026" - the facts on a month, never a state. */
export function taskText(note, formatDate = (d) => d) {
  const t = note?.task;
  if (!t) return '';
  if (t.done) return 'Task done';
  return t.dueOn ? `Task open, due ${formatDate(t.dueOn)}` : 'Task open';
}

/** The months of a line that are off, in the months shown. */
export function lineItems(row, { span = [0, 11], thisMonth, notes = {} } = {}) {
  const line = row?.line;
  if (!line || line.status === 'ended') return [];
  const [from, to] = span;
  const periodic = stepOf(line) >= 2;
  const out = [];
  (row.months || []).slice(from, to + 1).forEach((c) => {
    if (!c) return;
    let kind = '';
    if (c.status === 'over' || c.status === 'short' || c.status === 'missed') kind = c.status;
    // An annual or periodic amount still open with nothing posted, its month gone by.
    else if (periodic && c.status === 'upcoming' && c.due && num(c.expected) > 0 && !(num(c.paid) > POSTED) && thisMonth && c.month < thisMonth) kind = 'overdue';
    if (!kind) return;
    const f = figures(c);
    const note = c.note || noteOf(notes, line.id, c.month);
    out.push({ month: c.month, kind, expected: r2(f.expected), paid: r2(f.paid), gap: r2(f.paid - f.expected), posted: r2(c.paid), note, reviewed: isReviewed(note, c.paid),
      ...(num(c.applied) > 0 && c.appliedTo?.length ? { applied: r2(c.applied), appliedTo: c.appliedTo } : {}) });
  });
  return out;
}

/** What an item reads on its line: "Oct over by 50.00 (150.00 against 100.00)". */
export function itemText(item) {
  const m = monthText(item.month);
  if (item.kind === 'missed') return `${m} missed: ${money(item.expected)} expected, nothing posted`;
  if (item.kind === 'overdue') return `${money(item.expected)} expected since ${m}, nothing posted`;
  return `${m} ${item.kind} by ${money(Math.abs(item.gap))} (${money(item.paid)} against ${money(item.expected)})`;
}

// ── Fix The Line ─────────────────────────────────────────────────────────────
// The months that carry an amount: what posted, and what the line expected.
function payingCells(row) {
  return (row.months || []).filter((c) => c && num(c.paid) > POSTED);
}

/** The line's latest payments all post one new amount (two for a line that is
 *  not monthly, three for a monthly one): the price changed. */
function amountRun(row, offs) {
  const need = stepOf(row.line) >= 2 ? 2 : 3;
  const paying = payingCells(row);
  const off = new Set(offs.map((o) => o.month));
  const run = [];
  for (let i = paying.length - 1; i >= 0; i -= 1) {
    const c = paying[i];
    const first = run.length ? num(run[0].paid) : num(c.paid);
    if (!off.has(c.month) || Math.abs(num(c.paid) - first) > Math.max(0.01, first * 0.01)) break;
    run.push(c);
  }
  if (run.length < need) return null;
  const from = run[run.length - 1].month;
  return { kind: 'amount', amount: r2(run[0].paid), from, clears: run.length, of: offs.length };
}

function cleared(offs, amount, pct) {
  return offs.filter((o) => within(o.posted, amount == null ? o.expected : amount, pct)).length;
}

/**
 * The one change that would make a line's off months read Paid, or null.
 *   { kind: 'amount', amount, from }             the latest payments post one new amount
 *   { kind: 'variance', variancePct }            allow a wider variance
 *   { kind: 'both', amount, from, variancePct }  the usual amount moved, and it varies
 *   { kind: 'edit' }                             out of date, but no one setting fits
 * each with `clears` of `of` months. Over and Short months only: a Missed
 * month is never a setting.
 */
export function suggestFix(row, items) {
  const line = row?.line;
  if (!line) return null;
  const offs = (items || []).filter((i) => i.kind === 'over' || i.kind === 'short');
  if (!offs.length) return null;
  // The server already saw it on a monthly line ("Posting 80.25 since Jul 2026").
  if (row.drift && num(row.drift.amount) > 0 && row.drift.from) {
    const since = offs.filter((o) => o.month >= row.drift.from).length;
    if (since) return { kind: 'amount', amount: r2(row.drift.amount), from: row.drift.from, clears: since, of: offs.length };
  }
  const run = amountRun(row, offs);
  if (run) return run;
  if (stepOf(line) !== 1) return null;
  const paying = payingCells(row);
  if (offs.length < CHRONIC_MIN || offs.length * 2 < paying.length) return null;
  const need = Math.ceil(offs.length * FIX_SHARE);
  const now = num(line.variancePct);
  const wider = VARIANCES.filter((v) => v > now && v <= WIDEST);
  for (const v of wider) {
    const n = cleared(offs, null, v);
    if (n >= need) return { kind: 'variance', variancePct: v, clears: n, of: offs.length };
  }
  const usual = median(paying.map((c) => num(c.paid)));
  const from = offs[0].month;
  if (usual > 0) {
    const n = cleared(offs, usual, now);
    if (n >= need) return { kind: 'amount', amount: usual, from, clears: n, of: offs.length };
    for (const v of wider) {
      const m = cleared(offs, usual, v);
      if (m >= need) return { kind: 'both', amount: usual, from, variancePct: v, clears: m, of: offs.length };
    }
  }
  return { kind: 'edit', clears: 0, of: offs.length };
}

/** The suggestion as the row says it. */
export function fixText(fix, line) {
  if (!fix) return '';
  const effect = `${fix.clears} of ${plural(fix.of, 'month')} would read Paid`;
  if (fix.kind === 'variance') return `Allow ${fix.variancePct}% instead of ${num(line?.variancePct)}%: ${effect}.`;
  if (fix.kind === 'amount') return `Amount ${money(fix.amount)} from ${monthText(fix.from)}: ${effect}.`;
  if (fix.kind === 'both') return `Amount ${money(fix.amount)} from ${monthText(fix.from)}, allowing ${fix.variancePct}%: ${effect}.`;
  return 'No one amount fits these months. Open the line to set the amount and variance.';
}
export const fixButton = (fix) => (!fix ? '' : fix.kind === 'variance' ? `Allow ${fix.variancePct}%` : fix.kind === 'edit' ? 'Edit Line' : 'Update Amount');
/** What POST /accounting/mre/lines/{id}/fix takes for a suggestion. */
export function fixBody(fix) {
  if (!fix || fix.kind === 'edit') return null;
  return {
    ...(fix.variancePct != null ? { variancePct: fix.variancePct } : {}),
    ...(fix.amount != null ? { amount: fix.amount, amountFrom: `${fix.from}-01` } : {}),
  };
}

// ── What Nexus says about a line ─────────────────────────────────────────────
/** One plain sentence about the line's year, from its own figures. '' when there is nothing to add. */
export function insight(row, items) {
  const line = row?.line;
  if (!line || !items?.length) return '';
  const paying = payingCells(row);
  const amounts = paying.map((c) => num(c.paid));
  const expected = num(items[0].expected) || num(line.expectedAmount);
  // Part of a payment already settled other months (the grid's catch-up); say what is left.
  const oneOff = items.filter((i) => i.kind === 'over').length <= 2;
  const settled = oneOff && items.find((i) => i.kind === 'over' && i.applied);
  if (settled) return `${shortMonth(settled.month)} paid ${money(settled.posted)}: ${money(settled.applied)} settled ${monthsText(settled.appliedTo)}, the rest is ${money(settled.gap)} over.`;
  // One month paid a whole multiple of the amount: a catch-up?
  const spike = items.filter((i) => i.kind === 'over' && expected > 0).map((i) => ({ i, times: i.posted / expected }))
    .find(({ times }) => times >= 1.8 && Math.abs(times - Math.round(times)) <= 0.05 * Math.round(times));
  if (spike && oneOff) {
    return `${shortMonth(spike.i.month)} paid ${money(spike.i.posted)}, ${Math.round(spike.times)} times the amount - a catch-up for other months?`;
  }
  if (stepOf(line) === 1 && amounts.length >= 6) {
    const third = Math.max(2, Math.floor(amounts.length / 3));
    const early = median(amounts.slice(0, third));
    const late = median(amounts.slice(-third));
    const latest = amounts[amounts.length - 1];
    if (early > 0 && late >= early * 1.5 && latest >= early * 1.5) return `Rising: ${money(early)} early in the year to ${money(latest)} in the latest month.`;
    if (late > 0 && early >= late * 1.5 && latest * 1.5 <= early) return `Falling: ${money(early)} early in the year to ${money(latest)} in the latest month.`;
  }
  const shorts = items.filter((i) => i.kind === 'short').length;
  const overs = items.filter((i) => i.kind === 'over').length;
  if (amounts.length >= 4 && shorts + overs >= CHRONIC_MIN) {
    const avg = r2(amounts.reduce((s, v) => s + v, 0) / amounts.length);
    const allowed = num(line.variancePct) ? ` with ${num(line.variancePct)}% allowed` : '';
    if (shorts && !overs) return `Runs under most months: average ${money(avg)} against ${money(expected)}${allowed}.`;
    if (overs && !shorts) return `Runs over most months: average ${money(avg)} against ${money(expected)}${allowed}.`;
    return `Moves both ways: ${money(Math.min(...amounts))} to ${money(Math.max(...amounts))} against ${money(expected)}${allowed}.`;
  }
  const missed = items.filter((i) => i.kind === 'missed');
  if (missed.length >= 2 && missed.length === items.length) {
    const last = paying.length ? paying[paying.length - 1].month : '';
    if (!last) return 'Nothing has posted this year.';
    if (missed.every((i) => i.month > last)) return `Nothing has posted since ${monthText(last)}.`;
  }
  return '';
}

// ── The list ─────────────────────────────────────────────────────────────────
const prevMonth = (key) => {
  const i = index(key) - 1;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
};

/**
 * The Exceptions list for the rows on screen.
 *   rows   the grid's rows (the entities and period picked)
 *   span   [from, to] month indexes shown
 *   asOf   the grid's day (YYYY-MM-DD)
 *   notes  notesIndex(...) of the months API
 * Returns { fix, look, waiting, reviewed, toReview, waitMonth, counts }. Each entry is
 * { id, row, line, items, fix?, insight }; a line may stand in two groups (its
 * Over months under Fix The Line, a Missed month under Needs A Look).
 */
export function buildExceptions(rows, { span = [0, 11], asOf = '', notes = {} } = {}) {
  const day = /^\d{4}-\d{2}-\d{2}/.test(asOf) ? asOf.slice(0, 10) : pacificToday();
  const thisMonth = day.slice(0, 7);
  const waitMonth = Number(day.slice(8, 10)) < WAIT_DAY ? prevMonth(thisMonth) : '';
  const out = { fix: [], look: [], waiting: [], reviewed: [] };
  (rows || []).forEach((row) => {
    const all = lineItems(row, { span, thisMonth, notes });
    if (!all.length) return;
    const entry = (items, more = {}) => ({ id: row.line.id, row, line: row.line, items, insight: insight(row, items), ...more });
    const done = all.filter((i) => i.reviewed);
    if (done.length) out.reviewed.push(entry(done));
    const open = all.filter((i) => !i.reviewed);
    const waiting = open.filter((i) => i.kind === 'missed' && waitMonth && i.month === waitMonth);
    if (waiting.length) out.waiting.push(entry(waiting, { insight: '' }));
    const rest = open.filter((i) => !waiting.includes(i));
    const fix = suggestFix(row, rest);
    const settable = fix ? rest.filter((i) => i.kind === 'over' || i.kind === 'short') : [];
    if (fix) out.fix.push(entry(settable, { fix, insight: insight(row, settable) }));
    const look = rest.filter((i) => !settable.includes(i));
    if (look.length) out.look.push(entry(look));
  });
  const months = (g) => g.reduce((s, e) => s + e.items.length, 0);
  // Largest first: what is furthest from its amount leads.
  const size = (e) => e.items.reduce((s, i) => s + Math.abs(i.kind === 'missed' || i.kind === 'overdue' ? i.expected : i.gap), 0);
  ['fix', 'look'].forEach((k) => out[k].sort((a, b) => size(b) - size(a)));
  out.waiting.sort((a, b) => size(b) - size(a));
  return {
    ...out,
    toReview: months(out.look),
    waitMonth,
    counts: { fix: out.fix.length, fixMonths: months(out.fix), look: months(out.look), lookLines: out.look.length, waiting: months(out.waiting), reviewed: months(out.reviewed) },
  };
}

/** The sheet's opening sentence: only what is not zero. */
export function exceptionsSentence(ex) {
  const c = ex?.counts || {};
  const parts = [
    c.look ? `${plural(c.look, 'month')} to review on ${plural(c.lookLines, 'line')}` : '',
    c.fix ? `${plural(c.fix, 'line')} to fix` : '',
    c.waiting ? `${c.waiting.toLocaleString('en-US')} waiting on the books` : '',
  ].filter(Boolean);
  return parts.length ? `${parts.join(' - ')}.` : 'Nothing is off for the entities and period picked.';
}

// ── What the notes say ───────────────────────────────────────────────────────
const WORDS = [
  ['billing_error', /\b(error|wrong|duplicate|double[- ]?billed|dispute|overcharg|incorrect|mistake)/i],
  ['rate_change', /\b(rate|price|increase|raised|went up|renewal|new contract|surcharge)/i],
  ['one_time', /\b(one[- ]?time|one[- ]?off|install|repair|replac|deposit|set[- ]?up|extra (visit|service|pickup|clean))/i],
  ['timing', /\b(late|early|timing|next month|prior month|last month|catch[- ]?up|two months|posted in|credit|refund|prepa)/i],
  ['usage', /\b(usage|consum|weather|season|heat|cold|summer|winter|leak|occupan|irrigation)/i],
];
/** The reason picked, else read from the note's words, else 'other'. */
export function reasonOf(note) {
  if (note?.reason && REASON[note.reason]) return note.reason;
  const text = note?.note || '';
  const hit = WORDS.find(([, re]) => re.test(text));
  return hit ? hit[0] : 'other';
}

/**
 * The notes on the months shown, summarized by rules: grouped by reason, one
 * line per note (the same words on several months of a line are said once,
 * "Jun to Aug 2026"), with the dollars those months were off by.
 * Returns { groups: [{ key, label, months, lines, net, entries: [{ id, vendor,
 * entity, months, text, by, net }] }], noted, unexplained } - `unexplained` is
 * how many months still to review have no note.
 */
export function summarizeNotes(rows, { span = [0, 11], notes = {}, exceptions = null } = {}) {
  const [from, to] = span;
  const by = {};
  let noted = 0;
  (rows || []).forEach((row) => {
    const line = row?.line;
    if (!line) return;
    const said = {};
    (row.months || []).slice(from, to + 1).forEach((c) => {
      const n = c && (c.note || noteOf(notes, line.id, c.month));
      if (!n || !(n.note || '').trim()) return;
      noted += 1;
      const reason = reasonOf(n);
      const k = `${reason}|${n.note.trim().toLowerCase()}`;
      const f = figures(c);
      const gap = c.status === 'over' || c.status === 'short' ? r2(f.paid - f.expected) : c.status === 'missed' ? -r2(f.expected) : 0;
      said[k] = said[k] || { reason, text: n.note.trim(), by: n.noteBy || '', months: [], net: 0 };
      said[k].months.push(c.month);
      said[k].net = r2(said[k].net + gap);
    });
    Object.values(said).forEach((s) => {
      const g = by[s.reason] || (by[s.reason] = { key: s.reason, label: REASON[s.reason] || 'Other', months: 0, ids: new Set(), net: 0, entries: [] });
      g.months += s.months.length;
      g.ids.add(line.id);
      g.net = r2(g.net + s.net);
      g.entries.push({ id: line.id, vendor: line.vendorName || line.vendorId, entity: line.entityName || line.entityCode, months: monthsText(s.months), text: s.text, by: s.by, net: s.net });
    });
  });
  const order = [...REASONS.map((r) => r.key), 'other'];
  const groups = order.filter((k) => by[k]).map((k) => {
    const g = by[k];
    g.entries.sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
    return { key: g.key, label: g.label, months: g.months, lines: g.ids.size, net: g.net, entries: g.entries };
  });
  // Needs A Look only: a month under Fix The Line wants a setting, not a note.
  const open = exceptions ? exceptions.look.flatMap((e) => e.items) : [];
  const unexplained = open.filter((i) => !(i.note?.note || '').trim() && !i.note?.reason).length;
  return { groups, noted, unexplained };
}

/** "One-Time Charge: 3 months on 2 lines, 264.00 over." */
export function reasonHeadline(g) {
  const net = Math.abs(g.net) < 0.005 ? '' : `, ${money(Math.abs(g.net))} ${g.net > 0 ? 'over' : 'under'}`;
  return `${g.label}: ${plural(g.months, 'month')} on ${plural(g.lines, 'line')}${net}.`;
}

// ── The export ───────────────────────────────────────────────────────────────
const GROUP_LABEL = { fix: 'Fix The Line', look: 'Needs A Look', waiting: 'Waiting On The Books', reviewed: 'Reviewed' };
export const groupLabel = (k) => GROUP_LABEL[k] || '';

/** The report as a table for linesExport: one row per month, as the list stands. */
export function exceptionsTable(ex, { title = 'Expense Roll Exceptions', period = '', subtitle = '', formatDate = (d) => d, frequencyLabel = () => '' } = {}) {
  const columns = [
    { label: 'Group', width: 130 }, { label: 'Vendor No.', width: 80 }, { label: 'Vendor', width: 200 }, { label: 'Entity', width: 190 }, { label: 'Frequency', width: 90 },
    { label: 'Month', width: 80 }, { label: 'Reads', width: 70 }, { label: 'Expected', num: true, width: 84 }, { label: 'Paid', num: true, width: 84 }, { label: 'Difference', num: true, width: 84 },
    { label: 'Nexus Says', width: 280 }, { label: 'Reason', width: 110 }, { label: 'Note', width: 280 }, { label: 'Note By', width: 130 }, { label: 'Note Date', width: 84 },
    { label: 'State', width: 80 }, { label: 'Reviewed By', width: 130 }, { label: 'Reviewed Date', width: 90 }, { label: 'Task', width: 170 },
  ];
  const rows = [];
  ['fix', 'look', 'waiting', 'reviewed'].forEach((k) => {
    (ex?.[k] || []).forEach((e) => {
      e.items.forEach((i) => {
        const n = i.note;
        rows.push([
          GROUP_LABEL[k], e.line.vendorId, e.line.vendorName, `${e.line.entityName || ''} (${e.line.entityCode})`, frequencyLabel(e.line),
          monthText(i.month), KIND[i.kind], i.expected, i.paid, i.kind === 'missed' || i.kind === 'overdue' ? -i.expected : i.gap,
          e.fix ? fixText(e.fix, e.line) : e.insight || '', n?.note ? REASON[reasonOf(n)] || 'Other' : '', n?.note || '', n?.note ? n.noteBy || '' : '', n?.note && n.noteAt ? formatDate(n.noteAt.slice(0, 10)) : '',
          i.reviewed ? 'Reviewed' : 'To Review', i.reviewed ? n.reviewedBy || '' : '', i.reviewed && n.reviewedAt ? formatDate(n.reviewedAt.slice(0, 10)) : '',
          n?.task ? `${n.task.code ? `${n.task.code} - ` : ''}${taskText(n, formatDate)}` : '',
        ]);
      });
    });
  });
  return { title, period, subtitle, columns, rows, totals: null };
}

// ── The task ─────────────────────────────────────────────────────────────────
/** New Task, filled in for a line's open months (the ordinary form; the person
 *  changes anything before Create). `dueOn` is 7 days out. */
export function taskDefaults(entry, { today = new Date(), assignees = [] } = {}) {
  const line = entry.line;
  const items = entry.items;
  const kinds = [...new Set(items.map((i) => KIND[i.kind]))];
  const due = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
  const dueOn = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`;
  const lines = [
    `Expense Roll: ${line.vendorName || line.vendorId} (${line.vendorId}) at ${line.entityName || line.entityCode} (${line.entityCode}).`,
    ...items.map((i) => `${itemText(i)}.${(i.note?.note || '').trim() ? ` Note: ${i.note.note.trim()}` : ''}`),
    entry.insight || '',
    'Find out why, then add a note on the month and mark it Reviewed in Accounting > Trackers > Expense Roll > Exceptions.',
  ].filter(Boolean);
  return {
    title: `Expense Roll: ${line.vendorName || line.vendorId} - ${kinds.join(' and ')} ${monthsText(items.map((i) => i.month))}`.slice(0, 200),
    description: lines.join('\n'),
    ...(assignees.length ? { assigneeIds: assignees } : {}),
    dueOn,
    priority: 'medium',
    // The task's From line (One Record Reference, 12/05/2026): the expense it is about.
    ...(line.id ? { originRef: `expense:${line.id}` } : {}),
  };
}

/** Why the waiting months wait, said once over the group. */
export const waitingText = (ex) => (ex?.waitMonth ? `${monthText(ex.waitMonth)} just ended and the books may still be open. These count from the ${WAIT_DAY}th.` : '');

// ── The notes on the grid ────────────────────────────────────────────────────
/** The grid with each month's note on its cell (`cell.note`), so the cell, the
 *  tooltip, the export and this list all read one thing. The same object when
 *  there is nothing to add. */
export function withMonthNotes(data, list) {
  if (!data?.rows || !list?.length) return data;
  const ix = notesIndex(list);
  let any = false;
  const rows = data.rows.map((r) => {
    let hit = false;
    const months = (r.months || []).map((c) => {
      const n = c && r.line ? ix[noteKey(r.line.id, c.month)] : null;
      if (!n) return c;
      hit = true;
      return { ...c, note: n };
    });
    if (!hit) return r;
    any = true;
    return { ...r, months };
  });
  return any ? { ...data, rows } : data;
}

/** The list after a save: what the server kept for the months asked replaces what was there. */
export function mergeMonthNotes(list, res) {
  if (!res?.lineId) return list || [];
  const asked = new Set(res.asked || (res.months || []).map((m) => m.month));
  return [...(list || []).filter((n) => !(n.lineId === res.lineId && asked.has(n.month))), ...(res.months || [])];
}

/** A month's note as one line, for the tooltip and the export: "One-Time Charge: Modem replaced". */
export function noteLine(note) {
  const words = (note?.note || '').trim();
  const reason = note?.reason && REASON[note.reason] ? REASON[note.reason] : '';
  return reason && words ? `${reason}: ${words}` : reason || words;
}

/** Every month note of a row in the months shown: "Oct 2026 - One-Time Charge: Modem replaced; Nov 2026 - ...". */
export function monthNotesText(row, [from, to] = [0, 11]) {
  return (row?.months || []).slice(from, to + 1).filter((c) => c && noteLine(c.note)).map((c) => `${monthText(c.month)} - ${noteLine(c.note)}`).join('; ');
}
