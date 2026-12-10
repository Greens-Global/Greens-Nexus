// What each Underwriting graphic SAYS: plain data read off the model and its
// result, and nothing about pixels (./layout.js places it; ./Chart.jsx and
// ../package/pdfCharts.js paint it). One builder a graphic - the tab and the
// package call the same one, so the two never disagree. A builder returns
// null when there is nothing worth drawing; no figure is worked out here that
// the engine does not already hold.
//
// Color: hues are handed out in the palette's fixed order (s1, s2, s3 ...),
// neighbors beside neighbors - that is the order the palette was checked in.
// s1 (green) is ours; s0 is the neutral (what comes out, the lower side).
import { BUDGET_CATEGORIES } from '../engine/defaults';
import { count, day, fmtBy, money, monthWords, mult, pct } from '../lib';
import { signedFixed } from '../../lib/numberText';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const HUES = ['s1', 's2', 's3', 's4', 's5'];
const short = (v) => money(v, { compact: true });
const sumOf = (list) => list.reduce((s, x) => s + x.amount, 0);

/** The rows over `keep` folded into one last row, biggest first. */
function topRows(rows, keep, otherLabel) {
  const sorted = rows.filter((r) => r.value > 0).sort((a, b) => b.value - a.value);
  if (sorted.length <= keep) return sorted;
  const rest = sorted.slice(keep - 1);
  return [...sorted.slice(0, keep - 1), { label: otherLabel(rest.length), value: rest.reduce((s, r) => s + r.value, 0), quiet: true, folded: true }];
}

// ── Capital ────────────────────────────────────────────────────────────────

/** Who pays for the deal: the loans, the investors, the sponsor - one bar, one whole. */
export function capitalStackSpec(result) {
  const src = result?.su?.sources || [];
  const loans = src.filter((s) => !['lp', 'gp', 'ops'].includes(s.key) && s.amount > 0);
  const by = (k) => src.find((s) => s.key === k && s.amount > 0);
  const parts = [
    // Borrowed money is the neutral; the equity - ours and the investors' - carries the color.
    loans.length && { label: loans.length === 1 ? loans[0].label : 'Loans', value: sumOf(loans), color: 's0' },
    by('gp') && { label: 'Sponsor Equity', value: by('gp').amount, color: 's1' },
    by('lp') && { label: 'Investor Equity', value: by('lp').amount, color: 's2' },
    by('ops') && { label: 'Paid From Operations', value: by('ops').amount, color: 's3' },
  ].filter(Boolean).map((p) => ({ ...p, text: money(p.value) }));
  if (parts.length < 2) return null;
  const total = parts.reduce((s, p) => s + p.value, 0);
  return {
    kind: 'segments', title: 'Who pays for it',
    alt: parts.map((p) => `${p.label} ${money(p.value)}, ${Math.round((p.value / total) * 100)}%`).join('; '),
    bars: [{ label: 'Who Pays for It', totalText: money(total), parts }],
  };
}

/** Where the money goes: every use, biggest first, from one baseline. */
export function usesSpec(result) {
  const uses = (result?.su?.uses || []).filter((u) => u.amount > 0);
  if (uses.length < 2) return null;
  const total = sumOf(uses);
  const rows = topRows(uses.map((u) => ({ label: u.label, value: u.amount })), 9, (n) => `${n} Smaller Costs`)
    .map((r) => ({ ...r, text: money(r.value), tip: [['Amount', money(r.value)], ['Of Everything', pct(r.value / total)]] }));
  return { kind: 'hbars', title: 'Where the money goes', alt: rows.map((r) => `${r.label} ${r.text}`).join('; '), color: 's2', rows };
}

/** Debt coverage each year, against the least the rules ask for. */
export function coverageSpec(result, model) {
  const ys = (result?.holdYears || []).filter((y) => isNum(y.dscr));
  if (ys.length < 2) return null;
  const rule = (model?.criteria || []).find((c) => c.metric === 'dscr_min' && c.op === '>=' && c.value > 0);
  return {
    kind: 'columns', title: 'Debt coverage by year', tick: 'x', height: 150,
    alt: ys.map((y) => `Year ${y.y} ${mult(y.dscr)}`).join('; '),
    x: ys.map((y) => `Yr ${y.y}`),
    bars: { label: 'Debt Coverage', color: 's2', values: ys.map((y) => y.dscr), texts: ys.map((y) => mult(y.dscr)) },
    threshold: rule ? { value: rule.value, label: `The rule: ${mult(rule.value)} or better` } : null,
    capLabels: true,
    tips: ys.map((y) => [['Net Operating Income', money(y.noi)], ['Debt Service', money(y.debtService)], ['Coverage', mult(y.dscr)]]),
  };
}

// ── Income ─────────────────────────────────────────────────────────────────

/** A year's rent on its way to NOI: what the units could earn, what comes out, what is left. */
export function rentBridgeSpec(result, y = 1) {
  const r = (result?.years || []).find((x) => x.y === y);
  if (!r || !(r.gpr > 0)) return null;
  const steps = [{ label: 'Potential Rent', value: r.gpr, kind: 'total' }];
  let run = r.gpr;
  const move = (label, v) => { if (Math.abs(v) > 0.5) { run += v; steps.push({ label, value: v, kind: v >= 0 ? 'up' : 'down', after: money(run) }); } };
  move('Empty Units', -r.vacancy);
  move('In-Place Rents Against Street', -r.ltl);
  move('Concessions and Bad Debt', -(r.concessions + r.badDebt));
  move('Other Income', r.otherIncome);
  // Anything the four lines above do not explain is said, never hidden.
  move('Other Adjustments', r.egi - run);
  steps.push({ label: 'Income', value: r.egi, kind: 'total' });
  run = r.egi;
  move('Operating Expenses', -r.opex);
  steps.push({ label: 'Net Operating Income', value: r.noi, kind: 'total' });
  return {
    kind: 'bridge', title: `Rent to net operating income, year ${y}`, totalLabel: 'A total',
    alt: steps.map((s) => `${s.label} ${money(s.value)}`).join('; '),
    steps: steps.map((s) => ({ ...s, text: s.kind === 'total' ? money(s.value) : `${s.value > 0 ? '+' : ''}${money(s.value)}` })),
  };
}

/** Where a year's income comes from: each thing that earns rent, and the other income lines. */
export function incomeMixSpec(result, y = 1) {
  const r = (result?.years || []).find((x) => x.y === y);
  if (!r) return null;
  const rows = [
    ...result.lines.components.map((c) => ({ label: c.name || 'Rent', value: r.comp?.[c.id] || 0 })),
    ...result.lines.income.map((l) => ({ label: l.label || 'Other Income', value: r.income?.[l.id] || 0 })),
  ].filter((p) => p.value > 0);
  if (rows.length < 2) return null;
  // Five parts at most; the smallest are folded into the last. Colors go by the model's order, never by size.
  let parts = rows;
  if (rows.length > 5) {
    const keep = new Set(rows.slice().sort((a, b) => b.value - a.value).slice(0, 4));
    const rest = rows.filter((p) => !keep.has(p));
    parts = [...rows.filter((p) => keep.has(p)), { label: `${rest.length} Smaller Lines`, value: rest.reduce((s, p) => s + p.value, 0) }];
  }
  const total = parts.reduce((s, p) => s + p.value, 0);
  return {
    kind: 'segments', title: `Where the income comes from, year ${y}`,
    alt: parts.map((p) => `${p.label} ${money(p.value)}, ${Math.round((p.value / total) * 100)}%`).join('; '),
    bars: [{ label: `Income by Source, Year ${y}`, totalText: money(total), parts: parts.map((p, i) => ({ ...p, text: money(p.value), color: HUES[i] })) }],
  };
}

const unitRows = (model) => (model?.components || []).filter((c) => c.mode === 'units')
  .flatMap((c) => c.units.filter((u) => u.count > 0).map((u) => ({ ...u, comp: c.name })));

/** The unit mix by what each size can earn a month at street rate, biggest first. */
export function unitMixSpec(model) {
  const units = unitRows(model).filter((u) => u.streetRate > 0);
  if (units.length < 2) return null;
  const total = units.reduce((s, u) => s + u.count * u.streetRate, 0);
  const rows = topRows(units.map((u) => ({
    label: u.label || 'Unit', value: u.count * u.streetRate,
    tip: [['Units', count(u.count)], ['Street Rate', money(u.streetRate, { cents: u.streetRate % 1 !== 0 })], ['A Month When Full', money(u.count * u.streetRate)], ['Of the Rent', pct((u.count * u.streetRate) / total)]],
  })), 10, (n) => `${n} Smaller Sizes`).map((r) => ({ ...r, text: money(r.value), tip: r.tip || [['A Month When Full', money(r.value)], ['Of the Rent', pct(r.value / total)]] }));
  return { kind: 'hbars', title: 'What each size can earn a month', alt: rows.map((r) => `${r.label} ${r.text}`).join('; '), color: 's1', valueLabel: 'A Month When Full', rows };
}

/** How full each size is today, where the count of occupied units is on file. */
export function occupancyBySizeSpec(model) {
  const units = unitRows(model).filter((u) => u.occupied !== null);
  if (units.length < 2) return null;
  const rows = units.slice().sort((a, b) => b.count - a.count).slice(0, 12).map((u) => {
    const v = Math.min(1, u.occupied / u.count);
    return { label: u.label || 'Unit', value: v, text: pct(v, 0), tip: [['Occupied', `${count(u.occupied)} of ${count(u.count)}`], ['Share', pct(v)]] };
  });
  return { kind: 'meters', title: 'How full each size is today', alt: rows.map((r) => `${r.label} ${r.text}`).join('; '), color: 's1', rows };
}

/** Occupancy month by month: the whole property, and each thing that earns rent when there are several. */
export function occupancySpec(result, model) {
  const comps = (result?.lines?.components || []).filter((c) => c.mode === 'units' && c.availUnits.some((v) => v > 0));
  const H = result?.H || 0;
  if (!comps.length || H < 2) return null;
  const M = result.months;
  const at = (occ, avail) => Array.from({ length: H }, (_, i) => (avail[i + 1] ? occ[i + 1] / avail[i + 1] : null));
  const many = comps.length > 1;
  const shown = many ? comps.slice(0, 4) : [];
  const all = at(M.occUnits, M.availUnits);
  const series = [
    { label: many ? 'Everything' : 'Occupancy', color: 's1', values: all, endLabel: pct(all[H - 1], 0) },
    ...shown.map((c, i) => ({ label: c.name, color: HUES[i + 1], values: at(c.occUnits, c.availUnits) })),
  ];
  const years = Math.floor(H / 12);
  const every = years > 12 ? 5 : years > 7 ? 2 : 1;
  return {
    kind: 'lines', title: 'How it fills', tick: 'pct', domain: [0, 1], n: H,
    alt: `Occupancy from ${pct(all.find(isNum) ?? 0, 0)} to ${pct(all[H - 1] ?? 0, 0)} over ${years} years`,
    ticks: Array.from({ length: years }, (_, i) => i + 1).filter((v) => v % every === 0).map((v) => ({ i: v * 12 - 1, label: `Yr ${v}` })),
    series,
    bands: result.phases.filter((p) => p.resolved).map((p) => ({ from: Math.max(0, p.start - 1), to: Math.min(H - 1, p.end - 1) })),
    bandLabel: 'Construction',
    tips: Array.from({ length: H }, (_, i) => ({
      title: monthWords(model, i + 1),
      rows: [['Occupied', pct(all[i])], ['Units', `${count(Math.round(M.occUnits[i + 1]))} of ${count(Math.round(M.availUnits[i + 1]))}`], ...shown.map((c, k) => [c.name, pct(series[k + 1].values[i])])],
    })),
  };
}

// ── Expenses ───────────────────────────────────────────────────────────────

/** A year's operating expenses, biggest first. */
export function expensesSpec(result, y = 1) {
  const r = (result?.years || []).find((x) => x.y === y);
  if (!r) return null;
  const lines = result.lines.expense.filter((l) => !l.belowNoi).map((l) => ({ label: l.label || 'Expense', value: r.expense?.[l.id] || 0 }));
  if (lines.filter((l) => l.value > 0).length < 2) return null;
  const rows = topRows(lines, 9, (n) => `${n} Smaller Lines`)
    .map((x) => ({ ...x, text: money(x.value), tip: [['Year', money(x.value)], ['Of Income', r.egi > 0 ? pct(x.value / r.egi) : '-'], ['Of Expenses', r.opex > 0 ? pct(x.value / r.opex) : '-']] }));
  return { kind: 'hbars', title: `Operating expenses, year ${y}`, alt: rows.map((x) => `${x.label} ${x.text}`).join('; '), color: 's2', rows };
}

// ── Build ──────────────────────────────────────────────────────────────────

/** The construction budget by kind of cost, every phase together. */
export function budgetSpec(result) {
  const totals = {};
  for (const p of result?.phases || []) for (const [k, v] of Object.entries(p.byCategory || {})) totals[k] = (totals[k] || 0) + v;
  const all = Object.values(totals).reduce((s, v) => s + v, 0);
  const rows = BUDGET_CATEGORIES.map((c) => ({ label: c.label, value: totals[c.key] || 0 })).filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value).map((r) => ({ ...r, text: money(r.value), tip: [['Budget', money(r.value)], ['Of the Build', pct(r.value / all)]] }));
  if (rows.length < 2) return null;
  return { kind: 'hbars', title: 'The construction budget by kind of cost', alt: rows.map((r) => `${r.label} ${r.text}`).join('; '), color: 's2', rows };
}

/** The phases along the hold: when each is built and what it costs, and when the property stabilizes. */
export function phasesSpec(result, model) {
  const rows = result?.phases || [];
  if (!rows.length) return null;
  return {
    kind: 'gantt', title: 'When it happens', months: result.H,
    alt: rows.map((p) => (p.resolved ? `${p.name}: ${monthWords(model, p.start)} to ${monthWords(model, p.end)}, ${money(p.total)}` : `${p.name}: never starts during the hold`)).join('; '),
    rows: rows.map((p) => (p.resolved
      ? { label: p.name, from: p.start, to: Math.min(result.H, p.end), text: short(p.total), color: 's2', tip: [['Starts', monthWords(model, p.start)], ['Done', monthWords(model, p.end)], ['Budget', money(p.total)]] }
      : { label: p.name, never: 'Never starts during the hold' })),
    marker: result.stabilizes ? { at: result.stabMonth, label: `Stabilized ${monthWords(model, result.stabMonth)}` } : null,
  };
}

/** What has been spent so far against what the loans carry; the gap is the equity in the deal. */
export function fundingSpec(result, model) {
  const H = result?.H || 0;
  const M = result?.months;
  if (!M || !H) return null;
  const last = Math.min(H, Math.max(12, ...result.phases.filter((p) => p.resolved).map((p) => p.end + 6), ...result.loans.filter((l) => l.funding === 'refi' && l.firstMonth).map((l) => l.firstMonth + 3)));
  const spent = []; const month = [];
  let run = result.acq.acqUses;
  for (let t = 0; t <= last; t += 1) { const v = M.cons[t] + M.capex[t]; run += v; spent.push(run); month.push(v); }
  if (!month.some((v) => v > 0)) return null;
  const debt = Array.from({ length: last + 1 }, (_, t) => M.debtBal[t]);
  const every = last > 60 ? 24 : last > 30 ? 12 : 6;
  return {
    kind: 'lines', title: 'Spent so far and the loan balance', tick: 'money', n: last + 1,
    alt: `Spent ${money(spent[last])} by ${monthWords(model, last)}, with ${money(debt[last])} on the loans`,
    ticks: Array.from({ length: Math.floor(last / every) + 1 }, (_, i) => ({ i: i * every, label: i === 0 ? 'Close' : `Mo ${i * every}` })),
    series: [
      { label: 'Spent So Far', color: 's1', values: spent, endLabel: short(spent[last]) },
      { label: 'Loan Balance', color: 's2', values: debt, step: true, endLabel: short(debt[last]) },
    ],
    tips: spent.map((v, t) => ({
      title: t === 0 ? 'Closing' : monthWords(model, t),
      rows: [['Spent That Month', money(month[t])], ['Spent So Far', money(v)], ['Loan Balance', money(debt[t])], ['Equity In', money(Math.max(0, v - debt[t]))]],
    })),
  };
}

// ── Returns ────────────────────────────────────────────────────────────────

/** NOI and the cash left after the loans, year by year - one dollar axis. */
export function cashSpec(result, { height = 190 } = {}) {
  const ys = result?.holdYears || [];
  if (!ys.some((y) => Math.abs(y.noi) > 0.5 || Math.abs(y.cfOps) > 0.5)) return null;
  return {
    kind: 'columns', title: 'Net operating income and cash flow after debt', tick: 'money', height,
    alt: ys.map((y) => `Year ${y.y}: NOI ${money(y.noi)}, cash flow ${money(y.cfOps)}`).join('; '),
    x: ys.map((y) => `Yr ${y.y}`),
    bars: { label: 'Cash Flow After Debt', color: 's2', values: ys.map((y) => y.cfOps), texts: ys.map((y) => money(y.cfOps)) },
    line: { label: 'Net Operating Income', color: 's1', values: ys.map((y) => y.noi), texts: ys.map((y) => money(y.noi)), endLabel: short(ys[ys.length - 1].noi) },
    tips: ys.map((y) => [['Net Operating Income', money(y.noi)], ['Debt Service', money(y.debtService)], ['Cash Flow After Debt', money(y.cfOps)]]),
  };
}

/** What the equity puts in and takes out: the closing, each year, and the sale in the last one. */
export function equityFlowSpec(result) {
  const ys = result?.holdYears || [];
  const lev = result?.months?.lev;
  if (!ys.length || !lev) return null;
  const vals = [lev[0], ...ys.map((y) => y.lev)];
  if (!vals.some((v) => Math.abs(v) > 0.5)) return null;
  const names = ['Close', ...ys.map((y) => `Yr ${y.y}`)];
  return {
    kind: 'columns', title: 'What the equity puts in and takes out', tick: 'money', height: 190,
    alt: vals.map((v, i) => `${names[i]} ${money(v)}`).join('; '),
    x: names,
    legend: [{ label: 'Paid In', color: 's0' }, { label: 'Paid Out', color: 's1' }],
    bars: { label: 'Equity Cash Flow', color: 's1', colors: vals.map((v) => (v < 0 ? 's0' : 's1')), values: vals, texts: vals.map((v) => money(v)) },
    tips: vals.map((v, i) => [[v < 0 ? 'Paid In' : 'Paid Out', money(Math.abs(v))], i === vals.length - 1 && result.exit?.net ? ['Of It, the Sale', money(result.exit.net)] : null].filter(Boolean)),
  };
}

/** The equity in, what it earns while we own it, what the sale brings, and all of it back. */
export function profitBridgeSpec(result) {
  const inv = result?.equity?.contributed; const back = result?.equity?.distributed;
  if (!(inv > 0) || !isNum(back)) return null;
  const sale = Math.max(0, Math.min(back, result.exit?.net || 0));
  const held = back - sale;
  return {
    kind: 'hbars', title: 'What goes in and what comes back',
    alt: `Equity put in ${money(inv)}; paid back ${money(back)}: ${money(held)} while we own it and ${money(sale)} from the sale`,
    legend: [{ label: 'Paid In', color: 's0' }, { label: 'Paid Back', color: 's1' }],
    rows: [
      { label: 'Equity Put In', value: inv, text: money(inv), color: 's0', tip: [['Equity Put In', money(inv)]] },
      { label: 'Cash While We Own It', value: Math.max(0, held), text: money(held), color: 's1', tip: [['Paid Out Before the Sale', money(held)], ['Of What Went In', pct(held / inv)]] },
      { label: 'Cash From the Sale', value: sale, text: money(sale), color: 's1', tip: [['After Costs and the Loans', money(sale)], ['Of What Went In', pct(sale / inv)]] },
      { label: 'Total Paid Back', value: Math.max(0, back), text: `${money(back)}  (${mult(back / inv)})`, color: 's1', tip: [['Total Paid Back', money(back)], ['Profit', money(back - inv)], ['Multiple', mult(back / inv)]] },
    ],
  };
}

/** What moves the answer most: each driver a notch down and up, widest first. */
export function tornadoSpec(data) {
  if (!data || data.base === null) return null;
  const { base, fmt } = data;
  const rows = data.rows.filter((r) => r.swing > 1e-9).slice(0, 9);
  if (!rows.length) return null;
  const span = Math.max(...rows.map((r) => r.swing));
  const f = (v) => fmtBy(fmt, v, { asRule: true });
  const unit = (r, s) => `${s > 0 ? '+' : ''}${s}${r.unit === '%' ? '%' : r.unit === 'pts' ? ' pts' : r.unit === 'mo' ? ' mo' : ' yr'}`;
  return {
    kind: 'tornado', title: 'What matters most', downLabel: 'A lower answer', upLabel: 'A higher answer',
    alt: rows.map((r) => `${r.label}: ${[r.low, r.high].filter((v) => v !== null).map(f).join(' to ')}`).join('; '),
    rows: rows.map((r) => {
      const ends = [[r.low, r.lo], [r.high, r.hi]].filter(([v]) => v !== null);
      const down = ends.filter(([v]) => v < base).sort((p, q) => p[0] - q[0])[0] || null;
      const up = ends.filter(([v]) => v > base).sort((p, q) => q[0] - p[0])[0] || null;
      const end = (e) => (e ? { text: f(e[0]), note: unit(r, e[1]), size: Math.abs(e[0] - base) / span } : null);
      return { label: r.label, down: end(down), up: end(up), tip: [down && [`At ${unit(r, down[1])}`, f(down[0])], ['Today', f(base)], up && [`At ${unit(r, up[1])}`, f(up[0])]].filter(Boolean) };
    }),
  };
}

// ── Market ─────────────────────────────────────────────────────────────────

/**
 * Each size surveyed, measured against the competitors' own average for that size: their
 * lowest to highest rate, and ours. A $90 unit and a $220 unit share one axis that way.
 */
export function ratesSpec(mkt) {
  const lines = (mkt?.lines || []).filter((l) => isNum(l.avg) && l.avg > 0);
  if (!lines.length) return null;
  const rel = (v, l) => (isNum(v) && v > 0 ? v / l.avg - 1 : null);
  // Whole dollars, as the table under it reads.
  const cents = (v) => money(v);
  const change = (v) => `${signedFixed(v * 100, 1)}%`;
  const rows = lines.slice(0, 12).map((l) => ({
    label: l.label, low: l.n > 1 ? rel(l.low, l) : null, high: l.n > 1 ? rel(l.high, l) : null, avg: 0, ours: rel(l.ours, l),
    end: isNum(l.ours) && l.ours > 0 ? `${cents(l.ours)} to their ${cents(l.avg)}` : `Their ${cents(l.avg)}`,
    tip: [
      isNum(l.ours) && l.ours > 0 && ['Ours', cents(l.ours)],
      ["Competitors' Average", money(l.avg, { cents: true })],
      l.n > 1 && ['Low to High', `${money(l.low)} - ${money(l.high)}`],
      ['Competitors', count(l.n)],
      isNum(l.gap) && ['Ours Against the Average', change(l.gap)],
    ].filter(Boolean),
  }));
  return {
    kind: 'ranges', title: 'Rates against the market', tick: 'change', center: 0, centerText: 'Their average', minReach: 0.1,
    alt: lines.map((l) => `${l.label}: competitors average ${money(l.avg)}${isNum(l.ours) ? `, ours ${money(l.ours)}` : ''}`).join('; '),
    rangeLabel: "Competitors' low to high", avgLabel: "Competitors' average", oursLabel: 'Ours', rows,
  };
}

/** The storage in the trade area: what is open today, and what is on its way. */
export function supplySpec(mkt) {
  const s = mkt?.supply;
  if (!s) return null;
  const sf = (v) => `${count(Math.round(v))} sq ft`;
  const parts = [
    { label: 'Ours Today', value: s.ourExisting || 0, color: 's1' },
    { label: 'Competitors Open', value: s.openSf || 0, color: 's2' },
    { label: 'Competitors Coming', value: s.comingSf || 0, color: 's3' },
    { label: 'This Deal Adds', value: s.ourNew || 0, color: 's4' },
  ].filter((p) => p.value > 0).map((p) => ({ ...p, text: sf(p.value) }));
  if (parts.length < 2) return null;
  const total = parts.reduce((a, p) => a + p.value, 0);
  return {
    kind: 'segments', title: 'Storage in the trade area',
    alt: parts.map((p) => `${p.label} ${p.text}`).join('; '),
    bars: [{ label: 'Storage in the Trade Area', totalText: sf(total), parts }],
  };
}

/** The most sales one picture ranks; with more on file, the newest are the ones drawn. */
export const SALES_DRAWN = 12;

/**
 * What each comparable sale went for a sq ft, highest first from one baseline, with our own
 * price a sq ft in its place among them: ours is green, every sale the neutral.
 */
export function salesSpec(mkt) {
  const s = mkt?.sales;
  const usd = (v) => money(v, { cents: true });
  const rows = (s?.rows || []).filter((r) => isNum(r.psf) && r.psf > 0).slice(0, SALES_DRAWN).map((r) => ({
    label: r.name || 'Unnamed Sale', value: r.psf, text: usd(r.psf), color: 's0',
    tip: [
      ['Price', money(r.price)], ['Rentable Sq Ft', count(r.nrsf)], ['A Sq Ft', usd(r.psf)],
      r.soldOn && ['Sold', day(r.soldOn)], r.capRatePct > 0 && ['Cap Rate', `${Number(r.capRatePct.toFixed(2))}%`],
    ].filter(Boolean),
  }));
  if (!rows.length) return null;
  const ours = isNum(s.ours) && s.ours > 0;
  if (ours) {
    rows.push({
      label: 'Our Price', value: s.ours, text: usd(s.ours), color: 's1',
      tip: [['A Sq Ft', usd(s.ours)], isNum(s.priceGap) && ['Against Their Average', `${signedFixed(s.priceGap * 100, 1)}%`]].filter(Boolean),
    });
  }
  if (rows.length < 2) return null;       // one bar ranks nothing: the table already says it
  rows.sort((a, b) => b.value - a.value);
  return {
    kind: 'hbars', title: 'Price a sq ft: the comparable sales and ours', valueLabel: 'A Sq Ft', color: 's0',
    alt: rows.map((r) => `${r.label} ${r.text}`).join('; '),
    legend: ours ? [{ label: 'Comparable Sales', color: 's0' }, { label: 'Ours', color: 's1' }] : null,
    rows,
  };
}

/**
 * What the equity earns a year for every year we could sell in (`whenToSell`): one column a
 * year from one baseline, the plan's year green and every other year the neutral.
 */
export function whenToSellSpec(out) {
  const rows = (out?.rows || []).filter((r) => isNum(r.irr));
  if (rows.length < 2) return null;
  const planned = rows.some((r) => r.plan);
  return {
    kind: 'columns', title: 'What the equity earns a year, by the year we sell', tick: 'pct', height: 170,
    alt: rows.map((r) => `Year ${r.y}${r.plan ? ' (the plan)' : ''} ${pct(r.irr)}`).join('; '),
    x: rows.map((r) => `Yr ${r.y}`),
    bars: { label: 'Levered IRR', color: 's0', colors: rows.map((r) => (r.plan ? 's1' : 's0')), values: rows.map((r) => r.irr), texts: rows.map((r) => pct(r.irr)) },
    legend: planned ? [{ label: 'The Plan', color: 's1' }, { label: 'Other Years', color: 's0' }] : null,
    capLabels: true,
    tips: rows.map((r) => [['Sale Price', money(r.value)], ['Levered IRR', pct(r.irr)], ['Equity Multiple', mult(r.multiple)], ['Profit', money(r.profit)]]),
  };
}

/** One size's competitor average on each survey day, with our rate today as the line to clear. */
export function rateHistorySpec(rows, ours, label) {
  if (!rows || rows.length < 2) return null;
  const ts = rows.map((r) => Date.parse(`${r.date}T12:00:00Z`));
  const span = ts[ts.length - 1] - ts[0] || 1;
  // The first, the last and as many between as stand apart.
  const gap = Math.max(1, Math.ceil(rows.length / 6));
  return {
    kind: 'lines', title: `${label}: how the competitors' rate moved`, tick: 'money', fromZero: false, n: rows.length, height: 170,
    alt: rows.map((r) => `${day(r.date)} ${money(r.avg, { cents: true })}`).join('; '),
    xs: ts.map((t) => (t - ts[0]) / span),
    ticks: rows.map((r, i) => ({ i, label: day(r.date) })).filter((t, i) => i % gap === 0 || i === rows.length - 1),
    series: [{ label: "Competitors' average", color: 's2', values: rows.map((r) => r.avg), dots: true }],
    threshold: ours > 0 ? { value: ours, label: 'Ours today', color: 's1' } : null,
    tips: rows.map((r) => ({
      title: `${label} - ${day(r.date)}`,
      rows: [['Average', money(r.avg, { cents: true })], r.n > 1 && ['Low to High', `${money(r.low)} - ${money(r.high)}`], ['Competitors', String(r.n)], ours > 0 && ['Ours Today', money(ours, { cents: true })]].filter(Boolean),
    })),
  };
}

// ── Side by side ───────────────────────────────────────────────────────────

/** One figure across several scenarios or deals, from one baseline. */
export function compareSpec(rows, { title = 'Side by side', fmt = 'money', color = 's2' } = {}) {
  const list = (rows || []).filter((r) => isNum(r.value));
  if (list.length < 2 || !list.some((r) => r.value > 0)) return null;
  const f = (v) => fmtBy(fmt, v);
  return { kind: 'hbars', title, alt: list.map((r) => `${r.label} ${f(r.value)}`).join('; '), color, rows: list.map((r) => ({ label: r.label, value: Math.max(0, r.value), text: f(r.value), color: r.color })) };   // a figure below zero keeps its words and draws no bar
}
