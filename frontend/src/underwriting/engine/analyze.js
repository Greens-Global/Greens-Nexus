// What sits on top of one run of the engine: the rules a deal is judged by
// (the buy box), the verdict and the price that would pass, the sensitivity
// tables and "what matters most". All of it is the engine run again with one
// thing moved - plain rules, no AI.
import { normalizeModel, metricDef } from './defaults.js';
import { runModel } from './run.js';

const clone = (m) => JSON.parse(JSON.stringify(m));
const pctFmt = (fmt) => fmt === 'pct';

/** A metric (built in, or a custom one as `m:<id>`) the way a rule compares it. */
export function metricValue(res, key) {
  if (String(key).startsWith('m:')) {
    const c = res.custom.find((x) => `m:${x.id}` === key);
    if (!c || c.value === null) return { value: null, fmt: c?.fmt || 'num', label: c?.label || 'Custom metric' };
    return { value: pctFmt(c.fmt) ? c.value * 100 : c.value, fmt: c.fmt, label: c.label };
  }
  const def = metricDef(key);
  const raw = res.metrics[key];
  if (!def || raw === null || raw === undefined) return { value: null, fmt: def?.fmt || 'num', label: def?.label || key };
  return { value: pctFmt(def.fmt) ? raw * 100 : raw, fmt: def.fmt, label: def.label };
}

export function evaluateCriteria(res) {
  return res.model.criteria.map((c) => {
    const { value, fmt, label } = metricValue(res, c.metric);
    const pass = value === null ? false : (c.op === '>=' ? value >= c.value - 1e-9 : value <= c.value + 1e-9);
    return { id: c.id, metric: c.metric, label, fmt, op: c.op, target: c.value, value, pass, must: c.must };
  });
}

const mustsPass = (res) => evaluateCriteria(res).filter((c) => c.must).every((c) => c.pass);

function withPrice(model, price) {
  const m = clone(model);
  m.purchase.price = price;
  return m;
}

/**
 * The highest price, between `lo` and `hi` times today's, at which every
 * must-have rule passes - or null when none in that range does. A lower
 * price only ever helps, so a bisection finds it.
 */
export function maxPassingPrice(model, { lo = 0.4, hi = 1.5, market = null, rates = null, today } = {}) {
  const base = model.purchase.price;
  if (!(base > 0)) return null;
  const ok = (p) => mustsPass(runModel(withPrice(model, p), { normalized: true, market, rates, today }));
  if (!ok(base * lo)) return null;
  if (ok(base * hi)) return base * hi;
  let a = base * lo; let b = base * hi;
  for (let k = 0; k < 22; k += 1) {
    const mid = (a + b) / 2;
    if (ok(mid)) a = mid; else b = mid;
  }
  const rounded = Math.round(a / 1000) * 1000;
  return ok(rounded) ? rounded : rounded - 1000;
}

/**
 * Pursue / Pursue at a Lower Price / Pass, by the deal's own rules.
 * `none` when there is nothing to judge it by.
 */
export function verdictFor(res, opts = {}) {
  const checks = evaluateCriteria(res);
  const musts = checks.filter((c) => c.must);
  const failing = musts.filter((c) => !c.pass);
  const price = res.model.purchase.price;
  if (!musts.length) return { verdict: 'none', checks, failing, targetPrice: null, line: 'No must-have rules are set, so there is nothing to judge this deal against.' };
  if (musts.every((c) => c.value === null)) return { verdict: 'none', checks, failing: [], targetPrice: null, line: 'Not enough is filled in to judge this deal yet.' };
  const target = maxPassingPrice(res.model, { market: opts.market, rates: opts.rates, today: opts.today });
  if (!failing.length) {
    return { verdict: 'pursue', checks, failing, targetPrice: target, line: `Passes all ${musts.length} must-have ${musts.length === 1 ? 'rule' : 'rules'}.` };
  }
  const names = failing.map((f) => f.label).join(', ');
  if (price > 0 && target !== null && target < price) {
    return { verdict: 'lower', checks, failing, targetPrice: target, line: `Misses ${names} at this price.` };
  }
  return { verdict: 'pass', checks, failing, targetPrice: null, line: `Misses ${names}, and a lower price alone does not fix it.` };
}

/** One run and its verdict. `opts.market` is the deal's market study, when it has one. */
export function analyze(raw, opts = {}) {
  const model = normalizeModel(raw);
  const res = runModel(model, { normalized: true, market: opts.market || null, rates: opts.rates || null, today: opts.today });
  return { ...res, verdict: verdictFor(res, opts) };
}

// ── What can be moved ────────────────────────────────────────────────────
// `unit`: '%' scales the input by that percent, 'pts' adds percentage
// points, 'mo' adds months. `steps` are the defaults a table opens with.
const each = (m, f) => m.components.forEach(f);
export const DRIVERS = [
  { key: 'price', label: 'Purchase Price', unit: '%', steps: [-10, -5, 0, 5, 10], apply: (m, d) => { m.purchase.price *= 1 + d / 100; } },
  { key: 'exit_cap', label: 'Exit Cap Rate', unit: 'pts', steps: [-0.5, -0.25, 0, 0.25, 0.5], apply: (m, d) => { m.exit.capRatePct += d; } },
  {
    key: 'rent', label: 'Rental Rates', unit: '%', steps: [-10, -5, 0, 5, 10],
    apply: (m, d) => each(m, (c) => {
      c.units.forEach((u) => { u.streetRate *= 1 + d / 100; if (u.inPlaceRate !== null) u.inPlaceRate *= 1 + d / 100; });
      c.leases.forEach((l) => { l.monthlyRent *= 1 + d / 100; });
    }),
  },
  {
    key: 'rent_growth', label: 'Rent Growth', unit: 'pts', steps: [-2, -1, 0, 1, 2],
    apply: (m, d) => each(m, (c) => { c.rentGrowthPct += d; c.rentGrowthByYear = c.rentGrowthByYear.map((v) => (v === null ? null : v + d)); }),
  },
  { key: 'stab_occ', label: 'Stabilized Occupancy', unit: 'pts', steps: [-10, -5, 0, 2.5, 5], apply: (m, d) => each(m, (c) => { c.stabilizedOccPct = Math.min(100, Math.max(0, c.stabilizedOccPct + d)); }) },
  {
    key: 'lease_up', label: 'Lease-Up Time', unit: '%', steps: [-25, 0, 25, 50, 100],
    apply: (m, d) => each(m, (c) => { c.leaseUp.months = Math.max(1, Math.round(c.leaseUp.months * (1 + d / 100))); c.leaseUp.unitsPerMonth /= 1 + d / 100; }),
  },
  {
    key: 'build_cost', label: 'Construction Cost', unit: '%', steps: [-10, 0, 10, 20, 30],
    apply: (m, d) => m.phases.forEach((p) => p.budget.forEach((b) => { if (!b.basis.startsWith('pct')) b.amount *= 1 + d / 100; })),
  },
  { key: 'build_time', label: 'Construction Time', unit: 'mo', steps: [-2, 0, 3, 6, 12], apply: (m, d) => m.phases.forEach((p) => { p.durationMonths = Math.max(1, p.durationMonths + d); }) },
  {
    key: 'phase_delay', label: 'Phase Start', unit: 'mo', steps: [0, 6, 12, 18, 24],
    apply: (m, d) => m.phases.forEach((p) => { if (p.start.type === 'month') p.start.month = Math.max(0, p.start.month + d); else p.start.lagMonths = Math.max(0, p.start.lagMonths + d); }),
  },
  { key: 'rate', label: 'Interest Rate', unit: 'pts', steps: [-1, -0.5, 0, 0.5, 1], apply: (m, d) => m.loans.forEach((l) => { l.ratePct = Math.max(0, l.ratePct + d); }) },
  {
    key: 'expenses', label: 'Operating Expenses', unit: '%', steps: [-10, -5, 0, 5, 10],
    apply: (m, d) => m.expenses.forEach((e) => { if (!e.belowNoi && e.basis !== 'formula' && e.basis !== 'property_tax') e.amount *= 1 + d / 100; }),
  },
  { key: 'hold', label: 'Hold Period', unit: 'yr', steps: [-3, -2, 0, 2, 5], apply: (m, d) => { m.general.holdYears = Math.min(30, Math.max(1, m.general.holdYears + d)); } },
];
export const driverDef = (key) => DRIVERS.find((d) => d.key === key);

/** Which drivers do anything for this model (no phases = nothing to delay). */
export function usefulDrivers(model) {
  const hasPhases = model.phases.length > 0;
  const hasUnits = model.components.some((c) => c.mode === 'units' && c.units.length);
  return DRIVERS.filter((d) => {
    if (['build_cost', 'build_time', 'phase_delay'].includes(d.key)) return hasPhases;
    if (d.key === 'lease_up') return hasPhases && hasUnits;
    if (d.key === 'stab_occ') return hasUnits;
    if (d.key === 'rate') return model.loans.length > 0;
    if (d.key === 'price') return model.purchase.price > 0;
    return true;
  });
}

// `opts.market` is the deal's market study, when it has one: without it a figure that reads the
// market (Our Rents vs. Competitors, or a formula of ours built on one) would have no answer
// here while the rail beside it shows one.
const runOpts = (opts) => ({ normalized: true, market: opts?.market || null, rates: opts?.rates || null, today: opts?.today });

function moved(model, moves, opts) {
  const m = clone(model);
  for (const [key, d] of moves) if (d) driverDef(key)?.apply(m, d);
  return runModel(normalizeModel(m), runOpts(opts));
}

/** A two-way table: metric at every pair of steps. `rows[i][j]` = y step i, x step j. */
export function sensitivityGrid(model, { x, y, metric }, opts = {}) {
  const xs = x.steps || driverDef(x.key).steps;
  const ys = y.steps || driverDef(y.key).steps;
  const rows = ys.map((dy) => xs.map((dx) => metricValue(moved(model, [[x.key, dx], [y.key, dy]], opts), metric).value));
  return { xs, ys, rows, fmt: metricValue(runModel(model, runOpts(opts)), metric).fmt };
}

/** Each driver moved down and up one notch, sorted by how far the metric swings. */
export function tornado(model, metric, opts = {}) {
  const base = metricValue(runModel(model, runOpts(opts)), metric);
  const rows = usefulDrivers(model).filter((d) => d.key !== 'hold').map((d) => {
    const lo = d.steps.filter((s) => s < 0).pop() ?? null;
    const hi = d.steps.find((s) => s > 0) ?? null;
    const at = (s) => (s === null ? null : metricValue(moved(model, [[d.key, s]], opts), metric).value);
    const low = at(lo); const high = at(hi);
    const swing = Math.max(Math.abs((low ?? base.value) - base.value), Math.abs((high ?? base.value) - base.value));
    return { key: d.key, label: d.label, unit: d.unit, lo, hi, low, high, swing };
  }).filter((r) => r.low !== null || r.high !== null);
  rows.sort((a, b) => (b.swing || 0) - (a.swing || 0));
  return { base: base.value, fmt: base.fmt, rows };
}

/**
 * The purchase price at which `metric` lands on `target` (as a rule reads it:
 * 15 for 15%), or null when no price between 20% and 300% of today's does.
 */
export function priceFor(model, metric, target) {
  const base = model.purchase.price;
  if (!(base > 0)) return null;
  const at = (p) => metricValue(runModel(withPrice(model, p), { normalized: true }), metric).value;
  let a = base * 0.2; let b = base * 3;
  const fa = at(a); const fb = at(b);
  if (fa === null || fb === null || (fa - target) * (fb - target) > 0) return null;
  for (let k = 0; k < 40; k += 1) {
    const mid = (a + b) / 2;
    const f = at(mid);
    if (f === null) return null;
    if ((f - target) * (fa - target) > 0) a = mid; else b = mid;
  }
  return Math.round((a + b) / 2 / 1000) * 1000;
}

/** The figures the deals list keeps beside a scenario so it never has to run a model. */
export function headline(res) {
  const k = res.metrics;
  const r = (v, d = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d)));
  return {
    price: r(k.price, 0), totalCost: r(k.total_cost, 0), equity: r(k.equity, 0), noiY1: r(k.noi_y1, 0), stabilizedNoi: r(k.stabilized_noi, 0),
    capIn: r(k.cap_in), yoc: r(k.yoc), leveredIrr: r(k.levered_irr), unleveredIrr: r(k.unlevered_irr), equityMultiple: r(k.equity_multiple, 2),
    dscrMin: r(k.dscr_min, 2), nrsf: r(k.nrsf, 0), units: r(k.units, 0), profit: r(k.profit, 0), holdYears: res.model.general.holdYears,
    verdict: res.verdict?.verdict || 'none', targetPrice: res.verdict?.targetPrice ?? null, warnings: res.warnings.length,
  };
}
