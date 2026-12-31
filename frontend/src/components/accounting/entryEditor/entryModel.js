// The journal entry editor's arithmetic in the browser (Neil, 12/23/2026).
// Money is whole cents and a side (1 debit, -1 credit), as on the server
// (backend/entry_edit.py, which decides: nothing here lets a change through
// that it would refuse, this only says so while the person types).

// Neil's order (12/31/2026). `w` is a width in pixels: the columns share the room there is in these proportions
// until a person drags one; each person's own order, widths and hidden columns are kept (entryColumns.js).
export const COLUMNS = [
  { key: 'account', label: 'Account', source: 'gl', w: 134 },
  { key: 'debit', label: 'Debit', num: true, w: 82 },
  { key: 'credit', label: 'Credit', num: true, w: 82 },
  { key: 'location', label: 'Location', source: 'location', w: 104 },
  { key: 'department', label: 'Department', source: 'department', w: 88 },
  { key: 'memo', label: 'Memo', w: 92 },
  { key: 'vendor', label: 'Vendor', source: 'vendor', w: 112 },
  { key: 'customer', label: 'Customer', source: 'customer', w: 76 },
  { key: 'project', label: 'Project-Job', source: 'project', w: 86 },
  { key: 'item', label: 'Item', source: 'item', w: 42 },
  { key: 'employee', label: 'Employee', source: 'employee', w: 76 },
  { key: 'allocation', label: 'Allocation', w: 78 },      // not a field of a line: picking one splits it (allocate)
];
export const CODE_KEYS = COLUMNS.filter((c) => c.source).map((c) => c.key);
export const LABEL = { ...Object.fromEntries(COLUMNS.map((c) => [c.key, c.label])), amount: 'Amount' };
export const HEAD_LABEL = { date: 'Posting Date', reference: 'Reference No.', description: 'Description', reverse: 'Reverse On' };
/** What a new line takes from the line above it. */
const FROM_ABOVE = ['department', 'location', 'memo', 'vendor'];

// ── Money ───────────────────────────────────────────────────────────────────
export const signed = (ln) => ln.side * ln.cents;
export function money(cents) {
  const c = Math.abs(Math.round(cents));
  return `${String(Math.floor(c / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${String(c % 100).padStart(2, '0')}`;
}
export const plusMinus = (cents) => `${cents < 0 ? '-' : '+'}${money(cents)}`;

const gcd = (a, b) => { let [x, y] = [a < 0n ? -a : a, b]; while (y) [x, y] = [y, x % y]; return x || 1n; };
const frac = (n, d) => { const g = gcd(n, d); return d < 0n ? [-n / g, -d / g] : [n / g, d / g]; };

/** What was typed in an amount box, in signed whole cents; null when it is not
 *  an amount. Takes sums ("=750/3", "1200*2+50"), worked out in exact fractions
 *  and rounded once, half up, at the end. "(500.00)" and "-500" are negative. */
export function parseAmount(typed) {
  let s = String(typed ?? '').replace(/[$,\s\u00a0]/g, '').replace(/\u2212/g, '-');
  if (!s) return 0;
  if (/^\([\d.]+\)$/.test(s)) s = `-${s.slice(1, -1)}`;
  if (s.startsWith('=')) s = s.slice(1);
  if (!s || s.length > 120 || !/^[\d.+\-*/()]+$/.test(s)) return null;
  let i = 0;
  const atom = () => {
    if (s[i] === '-') { i += 1; const [n, d] = atom(); return [-n, d]; }
    if (s[i] === '+') { i += 1; return atom(); }
    if (s[i] === '(') {
      i += 1;
      const v = sum();
      if (s[i] !== ')') throw new Error('bracket');
      i += 1;
      return v;
    }
    const m = /^(\d*)(?:\.(\d*))?/.exec(s.slice(i));
    if (!m || !(m[1] || m[2])) throw new Error('number');
    i += m[0].length;
    const dec = m[2] || '';
    return frac(BigInt((m[1] || '0') + dec), 10n ** BigInt(dec.length));
  };
  const product = () => {
    let v = atom();
    while (s[i] === '*' || s[i] === '/') {
      const by = s[i]; i += 1;
      const w = atom();
      if (by === '/' && w[0] === 0n) throw new Error('zero');
      v = by === '*' ? frac(v[0] * w[0], v[1] * w[1]) : frac(v[0] * w[1], v[1] * w[0]);
    }
    return v;
  };
  const sum = () => {
    let v = product();
    while (s[i] === '+' || s[i] === '-') {
      const minus = s[i] === '-'; i += 1;
      const w = product();
      v = frac(v[0] * w[1] + (minus ? -1n : 1n) * w[0] * v[1], v[1] * w[1]);
    }
    return v;
  };
  try {
    const [n, d] = sum();
    if (i !== s.length) return null;
    const neg = n < 0n;
    const cents = ((neg ? -n : n) * 200n + d) / (2n * d);     // half a cent and up rounds up
    return cents > 10n ** 13n ? null : Number(neg ? -cents : cents);
  } catch { return null; }
}

// ── The draft ───────────────────────────────────────────────────────────────
export const live = (draft) => draft.lines.filter((l) => !l.removed);
export const total = (draft) => live(draft).reduce((t, l) => t + signed(l), 0);
export const sides = (draft) => live(draft).reduce((t, l) => ({ debit: t.debit + (l.side > 0 ? l.cents : 0), credit: t.credit + (l.side < 0 ? l.cents : 0) }), { debit: 0, credit: 0 });
/** The signed amount one more line would need to put the entry right. A card
 *  charge's lines add up to the bank's charge; a journal entry's to nothing. */
export const needed = (draft, card) => (card ? card.total : 0) - total(draft);

let made = 0;
export const newId = () => { made += 1; return `n${Date.now().toString(36)}${made.toString(36)}${Math.random().toString(36).slice(2, 6)}`; };
export const isEmptyLine = (l) => !l.record && !l.account && !l.cents;

export function newLine(above, draft, card, more = {}) {
  const owed = draft ? needed(draft, card) : 0;
  const from = Object.fromEntries(FROM_ABOVE.map((k) => [k, above?.[k] || '']));
  // A new entry's first line starts from the description, as Intacct fills its Memo.
  if (!above && draft?.header?.journal !== undefined) from.memo = draft.header.description || '';
  return { id: newId(), record: '', account: '', side: owed < 0 ? -1 : 1, cents: Math.abs(owed), memo: '', department: '', location: '', project: '', customer: '', vendor: '', employee: '', item: '', allocation: '', removed: false, ok: false, ...from, ...more };
}
/** The one line whose amount was changed, when the entry is out because of it: the rest of
 *  the money is the same vendor and memo, so its new line starts from that line. */
export function outOf(base, draft) {
  const was = new Map(base.lines.map((l) => [l.record, signed(l)]));
  const hits = live(draft).filter((l) => l.record && signed(l) !== was.get(l.record));
  return hits.length === 1 ? hits[0] : null;
}
/** The entry's description, and the memo of every line that has none or still had the old one (as Intacct does). */
export const withDescription = (draft, words) => ({ ...draft, header: { ...draft.header, description: words }, lines: draft.lines.map((l) => (!l.memo || l.memo === draft.header.description ? { ...l, memo: words } : l)) });
/** The next draft a template leaves (backend entry_templates.due_day): the same day, the last day staying the last. */
export function nextDue(iso, repeats, today = '') {
  const step = { month: 1, quarter: 3, year: 12 }[repeats];
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!step || !d) return '';
  const last = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  for (let n = 1; ; n += 1) {
    const at = y * 12 + m - 1 + step * n; const yy = Math.floor(at / 12); const mm = (at % 12) + 1;
    const day = `${yy}-${String(mm).padStart(2, '0')}-${String(d === last(y, m) ? last(yy, mm) : Math.min(d, last(yy, mm))).padStart(2, '0')}`;
    if (day > (today > iso ? today : iso)) return day;
  }
}
/** The first day of the month after a posting date: when an accrual is usually reversed. */
export function firstOfNextMonth(iso) {
  const [y, m] = String(iso || '').split('-').map(Number);
  return y && m ? `${m === 12 ? y + 1 : y}-${String((m % 12) + 1).padStart(2, '0')}-01` : '';
}
export const setLines = (draft, ids, change) => ({ ...draft, lines: draft.lines.map((l) => (ids.has(l.id) ? { ...l, ...(typeof change === 'function' ? change(l) : change) } : l)) });
/** A new line comes off at once; one that is in Intacct stays in sight, crossed out, until it is posted. */
export const removeLines = (draft, ids) => ({ ...draft, lines: draft.lines.filter((l) => l.record || !ids.has(l.id)).map((l) => (ids.has(l.id) ? { ...l, removed: true } : l)) });
/** An amount typed under Debit or Credit: it is on that side alone, and a negative one is on the other. */
export function withAmount(line, column, cents) {
  const col = column === 'debit' ? 1 : -1;
  if (!cents) return line.side === col ? { ...line, cents: 0, allocation: '' } : line;
  return { ...line, allocation: '', side: cents < 0 ? -col : col, cents: Math.abs(cents), ok: line.ok };
}

/** `cents` shared by percents in hundredths of a percent; the last share takes the odd cent. */
export function shares(cents, parts) {
  let left = cents;
  return parts.map((p, i) => {
    const c = i === parts.length - 1 ? left : Math.floor((cents * p) / 10000);
    left -= c;
    return c;
  });
}
/** `cents` shared by exact percents ("33.3333"), adding up to the cent: every
 *  share rounded down, then the odd cents to the largest remainders, the first
 *  of equals first. Whole numbers all the way, never a fraction in a float. */
export function sharesByPercent(cents, percents) {
  const places = Math.max(0, ...percents.map((p) => (String(p).split('.')[1] || '').length));
  const whole = percents.map((p) => { const [a, b = ''] = String(p).split('.'); return BigInt((a || '0') + b.padEnd(places, '0')); });
  const of = 100n * 10n ** BigInt(places);
  const out = whole.map((w) => { const n = BigInt(cents) * w; return { cents: Number(n / of), left: n % of }; });
  let odd = cents - out.reduce((t, x) => t + x.cents, 0);
  out.map((x, i) => [x, i]).sort(([a, i], [b, j]) => (a.left === b.left ? i - j : a.left < b.left ? 1 : -1)).forEach(([x]) => { if (odd > 0) { x.cents += 1; odd -= 1; } });
  return out.map((x) => x.cents);
}
const SHARE_DIMS = ['location', 'department', 'vendor', 'customer', 'project', 'item', 'employee'];
/**
 * A line split by one of Intacct's own allocations (Neil, 12/31/2026): each
 * share is a line on screen before anything is posted, and posts as the plain
 * line it is. A share sets the fields the allocation names; the rest stay the
 * line's own. Answers {draft} or {why} - never a split that is not the line's
 * amount to the cent. Fixed amounts come first, then the percents of what is
 * left, as Intacct does it.
 */
export function allocate(draft, id, allocation) {
  const at = draft.lines.findIndex((l) => l.id === id);
  const line = draft.lines[at];
  if (!line || !line.cents) return { why: 'Type the amount first, then pick the allocation.' };
  if (allocation.why) return { why: `${allocation.id} cannot be used here. ${allocation.why}.` };
  const parts = allocation.parts;
  let left = line.cents;
  const cents = parts.map((p) => {
    if (p.by !== 'amount') return 0;
    const want = parseAmount(p.value); const c = allocation.kind === 'mixed' ? Math.min(want, left) : want;
    left -= c;
    return c;
  });
  const pct = parts.map((p, i) => [p, i]).filter(([p]) => p.by === 'percent');
  if (pct.length) sharesByPercent(left, pct.map(([p]) => p.value)).forEach((c, k) => { cents[pct[k][1]] = c; });
  if (cents.reduce((t, c) => t + c, 0) !== line.cents) return { why: `${allocation.id} is for ${money(parts.reduce((t, p) => t + parseAmount(p.value), 0))}, and this line is ${money(line.cents)}.` };
  const rows = parts.map((p, i) => ({ ...line, ...Object.fromEntries(SHARE_DIMS.filter((k) => p[k]).map((k) => [k, p[k]])), cents: cents[i], allocation: allocation.id })).filter((l) => l.cents)
    .map((l, i) => (i ? { ...l, id: newId(), record: '', removed: false } : l));
  return { draft: { ...draft, lines: [...draft.lines.slice(0, at), ...rows, ...draft.lines.slice(at + 1)] }, count: rows.length };
}
/** A line split by location: the first part stays on the line itself, the rest are new lines under it. */
export function splitLine(draft, id, parts) {
  const at = draft.lines.findIndex((l) => l.id === id);
  if (at < 0) return draft;
  const line = draft.lines[at];
  const cents = shares(line.cents, parts.map((p) => p.percent));
  const rows = parts.map((p, i) => ({ ...line, ...(i ? { id: newId(), record: '', removed: false } : {}), location: p.location, cents: cents[i] }));
  return { ...draft, lines: [...draft.lines.slice(0, at), ...rows, ...draft.lines.slice(at + 1)] };
}

// ── What changed ────────────────────────────────────────────────────────────
export function changedKeys(line, was) {
  if (!was) return new Set();
  const out = new Set(['memo', ...CODE_KEYS].filter((k) => line[k] !== was[k]));
  if (signed(line) !== signed(was)) { if (line.side > 0 || was.side > 0) out.add('debit'); if (line.side < 0 || was.side < 0) out.add('credit'); }
  return out;
}
export function summary(base, draft) {
  if (base.header.journal !== undefined) {                 // a new entry: what is on it, not what changed
    const count = live(draft).length;
    const head = ['reference', 'description', 'date', 'journal'].some((k) => draft.header[k] !== base.header[k]);
    return { any: count > 0 || head, words: `${count || 'No'} ${count === 1 ? 'line' : 'lines'}` };
  }
  const was = new Map(base.lines.map((l) => [l.record, l]));
  let fields = Object.keys(HEAD_LABEL).filter((k) => draft.header[k] !== base.header[k]).length;
  let added = 0; let removed = 0;
  for (const l of draft.lines) {
    const b = was.get(l.record);
    if (!b) added += 1;
    else if (l.removed) removed += 1;
    else { const c = changedKeys(l, b); fields += c.size - (c.has('debit') && c.has('credit') ? 1 : 0); }
  }
  const n = (c, one) => (c ? `${c} ${one}${c === 1 ? '' : 's'}` : '');
  return { any: !!(fields || added || removed), words: [fields && `${n(fields, 'field')} changed`, added && `${n(added, 'line')} added`, removed && `${n(removed, 'line')} removed`].filter(Boolean).join(', ') };
}

// ── The checks, as you type ─────────────────────────────────────────────────
/** The legal entity a location rolls up to (backend legal_entities.main_of); '' = cannot be told. */
export function entityOf(code, parents = {}) {
  const main = (c) => c.endsWith('000') && !/^H/i.test(c);
  if (!code) return '';
  if (main(code)) return code;
  const seen = new Set();
  for (let at = code; at && !seen.has(at);) {
    seen.add(at);
    if (at !== code && main(at)) return at;
    at = parents[at] || (/^\d+-\d+/.test(at) ? at.split('-')[0] : '');
  }
  return '';
}
const nets = (lines, parents) => {
  const out = new Map(); let unknown = false;
  for (const l of lines) { const e = entityOf(l.location, parents); if (e) out.set(e, (out.get(e) || 0) + signed(l)); else unknown = true; }
  return { out, unknown };
};

/** Which entity the others owe or are owed by (backend entry_edit.source_entity):
 *  the person's pick, else the one Intacct used, the one the entry was in, or a
 *  new entry's first line. {source, choices}; no choices = every entity balances. */
export function sourceOf({ base, draft, card, parents, ownSource = '' }) {
  const rows = live(draft);
  const { out, unknown } = nets(rows, parents);
  if (card || unknown || needed(draft, card) || ![...out.values()].some(Boolean)) return { source: '', choices: [] };
  const choices = [...out.keys()].sort();
  const was = nets(base.lines, parents);
  const rule = ownSource ? (out.has(ownSource) ? ownSource : entityOf(rows[0].location, parents))
    : was.out.size === 1 && !was.unknown ? [...was.out.keys()][0] : base.header.journal !== undefined ? entityOf(rows[0].location, parents) : '';
  return { source: draft.header.source || rule, choices };
}
/** The lines Intacct will add: one pair for each line outside the source entity
 *  (backend ama_review.pair_problems checks exactly these after the post). */
export function pairsOf(draft, source, parents, due = {}) {
  // Intacct posts each side on the OTHER company's own account: due to 12000 is 21503, Greens Global (AP). Every one of
  // our lines since 09/09/2024 is so (12/30/2026), and what it put there is read back after the post.
  const at = (side, partner) => due[partner]?.[side < 0 ? 'to' : 'from'] || {};
  const word = (side) => (side < 0 ? 'to' : 'from');
  return !source ? [] : live(draft).filter((l) => l.cents && entityOf(l.location, parents) !== source).flatMap((l) => [
    { key: `${l.id}a`, location: l.location, side: -l.side, cents: l.cents, ...at(-l.side, source), memo: `Inter-entity due ${word(-l.side)}: ${source}` },
    { key: `${l.id}b`, location: source, side: l.side, cents: l.cents, ...at(l.side, entityOf(l.location, parents)), memo: `Inter-entity due ${word(l.side)}: ${entityOf(l.location, parents)}` }]);
}

/** {state: closed | open | unknown, text} (backend entry_edit.period): `open`
 *  only when every entity on the entry has answered - never assumed. */
export function periodOf({ date, lines, closedThrough = '', opens = {}, parents = {}, fmtDate = (d) => d }) {
  if (closedThrough && date && date <= closedThrough) return { state: 'closed', text: `Books are closed through ${fmtDate(closedThrough)}` };
  const ents = [...new Set(lines.filter((l) => l.location).map((l) => entityOf(l.location, parents)))].sort();
  const shut = ents.filter((e) => opens[e] && date && date < opens[e]);
  if (shut.length) return { state: 'closed', text: `Closed period: the books for ${shut.map((e) => `entity ${e} are closed before ${fmtDate(opens[e])}`).join(' and for ')}` };
  if (date && ((ents.length && ents.every((e) => e && e in opens)) || closedThrough)) return { state: 'open', text: 'Period open' };
  return { state: 'unknown', text: 'Intacct did not say whether this period is closed' };
}

/** [{key, ok, text, lines, warn}] in reading order. `ok` false = it cannot be posted yet. */
export function liveChecks({ base, draft, card, parents, locks, closedThrough, opens, unusual = {}, booksOn = true, across = false, fmtDate = (d) => d }) {
  const out = [];
  const no = new Map(draft.lines.map((l, i) => [l.id, i + 1]));
  const rows = live(draft);
  const owed = needed(draft, card);
  const s = sides(draft);
  const fresh = base.header.journal !== undefined;
  if (fresh) {
    const gaps = [!draft.header.journal && 'a journal', !draft.header.date && 'a posting date', !draft.header.description.trim() && 'a description', rows.length < 2 && 'at least two lines'].filter(Boolean);
    if (!rows.length && !draft.header.description.trim()) return out;      // nobody has typed anything yet: nothing is wrong
    if (gaps.length) out.push({ key: 'head', ok: false, text: `Needs ${gaps.length > 1 ? `${gaps.slice(0, -1).join(', ')} and ${gaps[gaps.length - 1]}` : gaps[0]}` });
    if (!rows.length) return out;
  }
  if (card) out.push(owed ? { key: 'balance', ok: false, text: `${money(owed)} ${(owed > 0) === (card.total >= 0) ? 'under' : 'over'} the bank's charge of ${money(card.total)}` } : { key: 'balance', ok: true, text: `Adds up to the bank's charge, ${money(card.total)}` });
  else out.push(owed ? { key: 'balance', ok: false, text: `Out of balance by ${money(owed)}` } : { key: 'balance', ok: true, text: `In balance, ${money(s.debit)}` });
  if (!card && !owed) {
    const { out: now, unknown } = nets(rows, parents);
    const off = [...now].filter(([, v]) => v).sort();
    const was = nets(base.lines, parents);
    if (off.length && !unknown) {
      if (fresh || across || draft.header.source || (was.out.size === 1 && !was.unknown)) out.push({ key: 'entity', ok: true, warn: true, text: `Moves money between entities: Intacct adds the lines that balance ${off.map(([e]) => e).join(' and ')}` });
      else out.push({ key: 'entity', ok: false, text: `${off.map(([e, v]) => `Entity ${e} is ${money(v)} out`).join(', ')}. Change the lines, or pick the Source Entity` });
    } else if (unknown && across) out.push({ key: 'entity', ok: false, text: 'Nexus cannot tell which entity a location belongs to, so it cannot ask Intacct to balance the entities again' });
    else if (now.size > 1) out.push({ key: 'entity', ok: true, text: 'Each entity balances' });
  }
  const touched = rows.filter((l) => !l.record || changedKeys(l, base.lines.find((b) => b.record === l.record)).size);
  const gaps = touched.filter((l) => !l.account || !l.cents || !l.location);
  out.push(gaps.length ? {
    key: 'complete', ok: false, lines: gaps.map((l) => l.id),
    text: gaps.length === 1 ? `Line ${no.get(gaps[0].id)} needs ${[!gaps[0].account && 'an account', !gaps[0].cents && 'an amount', !gaps[0].location && 'a location'].filter(Boolean).join(' and ')}` : `Lines ${gaps.map((l) => no.get(l.id)).join(', ')} are not complete`,
  } : { key: 'complete', ok: true, text: 'Every line complete' });
  const period = periodOf({ date: draft.header.date, lines: rows, closedThrough, opens, parents, fmtDate });
  out.push({ key: 'period', ok: period.state !== 'closed', warn: period.state === 'unknown', text: period.text });
  const back = fresh && draft.header.reverse;
  if (back) {
    // The server's own words when it refuses are longer (entry_edit.reverse_problems); the rule is the same.
    const { out: now, unknown } = nets(rows, parents);
    if (back <= draft.header.date) out.push({ key: 'reverse', ok: false, text: 'The reversal date has to be after the posting date' });
    else if (unknown || [...now].some(([, v]) => v)) { if (!owed) out.push({ key: 'reverse', ok: false, text: 'An entry that crosses entities cannot carry a reversal date from Nexus yet. Take it off, or set it in Intacct' }); }
    else out.push({ key: 'reverse', ok: true, text: `Reverses ${fmtDate(back)}` });
  }
  const held = Object.keys(locks || {}).length;
  if (!fresh) out.push({ key: 'reconciled', ok: true, text: held ? `${held} ${held === 1 ? 'line stays' : 'lines stay'} as ${held === 1 ? 'it is' : 'they are'} (reconciled or the bank's)` : 'Nothing reconciled' });
  const odd = rows.filter((l) => unusual[l.id] && !l.ok);
  if (!booksOn) {
    const was = new Map(base.lines.map((l) => [l.record, l]));
    const off = draft.header.date !== base.header.date || (card && draft.header.description !== base.header.description)
      || draft.lines.some((l) => { const b = was.get(l.record); return !b || l.removed || signed(l) !== signed(b) || ['memo', ...CODE_KEYS].some((k) => b[k] && !l[k]); });
    if (off) out.push({ key: 'off', ok: false, text: 'Posting new lines, amounts, dates and emptied fields is off until it is tested in Intacct. Your draft is kept' });
  }
  // One you changed waits for your word on it; one you never touched is only pointed out.
  if (odd.length) out.push({ key: 'unusual', ok: !odd.some((l) => touched.includes(l)), warn: true, text: `${odd.length} unusual`, lines: odd.map((l) => l.id) });
  return out;
}

/** The one line for the vendor's own past, or '' when it says nothing. `h` = GET /habits. */
export const isUnusual = (h, line) => !!(h?.usual && line.account && line.account !== h.usual.account);

// ── Rows pasted from a spreadsheet ──────────────────────────────────────────
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9?]+/g, ' ').trim();
const HEADS = { account: ['account', 'gl account', 'account no', 'acct', 'gl'], debit: ['debit', 'dr', 'debits'], credit: ['credit', 'cr', 'credits'], department: ['department', 'dept'], location: ['location', 'entity', 'loc'], memo: ['memo', 'description', 'line memo'], project: ['project job', 'project', 'job', 'class'], customer: ['customer'], vendor: ['vendor', 'payee'], employee: ['employee'], item: ['item'], allocation: ['allocation'] };

/** The clipboard's text as cells, quoted cells and all; null when it is one plain value. */
export function readTable(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (!/[\t\n]/.test(src)) return null;
  const rows = [[]]; let cell = ''; let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) { if (c === '"' && src[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"' && cell === '') quoted = true;
    else if (c === '\t') { rows[rows.length - 1].push(cell.trim()); cell = ''; }
    else if (c === '\n') { rows[rows.length - 1].push(cell.trim()); cell = ''; rows.push([]); }
    else cell += c;
  }
  rows[rows.length - 1].push(cell.trim());
  return rows.filter((r) => r.some(Boolean));
}
/** Which column each pasted column is: by its heading when the first row is headings, else from the box it was pasted in. */
export function pasteColumns(rows, fromKey, order = COLUMNS.map((c) => c.key)) {
  const keyFor = (h) => Object.keys(HEADS).find((k) => HEADS[k].includes(norm(h)));
  const heads = rows[0].map(keyFor);
  if (heads.filter(Boolean).length >= 2) return { columns: heads, rows: rows.slice(1), headed: true };
  const at = Math.max(0, order.indexOf(fromKey));               // the order this person has on screen
  return { columns: rows[0].map((_, i) => order[at + i]), rows, headed: false };
}
/** A pasted word as ONE choice: its code, its whole name, or "code name"; '' when it is none or more than one. */
export function matchChoice(list, words) {
  const w = String(words || '').trim();
  if (!w) return null;
  const by = (f) => { const hits = (list || []).filter(f); return hits.length === 1 ? hits[0] : null; };
  const n = norm(w);
  return by((o) => o.id.toLowerCase() === w.toLowerCase()) || by((o) => norm(`${o.id} ${o.name}`) === n || norm(`${o.name} ${o.id}`) === n) || by((o) => norm(o.name) === n)
    || by((o) => o.id.toLowerCase() === w.split(/\s+/)[0].toLowerCase() && norm(o.name).startsWith(norm(w.split(/\s+/).slice(1).join(' ')).slice(0, 6) || '\u0000'));
}
/** The list with what was typed first: the exact code or name, then what begins with it, then the rest as they came.
 *  "Building B" must never put Building A on top because "b" is also in "building". */
export function bestFirst(list, typed) {
  const n = norm(typed);
  if (!n) return list;
  const rank = (o) => {
    const id = o.id.toLowerCase(); const name = norm(o.name);
    if (id === String(typed).trim().toLowerCase() || name === n || norm(`${o.id} ${o.name}`) === n) return 0;
    if (id.startsWith(n)) return 1;
    if (name.startsWith(n)) return 2;
    return ` ${name}`.includes(` ${n}`) ? 3 : 4;
  };
  return list.map((o, i) => [rank(o), i, o]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
}
/**
 * Pasted rows written over the draft from `rowId` down, new lines made as they
 * run out. `find(key, words)` answers a matched {id} or null. Nothing is
 * guessed: what matches no code or name is left empty and listed in `missed`.
 */
export function applyPaste(draft, { rows, columns, rowId, locked = {}, card, find }) {
  const lines = [...draft.lines]; const missed = []; let used = 0; let skipped = 0;
  let at = lines.findIndex((l) => l.id === rowId);
  if (at < 0) at = lines.length;
  for (const cells of rows) {
    while (lines[at] && (lines[at].removed || locked[lines[at].id])) { at += 1; skipped += 1; }
    let line = lines[at] || newLine(null, null, card, { cents: 0 });
    columns.forEach((key, i) => {
      const v = cells[i] ?? '';
      if (!key || (v === '' && !lines[at])) return;
      if (key === 'debit' || key === 'credit') {
        if (v === '' || v === '-') return;
        const c = parseAmount(v);
        if (c == null) missed.push({ line: at + 1, label: LABEL[key], value: v });
        else if (c) line = withAmount(line, key, c);
      } else if (key === 'memo') line = { ...line, memo: v.slice(0, 1000) };
      else if (key === 'allocation') { if (v) missed.push({ line: at + 1, label: LABEL[key], value: v }); }   // picked on the line, where its shares show
      else if (v === '') line = { ...line, [key]: '' };
      else {
        const hit = find(key, v);
        if (hit) line = { ...line, [key]: hit.id };
        else { line = { ...line, [key]: '' }; missed.push({ line: at + 1, label: LABEL[key], value: v }); }
      }
    });
    lines[at] = line; at += 1; used += 1;
  }
  return { draft: { ...draft, lines }, missed, used, skipped };
}
