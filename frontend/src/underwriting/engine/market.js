// The market study: who a deal competes with, what they charge and how that
// moved, what is being built nearby, and how much storage the trade area
// already has a person. It belongs to the DEAL, not a scenario - the
// competitors are the same whatever strategy is tried - and it is saved by
// itself (useDeal's market save, PUT /underwriting/deals/{id}/market).
//
// A competitor carries dated SURVEYS; a survey is the rates seen that day for
// the sizes the study tracks. Rows are only ever added to, so the newest
// survey is "the market" and the ones before it are how it moved.
//
// SALES are the other half: recent sales of comparable properties, each with
// what it sold for and how big it is. They hold our price and our exit cap
// rate against what buyers have actually paid nearby.
//
// Everything here is plain arithmetic over what a person recorded - no AI,
// no outside data. `marketFigures` is what the Market tab, the rail, the
// rules and the package all read; never work a market figure out anywhere else.
import { uid } from './defaults.js';

export const MARKET_VERSION = 1;

export const COMP_STATUSES = [
  { key: 'open', label: 'Open' },
  { key: 'construction', label: 'Under Construction' },
  { key: 'planned', label: 'Planned' },
  { key: 'closed', label: 'Closed' },
];
export const compStatus = (key) => COMP_STATUSES.find((s) => s.key === key) || COMP_STATUSES[0];
export const SURVEY_SOURCES = ['Website', 'Phone Call', 'Visit', 'Broker', 'Rate Service', 'Operations', 'Pasted Text', 'Other'];
/** The most comparable sales a study keeps. */
export const MAX_SALES = 60;

const str = (v, d = '') => (typeof v === 'string' ? v : d);
// A typed line, bounded. Only the front is trimmed: the study is put through here on every
// keystroke, and trimming the end would take the space between two words as it is typed.
const typed = (v, max) => str(v).trimStart().slice(0, max);
const arr = (v) => (Array.isArray(v) ? v : []);
/** A number or null - a blank box is "not known", never zero. */
const nn = (v, { min = -Infinity, max = Infinity } = {}) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const isoDay = (v) => (/^\d{4}-\d{2}-\d{2}/.test(str(v)) ? str(v).slice(0, 10) : '');
export const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
/** Whole months from one day to a later one: 03/15 to 09/14 is five, to 09/15 is six. */
const monthsBetween = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7)) - (b.slice(8, 10) < a.slice(8, 10) ? 1 : 0);
/** The same day of the month `n` months on, as a day to compare with (02-31 sorts after every day of February). */
const monthsAfter = (iso, n) => {
  const m = Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1 + n;
  return `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}-${iso.slice(8, 10)}`;
};

/** "10 x 10 Drive-Up" and "10x10 drive up" are the same size. */
export const normLabel = (label) => str(label).toLowerCase().replace(/×/g, 'x').replace(/[^a-z0-9]/g, '');
const lineKey = (label, sf) => `${normLabel(label)}|${sf ? Math.round(sf) : ''}`;

export function rateLine(l = {}) {
  return { id: str(l.id) || uid('ml'), label: str(l.label), sf: Math.max(0, nn(l.sf) ?? 0), unitId: str(l.unitId) };
}
export function survey(s = {}) {
  const rates = {};
  if (s.rates && typeof s.rates === 'object' && !Array.isArray(s.rates)) {
    for (const [k, v] of Object.entries(s.rates)) { const n = nn(v, { min: 0 }); if (n !== null && n > 0) rates[k] = n; }
  }
  return {
    id: str(s.id) || uid('ms'), date: isoDay(s.date) || todayIso(), source: str(s.source) || 'Website',
    occupancyPct: nn(s.occupancyPct, { min: 0, max: 100 }), promo: str(s.promo), rates,
  };
}
export function competitor(c = {}) {
  return {
    id: str(c.id) || uid('mc'), name: str(c.name), operator: str(c.operator), address: str(c.address),
    distanceMiles: nn(c.distanceMiles, { min: 0 }), nrsf: nn(c.nrsf, { min: 0 }), units: nn(c.units, { min: 0 }),
    yearBuilt: nn(c.yearBuilt, { min: 1800, max: 2200 }), website: str(c.website),
    status: compStatus(c.status).key, opensOn: isoDay(c.opensOn), notes: str(c.notes), opsId: str(c.opsId),
    surveys: arr(c.surveys).map(survey).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),   // newest first
  };
}
/** One comparable sale. A blank box is "not known"; only the name and what it sold for are ever needed. */
export function sale(s = {}) {
  const year = nn(s.yearBuilt, { min: 0, max: 9999 });       // typed a digit at a time, so "2" and "20" must stand on the way to 2004
  return {
    id: str(s.id) || uid('mx'), name: typed(s.name, 120), place: typed(s.place, 160), miles: nn(s.miles, { min: 0 }),
    soldOn: isoDay(s.soldOn), price: nn(s.price, { min: 0 }), nrsf: nn(s.nrsf, { min: 0 }), units: nn(s.units, { min: 0 }),
    capRatePct: nn(s.capRatePct, { min: 0, max: 100 }), occupancyPct: nn(s.occupancyPct, { min: 0, max: 100 }),
    yearBuilt: year === null ? null : Math.round(year),
    buyer: typed(s.buyer, 80), seller: typed(s.seller, 80), source: typed(s.source, 120), notes: typed(s.notes, 1000),
  };
}
export function normalizeMarket(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const a = r.area && typeof r.area === 'object' ? r.area : {};
  return {
    v: MARKET_VERSION,
    area: {
      radiusMiles: nn(a.radiusMiles, { min: 0 }) ?? 3, population: nn(a.population, { min: 0 }), households: nn(a.households, { min: 0 }),
      medianIncome: nn(a.medianIncome, { min: 0 }), growthPct: nn(a.growthPct), source: str(a.source),
      // What the study flags. Ours to tune, like the rules a deal is judged by.
      fullSfPerPerson: nn(a.fullSfPerPerson, { min: 0 }) ?? 9, rentGapWarnPct: nn(a.rentGapWarnPct, { min: 0 }) ?? 10,
      staleDays: nn(a.staleDays, { min: 1 }) ?? 90, priceOverCompsPct: nn(a.priceOverCompsPct, { min: 0 }) ?? 10,
    },
    lines: arr(r.lines).map(rateLine),
    competitors: arr(r.competitors).map(competitor),
    sales: arr(r.sales).slice(0, MAX_SALES).map(sale),
    notes: str(r.notes),
  };
}
export const emptyMarket = () => normalizeMarket({});
export const hasMarket = (mk) => !!mk && (mk.competitors.length > 0 || mk.area.population !== null || mk.lines.length > 0 || mk.sales?.length > 0);

// ── Our side: the unit types of the model ──────────────────────────────────

/** Every unit type of the model that fills up (storage, parking), flat. */
export function ourUnits(model) {
  const out = [];
  for (const c of arr(model?.components)) {
    if (c.mode !== 'units') continue;
    for (const u of arr(c.units)) out.push({ ...u, componentId: c.id, componentName: c.name });
  }
  return out;
}
/**
 * What we pay a sq ft: the price over what is there today, or over what is planned when nothing
 * is there yet. The ONE rule - the engine's Price per Sq Ft (run.js `price_per_sf`) is this.
 */
export function ourPricePerSf(model) {
  let planned = 0; let existing = 0;
  for (const c of arr(model?.components)) {
    for (const u of arr(c.units)) { planned += u.count * u.sf; if (!u.phaseId) existing += u.count * u.sf; }
    for (const l of arr(c.leases)) { planned += l.sf; if (!l.phaseId) existing += l.sf; }
  }
  const price = model?.purchase?.price || 0;
  return existing > 0 ? price / existing : (planned > 0 ? price / planned : null);
}
/** The unit types a tracked size is compared with: the one it is tied to, else the ones named like it. */
export function matchUnits(line, units) {
  if (line.unitId) { const tied = units.filter((u) => u.id === line.unitId); if (tied.length) return tied; }
  const key = normLabel(line.label);
  if (!key) return [];
  return units.filter((u) => normLabel(u.label) === key && (!line.sf || !u.sf || Math.round(u.sf) === Math.round(line.sf)));
}
/** One tracked size per unit type of the model that is not tracked yet. Returns the lines to ADD. */
export function linesFromUnitMix(model, lines) {
  const have = new Set(lines.map((l) => lineKey(l.label, l.sf)));
  const tied = new Set(lines.map((l) => l.unitId).filter(Boolean));
  const add = [];
  for (const u of ourUnits(model)) {
    const key = lineKey(u.label, u.sf);
    if (!u.label.trim() || tied.has(u.id) || have.has(key)) continue;
    have.add(key);
    add.push(rateLine({ label: u.label.trim(), sf: u.sf }));
  }
  return add;
}

// ── The figures ────────────────────────────────────────────────────────────

/** A competitor's newest rate for a size, and the one from its survey before. */
export function latestRate(c, lineId) {
  let now = null;
  for (const s of c.surveys) {           // newest first
    const r = s.rates[lineId];
    if (!(r > 0)) continue;
    if (!now) now = { rate: r, date: s.date, promo: s.promo };
    else return { ...now, prev: r, prevDate: s.date };
  }
  return now;
}
const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/** How far our exit cap rate may sit under the comparable sales' average, in points, before it is flagged. */
export const CAP_UNDER_COMPS_PTS = 0.5;
/** A newest comparable sale older than this many months is flagged. */
export const SALES_STALE_MONTHS = 18;

/**
 * What the comparable sales come to, or null when there are none.
 *   rows[]     every sale, newest first, with its price a sq ft and a unit worked out
 *   psf        the average, lowest and highest price a sq ft, and how many sales give one
 *   cap        the average cap rate as typed (6.1), of the sales that carry one, and how many do
 *   ours       our price a sq ft; priceGap = ours against the average (0.06 = 6% above)
 *   ourCap     our exit cap rate as typed; capGap = ours minus the average, in points
 * An average is each sale counted once, as a broker's comp table reads - never one large sale outweighing three.
 */
function salesFigures(mk, model, today) {
  if (!mk.sales.length) return null;
  const rows = mk.sales.map((s) => ({
    ...s, name: s.name.trim(), place: s.place.trim(),
    psf: s.price > 0 && s.nrsf > 0 ? s.price / s.nrsf : null,
    perUnit: s.price > 0 && s.units > 0 ? s.price / s.units : null,
  })).sort((a, b) => (a.soldOn < b.soldOn ? 1 : a.soldOn > b.soldOn ? -1 : 0));
  const psfs = rows.map((r) => r.psf).filter((v) => v !== null);
  const caps = rows.map((r) => r.capRatePct).filter((v) => v > 0);
  const dates = rows.map((r) => r.soldOn).filter(Boolean);       // newest first, like the rows
  const newest = dates[0] || ''; const oldest = dates[dates.length - 1] || '';
  const avg = mean(psfs); const capAvg = mean(caps);
  const ours = ourPricePerSf(model);
  const ourCap = Number(model?.exit?.capRatePct);
  const priceGap = ours > 0 && avg > 0 ? ours / avg - 1 : null;
  const capGap = ourCap > 0 && capAvg !== null ? ourCap - capAvg : null;
  return {
    count: rows.length, rows,
    psf: { avg, low: psfs.length ? Math.min(...psfs) : null, high: psfs.length ? Math.max(...psfs) : null, n: psfs.length },
    cap: { avg: capAvg, n: caps.length },
    newest, oldest, ageMonths: newest ? Math.max(0, monthsBetween(newest, today)) : null,
    ours: ours > 0 ? ours : null, priceGap,
    ourCap: ourCap > 0 ? ourCap : null, capGap,
    // What is flagged, decided once: the warnings and the screen's red both read these.
    flags: {
      priceOver: priceGap !== null && priceGap * 100 > mk.area.priceOverCompsPct,
      capUnder: capGap !== null && capGap < -CAP_UNDER_COMPS_PTS - 1e-9,       // 5.9 less 6.4 is not quite -0.5 in a computer
      stale: !!newest && monthsAfter(newest, SALES_STALE_MONTHS) < today,
    },
  };
}

/**
 * Everything the study comes to, or null when there is no study.
 *   lines[]      per tracked size: ours, the competitors' average, low, high, how many, the gap, the move
 *   rentGap      our street rates against the competitors', weighted by our own units (0.06 = 6% above)
 *   supply       sq ft open, coming, ours, and sq ft a person now and with all of it
 *   occ          the competitors' average occupancy (a ratio)
 *   newest       the newest survey's day, and how old it is
 *   sales        what the comparable sales come to (salesFigures above), or null with none on file
 *   warnings[]   { text, where: 'market' }
 *   metrics      what a rule or a formula can read (null = no figure)
 */
export function marketFigures(raw, model, { today = todayIso() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const mk = raw.v === MARKET_VERSION && Array.isArray(raw.competitors) && Array.isArray(raw.sales) && raw.area ? raw : normalizeMarket(raw);
  if (!hasMarket(mk)) return null;
  const open = mk.competitors.filter((c) => c.status === 'open');
  const coming = mk.competitors.filter((c) => c.status === 'construction' || c.status === 'planned');
  const units = ourUnits(model);

  const lines = mk.lines.map((l) => {
    const obs = open.map((c) => ({ c, r: latestRate(c, l.id) })).filter((x) => x.r);
    const rates = obs.map((x) => x.r.rate);
    const both = obs.filter((x) => x.r.prev > 0);
    const mine = matchUnits(l, units);
    const n = mine.reduce((s, u) => s + u.count, 0);
    const ours = mine.length ? (n > 0 ? mine.reduce((s, u) => s + u.count * u.streetRate, 0) / n : mean(mine.map((u) => u.streetRate))) : null;
    const avg = mean(rates);
    return {
      id: l.id, label: l.label, sf: l.sf, unitId: l.unitId,
      ours: ours > 0 ? ours : null, ourCount: n, matched: mine.map((u) => u.id),
      avg, low: rates.length ? Math.min(...rates) : null, high: rates.length ? Math.max(...rates) : null, n: rates.length,
      gap: ours > 0 && avg > 0 ? ours / avg - 1 : null,
      // Same competitors, their newest rate against the one before it.
      change: both.length ? mean(both.map((x) => x.r.rate)) / mean(both.map((x) => x.r.prev)) - 1 : null,
      psf: avg > 0 && l.sf > 0 ? avg / l.sf : null,
    };
  });

  const paired = lines.filter((l) => l.gap !== null);
  const weight = paired.reduce((s, l) => s + l.ourCount, 0);
  const rentGap = !paired.length ? null
    : weight > 0 ? paired.reduce((s, l) => s + l.ourCount * l.ours, 0) / paired.reduce((s, l) => s + l.ourCount * l.avg, 0) - 1
      : mean(paired.map((l) => l.gap));

  const sfOf = (list) => list.reduce((s, c) => s + (c.nrsf || 0), 0);
  const ourExisting = units.filter((u) => !u.phaseId).reduce((s, u) => s + u.count * u.sf, 0);
  const ourNew = units.filter((u) => u.phaseId).reduce((s, u) => s + u.count * u.sf, 0);
  const openSf = sfOf(open); const comingSf = sfOf(coming);
  const pop = mk.area.population;
  const now = openSf + ourExisting; const all = now + comingSf + ourNew;
  const supply = {
    openSf, comingSf, ourExisting, ourNew, now, all,
    unsized: open.filter((c) => !c.nrsf).length + coming.filter((c) => !c.nrsf).length,
    perPersonNow: pop > 0 && now > 0 ? now / pop : null,
    perPersonAll: pop > 0 && all > 0 ? all / pop : null,
    added: now > 0 && comingSf + ourNew > 0 ? (comingSf + ourNew) / now : (now > 0 ? 0 : null),
  };

  const occs = open.map((c) => c.surveys.find((s) => s.occupancyPct !== null)?.occupancyPct).filter((v) => v !== null && v !== undefined);
  const occ = occs.length ? mean(occs) / 100 : null;
  const dates = mk.competitors.flatMap((c) => c.surveys.map((s) => s.date)).sort();
  const newest = dates.length ? dates[dates.length - 1] : '';
  const age = newest ? Math.max(0, daysBetween(newest, today)) : null;

  const warnings = [];
  const warn = (text) => warnings.push({ text, where: 'market' });
  const pctWords = (v) => `${Math.abs(v * 100).toFixed(0)}%`;
  if (rentGap !== null && rentGap * 100 > mk.area.rentGapWarnPct) {
    warn(`Street rates are ${pctWords(rentGap)} above the competitors' average on the sizes surveyed. The income here assumes tenants pay that.`);
  }
  if (supply.perPersonAll !== null && supply.perPersonAll > mk.area.fullSfPerPerson) {
    warn(`With what is open, what is coming and what this deal adds, the trade area comes to ${supply.perPersonAll.toFixed(1)} sq ft of storage a person - above the ${mk.area.fullSfPerPerson} set as full.`);
  }
  if (supply.added !== null && supply.added > 0.15 && comingSf > 0) {
    warn(`${Math.round(comingSf).toLocaleString('en-US')} sq ft is planned or being built nearby. Lease-up and rent growth here should allow for it.`);
  }
  if (open.length > 0 && !dates.length) warn('Competitors are on file with no rates recorded yet.');
  if (age !== null && age > mk.area.staleDays) warn(`The newest competitor survey is ${age} days old.`);
  if (open.length > 0 && mk.lines.length > 0 && units.length > 0 && !paired.length && dates.length) {
    warn('None of the sizes surveyed is matched to a unit type on Income, so our rates are not compared with the market.');
  }

  const sales = salesFigures(mk, model, today);
  if (sales) {
    const usd = (v) => `$${Math.round(v).toLocaleString('en-US')}`;
    const cap = (v) => `${Number(v.toFixed(2))}%`;
    if (sales.flags.priceOver) {
      warn(`The price here is ${usd(sales.ours)} a sq ft, ${pctWords(sales.priceGap)} above the ${usd(sales.psf.avg)} ${sales.psf.n === 1 ? 'the one comparable sale went for' : 'the comparable sales average'}.`);
    }
    if (sales.flags.capUnder) {
      warn(`We sell at ${/^(8|11(?!\d)|18(?!\d))/.test(cap(sales.ourCap)) ? 'an' : 'a'} ${cap(sales.ourCap)} cap; ${sales.cap.n === 1 ? 'the one comparable sale with a cap rate sold at' : 'the comparable sales average'} ${cap(sales.cap.avg)}.`);
    }
    if (sales.flags.stale) {
      warn(`The newest comparable sale is ${sales.ageMonths} months old.`);
    }
  }

  return {
    market: mk, open, coming, lines, rentGap, supply, occ, newest, age, sales, warnings,
    metrics: {
      rent_vs_market: rentGap, sf_per_person: supply.perPersonAll ?? supply.perPersonNow, comp_occ: occ,
      new_supply: supply.added, comp_count: open.length,
      // Ratios, like the rest: 0.06 = our price a sq ft 6% above the sales' average; 0.061 = a 6.1% cap.
      price_vs_comps: sales ? sales.priceGap : null, comp_cap: sales && sales.cap.avg !== null ? sales.cap.avg / 100 : null,
    },
  };
}

/** What a rule or a formula reads when there is no study: no figure. */
export const NO_MARKET_METRICS = { rent_vs_market: null, sf_per_person: null, comp_occ: null, new_supply: null, comp_count: null, price_vs_comps: null, comp_cap: null };

/**
 * Set our street rates from the competitors' average, `adjustPct` above or
 * below it, on every unit type a surveyed size is matched to. Alters `draft`
 * (a model) and returns how many unit types changed.
 */
export function applyMarketRates(draft, figures, adjustPct = 0) {
  if (!figures) return 0;
  let changed = 0;
  const byId = new Map();
  for (const l of figures.lines) if (l.avg > 0) for (const id of l.matched) if (!byId.has(id)) byId.set(id, l.avg);
  for (const c of arr(draft.components)) {
    for (const u of arr(c.units)) {
      const avg = byId.get(u.id);
      if (!avg) continue;
      const next = Math.round(avg * (1 + adjustPct / 100));
      if (next > 0 && next !== u.streetRate) { u.streetRate = next; changed += 1; }
    }
  }
  return changed;
}

/** The competitors' average for one size on each survey day, oldest first - for the history chart. */
export function rateHistory(mk, lineId) {
  const days = [...new Set(mk.competitors.filter((c) => c.status === 'open').flatMap((c) => c.surveys.filter((s) => s.rates[lineId] > 0).map((s) => s.date)))].sort();
  return days.map((d) => {
    // Each competitor's newest rate on or before that day.
    const rates = mk.competitors.filter((c) => c.status === 'open')
      .map((c) => c.surveys.find((s) => s.date <= d && s.rates[lineId] > 0)?.rates[lineId]).filter((r) => r > 0);
    return { date: d, avg: mean(rates), low: Math.min(...rates), high: Math.max(...rates), n: rates.length };
  });
}

// ── Bringing competitors in ────────────────────────────────────────────────
// From Operations, from a saved set in the Library, or read out of pasted
// text. Each arrives as the same shape and goes through ONE merge:
//   { name, operator, address, distanceMiles, nrsf, units, yearBuilt, website, notes, status, opensOn, opsId,
//     surveys: [{ date, source, occupancyPct, promo, rates: [{ label, sf, rate }] }] }
// A competitor already on file (the same Operations record, or the same name)
// is not added twice: its new survey days are added to the one that is there.

export function mergeCompetitors(raw, incoming) {
  const mk = normalizeMarket(raw);
  const lineBy = new Map(mk.lines.map((l) => [lineKey(l.label, l.sf), l]));
  const loose = new Map(mk.lines.map((l) => [normLabel(l.label), l]));
  const lineFor = (label, sf) => {
    const hit = lineBy.get(lineKey(label, sf)) || (sf ? null : loose.get(normLabel(label)));
    if (hit) return hit;
    const made = rateLine({ label: str(label).trim(), sf });
    mk.lines.push(made); lineBy.set(lineKey(made.label, made.sf), made); loose.set(normLabel(made.label), made);
    return made;
  };
  let added = 0; let updated = 0; let surveys = 0;
  for (const inc of arr(incoming)) {
    if (!str(inc?.name).trim()) continue;
    const mine = arr(inc.surveys).map((s) => {
      const rates = {};
      for (const r of arr(s.rates)) { if (str(r.label).trim() && r.rate > 0) rates[lineFor(r.label, nn(r.sf, { min: 0 }) || 0).id] = r.rate; }
      return survey({ ...s, id: '', rates });
    }).filter((s) => Object.keys(s.rates).length || s.occupancyPct !== null || s.promo);
    const at = mk.competitors.findIndex((c) => (inc.opsId && c.opsId === inc.opsId) || normLabel(c.name) === normLabel(inc.name));
    if (at < 0) {
      mk.competitors.push(competitor({ ...inc, id: '', surveys: mine }));
      added += 1; surveys += mine.length;
      continue;
    }
    const old = mk.competitors[at];
    const fresh = mine.filter((s) => !old.surveys.some((o) => o.date === s.date && o.source === s.source));
    if (fresh.length) { updated += 1; surveys += fresh.length; }
    // What is on file wins; a blank on file takes what came in.
    const fill = {};
    for (const k of ['operator', 'address', 'distanceMiles', 'nrsf', 'units', 'yearBuilt', 'website', 'opsId']) {
      if ((old[k] === null || old[k] === '') && inc[k] !== null && inc[k] !== undefined && inc[k] !== '') fill[k] = inc[k];
    }
    mk.competitors[at] = competitor({ ...old, ...fill, surveys: [...old.surveys, ...fresh] });
  }
  return { market: mk, added, updated, surveys };
}

/** Operations' rows (GET /underwriting/ops/competitors) as incoming competitors: one survey per day seen. */
export function fromOperations(rows) {
  return arr(rows).map((r) => {
    const byDay = new Map();
    for (const x of arr(r.rates)) {
      const d = isoDay(x.date) || todayIso();
      if (!byDay.has(d)) byDay.set(d, { date: d, source: 'Operations', promo: '', rates: [] });
      const s = byDay.get(d);
      s.rates.push({ label: x.label, sf: x.sf, rate: x.rate });
      if (x.promo && !s.promo) s.promo = x.promo;
    }
    return { ...r, status: 'open', surveys: [...byDay.values()] };
  });
}
/** What the AI read out of pasted text (POST /underwriting/ai/competitors): one survey, today. */
export function fromPastedText(rows, today = todayIso()) {
  return arr(rows).map((r) => ({
    ...r, status: 'open',
    surveys: [{ date: today, source: 'Pasted Text', occupancyPct: r.occupancyPct ?? null, promo: r.special || '', rates: arr(r.rates) }],
  }));
}
/** A study's competitors as a Library set: the tracked sizes travel as names, never as this deal's ids. */
export function toCompSet(raw) {
  const mk = normalizeMarket(raw);
  const byId = new Map(mk.lines.map((l) => [l.id, l]));
  return {
    area: mk.area,
    competitors: mk.competitors.map((c) => ({
      ...c, id: '',
      surveys: c.surveys.map((s) => ({
        date: s.date, source: s.source, occupancyPct: s.occupancyPct, promo: s.promo,
        rates: Object.entries(s.rates).map(([id, rate]) => ({ label: byId.get(id)?.label || '', sf: byId.get(id)?.sf || 0, rate })).filter((r) => r.label),
      })),
    })),
  };
}
export const describeCompSet = (data) => {
  const n = arr(data?.competitors).length;
  const surveys = arr(data?.competitors).reduce((s, c) => s + arr(c.surveys).length, 0);
  return `${n} competitor${n === 1 ? '' : 's'}${surveys ? ` - ${surveys} rate survey${surveys === 1 ? '' : 's'}` : ''}`;
};

// ── An offering memorandum, read ───────────────────────────────────────────

/**
 * What was read out of an offering memorandum (POST /underwriting/ai/offering)
 * put into a model: what the seller presented, the existing unit mix, and the
 * notes as open questions. Returns a new model; only what was read is set.
 */
export function applyOffering(model, x) {
  const m = JSON.parse(JSON.stringify(model));
  const ip = m.inPlace;
  if (x.brokerNoi !== null && x.brokerNoi !== undefined) ip.brokerNoi = x.brokerNoi;
  if (x.t12Revenue) ip.t12Revenue = x.t12Revenue;
  if (x.t12Expenses) ip.t12Expenses = x.t12Expenses;
  if (x.physicalOccPct !== null && x.physicalOccPct !== undefined) ip.physicalOccPct = x.physicalOccPct;
  if (x.economicOccPct !== null && x.economicOccPct !== undefined) ip.economicOccPct = x.economicOccPct;
  if (x.yearBuilt) ip.yearBuilt = String(Math.round(x.yearBuilt));
  if (x.acres) ip.acres = x.acres;
  const rows = arr(x.units).filter((u) => str(u.label).trim() && u.count > 0);
  const c = arr(m.components).find((k) => k.mode === 'units');
  if (rows.length && c) {
    // The memorandum describes what is there today; anything a phase builds stays as it was.
    c.units = [
      ...rows.map((u) => ({ id: uid('u'), label: u.label.trim(), count: Math.round(u.count), sf: u.sf || 0, occupied: u.occupied ?? null, inPlaceRate: null, streetRate: u.rate || 0, phaseId: '' })),
      ...c.units.filter((u) => u.phaseId),
    ];
  }
  m.checklist = [...arr(m.checklist), ...arr(x.notes).filter(Boolean).map((text) => ({ id: uid('q'), text: `From the offering memorandum: ${text}`, done: false }))];
  return m;
}
/** What was read, in one line, for the person to check. */
export function offeringWords(x, money) {
  const n = arr(x.units).length;
  return [
    x.price ? `asking ${money(x.price)}` : '', x.nrsf ? `${Math.round(x.nrsf).toLocaleString('en-US')} sq ft` : '',
    n ? `${n} unit type${n === 1 ? '' : 's'}` : '', x.brokerNoi ? `broker's NOI ${money(x.brokerNoi)}` : '',
    x.t12Revenue ? `trailing revenue ${money(x.t12Revenue)}` : '', x.physicalOccPct !== null && x.physicalOccPct !== undefined ? `${Math.round(x.physicalOccPct)}% occupied` : '',
  ].filter(Boolean).join(', ');
}
