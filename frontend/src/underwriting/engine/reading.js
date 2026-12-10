// A PACKAGE READING, on the browser's side (Neil, 12/09/2026). The server's
// gate is backend/underwriting_reading.py `clean`; this file is what the deal
// does with a reading once a person is looking at it:
//
//   reviewOf      what was read beside what the deal holds now, row by row
//   defaultPicks  what starts ticked (never something that would silently
//                 overwrite a name or a place the person already typed)
//   applyReading  the model with the ticked figures put in - a NEW model,
//                 handed to the deal's own update so Undo brings back the old
//   dealPatchOf   the deal's own fields (name, place, where it came from)
//   competitorsOf the package's competitors, shaped for mergeCompetitors
//
// The seller's numbers go where the model keeps what was PRESENTED (the
// trailing figures, the broker's NOI, occupancy) and into the unit mix that
// exists today. The seller's income and expense LINES are never put into our
// own expenses: they stay with the package, to be read beside ours.
//
// A reading of OUR OWN (`READERS[source].ours`: Operations' units, twelve
// months from our books) goes to the same places under the same rules - the
// books' lines are never put into our expenses either - and is never worded
// as the seller's: `readerOf` has the words for each.
import { uid } from './defaults';

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// `to`: where a kept figure goes. 'deal' = the deal's own row, 'check' = it
// goes nowhere - it is there to check the rest against.
export const FACT_DEFS = [
  { key: 'name', label: 'Property Name', fmt: 'text', group: 'property', to: 'deal', field: 'name' },
  { key: 'address', label: 'Address', fmt: 'text', group: 'property', to: 'deal', field: 'address' },
  { key: 'city', label: 'City', fmt: 'text', group: 'property', to: 'deal', field: 'city' },
  { key: 'state', label: 'State', fmt: 'text', group: 'property', to: 'deal', field: 'state' },
  { key: 'broker', label: 'Broker', fmt: 'text', group: 'property', to: 'deal', field: 'source' },
  { key: 'seller', label: 'Seller', fmt: 'text', group: 'property', to: 'check' },
  { key: 'price', label: 'Asking Price', fmt: 'money', group: 'property', to: 'purchase', field: 'price' },
  { key: 't12Revenue', label: 'Trailing Revenue', fmt: 'money', group: 'presented', to: 'inPlace', field: 't12Revenue' },
  { key: 't12Expenses', label: 'Trailing Expenses', fmt: 'money', group: 'presented', to: 'inPlace', field: 't12Expenses' },
  { key: 'brokerNoi', label: 'NOI as Presented', fmt: 'money', group: 'presented', to: 'inPlace', field: 'brokerNoi' },
  { key: 'physicalOccPct', label: 'Physical Occupancy', fmt: 'pct', group: 'presented', to: 'inPlace', field: 'physicalOccPct' },
  { key: 'economicOccPct', label: 'Economic Occupancy', fmt: 'pct', group: 'presented', to: 'inPlace', field: 'economicOccPct' },
  { key: 'currentTax', label: 'Current Property Tax', fmt: 'money', group: 'presented', to: 'tax', field: 'currentTax' },
  { key: 'yearBuilt', label: 'Year Built', fmt: 'year', group: 'presented', to: 'inPlace', field: 'yearBuilt' },
  { key: 'acres', label: 'Acres', fmt: 'num', group: 'presented', to: 'inPlace', field: 'acres' },
  { key: 'nrsf', label: 'Rentable Square Feet', fmt: 'int', group: 'presented', to: 'check' },
  { key: 'unitCount', label: 'Units', fmt: 'int', group: 'presented', to: 'check' },
];
const DEF = Object.fromEntries(FACT_DEFS.map((d) => [d.key, d]));

export const READERS = {
  rules: { label: 'Read by Rules', words: 'Read by rules in this browser - no AI. Check each figure against the file.' },
  assistant: { label: 'Read by an Assistant', words: 'Read by an AI assistant and filed through the Nexus MCP. Check each figure against the file.' },
  nexus_ai: { label: 'Read by Nexus AI', words: 'Read by Nexus AI. Check each figure against the file.' },
  // One of OUR OWN facilities (backend/underwriting_own.py): nobody read a file - the server
  // added up what Operations holds. `ours` changes the words a seller's package would carry.
  operations: { label: 'Brought In From Operations', ours: true,
    words: 'The units and rents Operations held for this facility then - by size and type, never a tenant. Tick what the deal should start from.',
    from: 'Operations', sender: 'Operations', column: 'In Operations', came: 'it is what Operations held',
    noFile: 'No file was uploaded: this is what Operations held for the facility when it was brought in.',
    factsTitle: 'The Property as Operations Holds It',
    factsHint: 'Our own figures, as they stand today. They go where the model keeps what is in place now; what we underwrite from here is still ours to set.',
    linesTitle: 'Income and Expense Lines From Operations',
    linesHint: 'Kept with this reading to read beside our underwriting. They are what Operations held, not what we assume, so they are never put into our expenses.' },
  // The deal's last twelve whole months from OUR OWN ledger (backend/underwriting_books.py):
  // nobody read a file - the server added up the entity's Intacct accounts. Ours, like Operations'.
  books: { label: 'Read From the Books', ours: true,
    words: 'Twelve months from our own books in Intacct, as they stood then - one line an account, nothing estimated. Tick what the deal should start from.',
    from: 'our books', sender: 'Our Books', column: 'In Our Books', came: 'it is twelve months from our own books',
    noFile: 'No file was uploaded: this is twelve months from our own books as they stood when it was brought in.',
    factsTitle: 'The Property as Our Books Show It',
    factsHint: 'Our own figures, from our books as they stood then. They go where the model keeps the trailing twelve months; what we underwrite from here is still ours to set.',
    linesTitle: 'Income and Expenses From Our Books',
    linesHint: 'One line an account, kept with this reading to read beside our underwriting. They are what posted over those twelve months, not what we assume, so they are never put into our expenses.' },
};

// What a package somebody SENT says where a reading of ours (`ours`) says something else.
const SENT_WORDS = {
  from: 'the package', column: 'In the Package',
  factsTitle: 'The Property and What the Seller Presents',
  factsHint: "The seller's figures go where the model keeps what was presented. They sit beside our underwriting; they never replace it.",
  linesTitle: "The Seller's Income and Expense Lines",
  linesHint: "Kept with the package to read beside ours. They are the seller's, so they are never put into our expenses.",
};

/** The reader of a reading with every word its source changes: a package somebody sent, Operations, or our own books. */
export const readerOf = (source) => ({ ...SENT_WORDS, ...(READERS[source] || READERS.rules) });

/** The one of OUR OWN sources behind a package (Operations, the books), or null for a package somebody sent. */
export function ourReaderOf(pkg) {
  const r = arr(pkg?.readings).find((x) => READERS[x.source]?.ours);
  return r ? READERS[r.source] : null;
}

export function normalizeReading(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    summary: str(r.summary), files: arr(r.files).map(str).filter(Boolean),
    facts: arr(r.facts).filter((f) => f && DEF[f.key] && f.value !== '' && f.value !== null && f.value !== undefined),
    units: arr(r.units).filter((u) => u && str(u.label).trim() && u.count > 0),
    income: arr(r.income).filter((x) => x && str(x.label).trim() && isNum(x.amount)),
    expenses: arr(r.expenses).filter((x) => x && str(x.label).trim() && isNum(x.amount)),
    competitors: arr(r.competitors).filter((c) => c && str(c.name).trim()),
    notes: arr(r.notes).filter((n) => n && str(n.text).trim()),
  };
}

export const isEmptyReading = (r) => !['facts', 'units', 'income', 'expenses', 'competitors', 'notes'].some((k) => arr(r?.[k]).length);

const many = (n, one, plural = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : plural}`;
const listed = (parts) => (parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);

/** "14 figures, 12 unit types, 31 income and expense lines and 2 notes". */
export function readingWords(raw) {
  const r = normalizeReading(raw);
  const lines = r.income.length + r.expenses.length;
  const parts = [
    r.facts.length ? many(r.facts.length, 'figure') : '', r.units.length ? many(r.units.length, 'unit type') : '',
    lines ? many(lines, 'income and expense line') : '', r.competitors.length ? many(r.competitors.length, 'competitor') : '',
    r.notes.length ? many(r.notes.length, 'note') : '',
  ].filter(Boolean);
  return parts.length ? listed(parts) : 'nothing it could use';
}

const sum = (rows, f) => rows.reduce((s, x) => s + (f(x) || 0), 0);
const same = (a, b) => (isNum(a) && isNum(b) ? Math.abs(a - b) <= Math.max(0.005, Math.abs(b) * 0.0005) : str(a).trim().toLowerCase() === str(b).trim().toLowerCase());

/** The storage component a unit mix goes into: the first one that is made of units. */
export const unitsComponent = (model) => arr(model?.components).find((c) => c.mode === 'units') || null;

function oursOf(def, { deal, model }) {
  if (def.to === 'deal') return str(deal?.[def.field]);
  if (def.to === 'purchase') return model?.purchase?.[def.field] || null;
  if (def.to === 'tax') return model?.tax?.[def.field] || null;
  if (def.to === 'inPlace') {
    const v = model?.inPlace?.[def.field];
    if (def.field === 'yearBuilt') return v ? Number(v) || null : null;
    return v === 0 || v === '' || v === undefined ? null : v;
  }
  const units = arr(unitsComponent(model)?.units).filter((u) => !u.phaseId);
  if (def.key === 'unitCount') return sum(units, (u) => u.count) || null;
  if (def.key === 'nrsf') return sum(units, (u) => u.count * u.sf) || null;
  return null;
}

/**
 * What was read beside what the deal holds now. Every row has an `id` a pick
 * is kept under; `placed` = keeping it changes something in the deal.
 */
export function reviewOf(raw, ctx) {
  const r = normalizeReading(raw);
  const fact = (f) => {
    const def = DEF[f.key];
    const ours = oursOf(def, ctx);
    return {
      id: `f:${f.key}`, key: f.key, label: def.label, fmt: def.fmt, group: def.group, theirs: f.value, ours,
      same: ours !== null && ours !== '' && same(def.fmt === 'text' ? f.value : Number(f.value), ours),
      placed: def.to !== 'check', toDeal: def.to === 'deal', source: str(f.source), quote: str(f.quote),
    };
  };
  const facts = FACT_DEFS.map((d) => r.facts.find((f) => f.key === d.key)).filter(Boolean).map(fact);
  const comp = unitsComponent(ctx.model);
  const existing = arr(comp?.units).filter((u) => !u.phaseId);
  const theirs = { types: r.units.length, units: sum(r.units, (u) => u.count), sf: sum(r.units, (u) => u.count * (u.sf || 0)), occupied: r.units.some((u) => isNum(u.occupied)) ? sum(r.units, (u) => u.occupied) : null };
  const names = new Set(arr(ctx.market?.competitors).map((c) => str(c.name).trim().toLowerCase()));
  return {
    reading: r,
    property: facts.filter((f) => f.group === 'property'),
    presented: facts.filter((f) => f.group === 'presented'),
    units: {
      rows: r.units, theirs, component: comp ? comp.name : '',
      ours: { types: existing.length, units: sum(existing, (u) => u.count), sf: sum(existing, (u) => u.count * u.sf) },
      phaseUnits: arr(comp?.units).filter((u) => u.phaseId).length,
    },
    competitors: r.competitors.map((c, i) => ({ id: `c:${i}`, ...c, known: names.has(str(c.name).trim().toLowerCase()) })),
    lines: {
      income: r.income, expenses: r.expenses,
      incomeTotal: r.income.length ? sum(r.income, (x) => x.amount) : null, expenseTotal: r.expenses.length ? sum(r.expenses, (x) => x.amount) : null,
    },
    notes: r.notes.map((n, i) => ({ id: `n:${i}`, ...n })),
  };
}

/** What starts ticked. A name or a place the person already has is never ticked to be replaced. */
export function defaultPicks(review) {
  const picks = {};
  for (const f of [...review.property, ...review.presented]) {
    if (!f.placed || f.same) continue;
    // What a person typed - the deal's own name and place, and OUR price - is never ticked to be
    // replaced; the seller's own figures (what the model keeps as presented) are.
    picks[f.id] = f.toDeal || f.key === 'price' ? !f.ours : true;
  }
  // A unit mix the deal already holds (the same types, units and square feet) is not ticked to go in again.
  const { theirs, ours } = review.units;
  if (review.units.rows.length && review.units.component) picks.units = !(theirs.types === ours.types && theirs.units === ours.units && theirs.sf === ours.sf);
  for (const c of review.competitors) picks[c.id] = true;
  for (const n of review.notes) picks[n.id] = true;
  return picks;
}

export const pickCount = (picks) => Object.values(picks || {}).filter(Boolean).length;

/** The model with the ticked figures in it. A new object; the one handed in is not touched. */
export function applyReading(model, raw, picks, { from = 'the package' } = {}) {
  const r = normalizeReading(raw);
  const m = JSON.parse(JSON.stringify(model));
  for (const f of r.facts) {
    const def = DEF[f.key];
    if (!picks[`f:${f.key}`] || def.to === 'check' || def.to === 'deal') continue;
    const value = def.field === 'yearBuilt' ? String(Math.round(Number(f.value))) : Number(f.value);
    if (def.field !== 'yearBuilt' && !Number.isFinite(value)) continue;
    m[def.to] = { ...(m[def.to] || {}), [def.field]: value };
  }
  const comp = unitsComponent(m);
  if (picks.units && r.units.length && comp) {
    // The package describes what is there today; anything a phase builds stays as it was.
    comp.units = [
      ...r.units.map((u) => ({
        id: uid('u'), label: str(u.label).trim(), count: Math.round(u.count), sf: u.sf || 0, occupied: isNum(u.occupied) ? u.occupied : null,
        inPlaceRate: isNum(u.rate) && u.rate > 0 ? u.rate : null, streetRate: u.streetRate || u.rate || 0, phaseId: '',
      })),
      ...arr(comp.units).filter((u) => u.phaseId),
    ];
  }
  const notes = r.notes.filter((_, i) => picks[`n:${i}`]);
  if (notes.length) m.checklist = [...arr(m.checklist), ...notes.map((n) => ({ id: uid('q'), text: `From ${from}: ${str(n.text).trim()}`, done: false }))];
  return m;
}

/** The deal's own fields a kept reading changes, or null when it changes none. */
export function dealPatchOf(raw, picks) {
  const r = normalizeReading(raw);
  const patch = {};
  for (const f of r.facts) {
    const def = DEF[f.key];
    if (def.to === 'deal' && picks[`f:${f.key}`]) patch[def.field] = str(f.value).trim();
  }
  return Object.keys(patch).length ? patch : null;
}

/** The ticked competitors as one survey each, dated today, for engine/market.js mergeCompetitors. */
export function competitorsOf(raw, picks, today, packageName = '') {
  const r = normalizeReading(raw);
  return r.competitors.filter((_, i) => picks[`c:${i}`]).map((c) => ({
    name: str(c.name).trim(), address: str(c.address), operator: str(c.operator), distanceMiles: c.distanceMiles ?? null,
    nrsf: c.nrsf ?? null, yearBuilt: c.yearBuilt ?? null, status: 'open',
    surveys: [{ date: today, source: packageName ? `Package: ${packageName}`.slice(0, 80) : 'A Package Received', occupancyPct: c.occupancyPct ?? null, promo: str(c.special), rates: arr(c.rates) }],
  }));
}

/** What a person kept, for the record (POST /underwriting/readings/{id}/decide). Keys and counts, never the figures. */
export function keptOf(raw, picks) {
  const r = normalizeReading(raw);
  return {
    facts: r.facts.filter((f) => picks[`f:${f.key}`] && DEF[f.key].to !== 'check').map((f) => f.key),
    units: !!picks.units && r.units.length > 0,
    competitors: r.competitors.filter((_, i) => picks[`c:${i}`]).length,
    notes: r.notes.filter((_, i) => picks[`n:${i}`]).length,
  };
}

/** "9 figures, the unit mix, 2 competitors and 1 open question". */
export function keptWords(kept) {
  const k = kept || {};
  const parts = [
    arr(k.facts).length ? many(arr(k.facts).length, 'figure') : '', k.units ? 'the unit mix' : '',
    k.competitors ? many(k.competitors, 'competitor') : '', k.notes ? many(k.notes, 'open question') : '',
  ].filter(Boolean);
  return parts.length ? listed(parts) : 'nothing';
}

/** What the deal starts with when a deal is started from a package: the boxes of New Deal. */
export function startOf(raw) {
  const r = normalizeReading(raw);
  const v = (k) => r.facts.find((f) => f.key === k)?.value;
  return { name: str(v('name')), address: str(v('address')), city: str(v('city')), state: str(v('state')).toUpperCase().slice(0, 2), source: str(v('broker')), price: Number(v('price')) || null };
}

/**
 * Several files read by rules, as ONE reading. A figure found twice keeps the
 * first one found; the unit mix comes from ONE file (a rent roll beats a unit
 * mix table - adding two files' units together would count them twice), and
 * so do the income and expense lines.
 */
export function combineReadings(parts, fileNames = []) {
  const out = { summary: '', files: fileNames.slice(0, 30), facts: [], units: [], income: [], expenses: [], competitors: [], notes: [] };
  const seen = new Set();
  let unitRank = 0; let lineCount = 0;
  for (const p of arr(parts)) {
    if (!p) continue;
    for (const f of arr(p.facts)) { if (!seen.has(f.key)) { seen.add(f.key); out.facts.push(f); } }
    const rank = arr(p.units).length ? (p.unitRank || 1) : 0;
    if (rank > unitRank || (rank === unitRank && arr(p.units).length > out.units.length)) { unitRank = rank; out.units = arr(p.units); }
    const lines = arr(p.income).length + arr(p.expenses).length;
    if (lines > lineCount) { lineCount = lines; out.income = arr(p.income); out.expenses = arr(p.expenses); }
    out.competitors.push(...arr(p.competitors));
    out.notes.push(...arr(p.notes));
  }
  const n = out.files.length;
  out.summary = isEmptyReading(out) ? '' : `Read by rules from ${n === 1 ? out.files[0] : `${n} files`}: ${readingWords(out)}.`;
  return out;
}
