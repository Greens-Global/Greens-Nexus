// The underwriting engine: one model in, the whole deal out.
//
// It walks the deal a month at a time, in two passes.
//
//   Operations. Each month: which units exist (a phase's units arrive when
//   it completes), how full they are (what we buy moves to its stabilized
//   occupancy, what we build leases up), what they rent for (street rates
//   grow by year, in-place rents close on street), other income, expenses
//   and the property tax rule - so NOI. A phase that starts on a trigger
//   ("when storage reaches 85%") is started by the month that meets it.
//
//   Capital. What it costs to buy and build, month by month, who pays for
//   it (loans sized and drawn by their own rules, equity for the rest),
//   debt service, a refinance, the sale - so the cash flows with and
//   without debt, the returns, and the split between investors and sponsor.
//
// Everything is plain arithmetic a person can check; nothing here calls a
// server or a model. Index 0 of every monthly array is the day of closing.
import { compile } from './expr.js';
import { normalizeModel, METRICS } from './defaults.js';
import { marketFigures, NO_MARKET_METRICS, ourPricePerSf } from './market.js';
import { pmt, irrAnnual, npv, monthlyOf, curveAt, spreadWeights, maxLoanForDscr, sum } from './finance.js';
import { runWaterfall } from './waterfall.js';

const pc = (v) => (Number(v) || 0) / 100;
const HARD = new Set(['hard', 'site']);

function annualIndex(basePct, byYear, n) {
  const out = new Array(n + 1).fill(1);
  for (let mo = 1; mo <= n; mo += 1) {
    const y = Math.ceil(mo / 12);
    if (mo === 1) { out[mo] = 1; continue; }
    if ((mo - 1) % 12 === 0) {
      const o = byYear ? byYear[y - 2] : null;
      out[mo] = out[mo - 1] * (1 + pc(o === null || o === undefined ? basePct : o));
    } else out[mo] = out[mo - 1];
  }
  return out;
}

/** Today's rates as figures (ratios), from `opts.rates` = lib/marketRates.js's
 *  `{ t10: { pct }, sofr: { pct } }`. No rates = every figure null. The loan is
 *  the first one with a rate. */
export function ratesFigures(r, m) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const t10 = num(r?.t10?.pct);
  const sofr = num(r?.sofr?.pct);
  const loan = (m.loans || []).find((l) => Number(l.ratePct) > 0 && Number.isFinite(Number(l.ratePct)));
  const cap = Number(m.exit?.capRatePct);
  return {
    t10_today: t10 === null ? null : t10 / 100,
    sofr_today: sofr === null ? null : sofr / 100,
    exit_cap_over_t10: t10 === null || !(cap > 0) ? null : (cap - t10) / 100,
    loan_over_t10: t10 === null || !loan ? null : (Number(loan.ratePct) - t10) / 100,
  };
}

export function runModel(raw, opts = {}) {
  const m = opts.normalized ? raw : normalizeModel(raw);
  const warnings = [];
  const seen = new Set();
  const warn = (text, where = '') => { if (!seen.has(text)) { seen.add(text); warnings.push({ text, where }); } };

  const H = m.general.holdYears * 12;
  const N = H + 12;                         // a year past the sale, for forward NOI
  const zeros = (n = N + 1) => new Array(n).fill(0);
  const P = m.purchase;

  // ── What is planned, in total ──────────────────────────────────────────
  let plannedSf = 0; let plannedUnits = 0; let existingSf = 0; let existingUnits = 0;
  for (const c of m.components) {
    for (const r of c.units) {
      plannedSf += r.count * r.sf; plannedUnits += r.count;
      if (!r.phaseId) { existingSf += r.count * r.sf; existingUnits += r.count; }
    }
    for (const l of c.leases) { plannedSf += l.sf; if (!l.phaseId) existingSf += l.sf; }
  }

  // ── Variables a person defined, worked out once in order ──────────────
  // The deal's market study, when there is one (engine/market.js). It moves
  // no dollar by itself: it is figures a rule or a formula may read, and
  // things to check. With no study every market figure is "no figure".
  const mkt = opts.market ? marketFigures(opts.market, m, { today: opts.today }) : null;
  const mktMetrics = mkt ? mkt.metrics : NO_MARKET_METRICS;
  const rateMetrics = ratesFigures(opts.rates, m);

  const scope0 = {
    price: P.price, nrsf_planned: plannedSf, units_planned: plannedUnits, nrsf_existing: existingSf, units_existing: existingUnits,
    hold_years: m.general.holdYears, exit_cap: pc(m.exit.capRatePct),
    rent_vs_market: mktMetrics.rent_vs_market ?? 0, sf_per_person: mktMetrics.sf_per_person ?? 0, comp_occ: mktMetrics.comp_occ ?? 0,
    new_supply: mktMetrics.new_supply ?? 0, comp_count: mktMetrics.comp_count ?? 0,
    price_vs_comps: mktMetrics.price_vs_comps ?? 0, comp_cap: mktMetrics.comp_cap ?? 0,
    ...Object.fromEntries(Object.entries(rateMetrics).map(([k, v]) => [k, v ?? 0])),
  };
  const varErrors = {};
  for (const v of m.variables) {
    if (!v.name) continue;
    try { scope0[v.name] = compile(v.value === '' ? '0' : v.value)(scope0); } catch (e) { varErrors[v.id] = e.message; warn(`Variable "${v.name}": ${e.message}`, 'logic'); scope0[v.name] = 0; }
  }

  // ── Phases ────────────────────────────────────────────────────────────
  const phases = m.phases.map((def) => ({ id: def.id, name: def.name, def, start: null, end: null, total: 0, lines: [], byCategory: {}, schedule: null, newSf: 0, newUnits: 0, assessable: 0 }));
  const phaseById = new Map(phases.map((p) => [p.id, p]));
  for (const c of m.components) {
    for (const r of c.units) { const ph = phaseById.get(r.phaseId); if (ph) { ph.newSf += r.count * r.sf; ph.newUnits += r.count; } }
    for (const l of c.leases) { const ph = phaseById.get(l.phaseId); if (ph) { ph.newSf += l.sf; ph.newUnits += 1; } }
  }
  const resolvePhase = (ph, start) => {
    ph.start = start; ph.end = start + ph.def.durationMonths;
    const esc = (1 + pc(m.general.costInflationPct)) ** (start / 12);
    const base = ph.def.budget.map((b) => {
      const k = b.category === 'land' ? 1 : esc;
      if (b.basis === 'fixed') return b.amount * k;
      if (b.basis === 'per_sf') return b.amount * ph.newSf * k;
      if (b.basis === 'per_unit') return b.amount * ph.newUnits * k;
      return null;
    });
    let hardSite = 0;
    ph.def.budget.forEach((b, i) => { if (base[i] !== null && HARD.has(b.category)) hardSite += base[i]; });
    let running = 0;
    ph.lines = ph.def.budget.map((b, i) => {
      let amount = base[i];
      if (b.basis === 'pct_hard') amount = pc(b.amount) * hardSite;
      else if (b.basis === 'pct_subtotal') amount = pc(b.amount) * running;
      running += amount;
      return { id: b.id, label: b.label, category: b.category, timing: b.timing, amount };
    });
    ph.total = running;
    ph.byCategory = {};
    for (const l of ph.lines) ph.byCategory[l.category] = (ph.byCategory[l.category] || 0) + l.amount;
    ph.assessable = ph.total - (ph.byCategory.land || 0);
    ph.schedule = zeros();
    const w = spreadWeights(ph.def.curve, ph.def.durationMonths);
    for (const l of ph.lines) {
      if (l.timing === 'start') { if (ph.start <= N) ph.schedule[ph.start] += l.amount; }
      else if (l.timing === 'end') { if (ph.end <= N) ph.schedule[ph.end] += l.amount; }
      else w.forEach((share, k) => { const at = ph.start + 1 + k; if (at <= N) ph.schedule[at] += l.amount * share; });
    }
  };
  for (const ph of phases) if (ph.def.start.type === 'month') resolvePhase(ph, ph.def.start.month);

  // ── Formulas, compiled once ───────────────────────────────────────────
  const lineErrors = {};
  const compiled = (line, where) => {
    if (line.basis !== 'formula') return null;
    try { return compile(line.formula); } catch (e) { lineErrors[line.id] = e.message; warn(`${line.label || 'A line'}: ${e.message}`, where); return null; }
  };
  const incomeFx = m.otherIncome.map((l) => compiled(l, 'income'));
  const expenseFx = m.expenses.map((l) => compiled(l, 'expenses'));
  const runFx = (fx, line, scope, where) => {
    if (!fx) return 0;
    try { return fx(scope); } catch (e) { if (!lineErrors[line.id]) { lineErrors[line.id] = e.message; warn(`${line.label || 'A line'}: ${e.message}`, where); } return 0; }
  };

  // ── Pass one: operations ──────────────────────────────────────────────
  const M = {
    gpr: zeros(), vacancy: zeros(), ltl: zeros(), concessions: zeros(), badDebt: zeros(), netRent: zeros(), otherIncome: zeros(),
    egi: zeros(), opex: zeros(), noi: zeros(), reserves: zeros(), tax: zeros(),
    availUnits: zeros(), occUnits: zeros(), availSf: zeros(), occSf: zeros(),
  };
  const comps = m.components.map((c) => ({
    id: c.id, name: c.name, type: c.type, mode: c.mode, def: c,
    netRent: zeros(), gpr: zeros(), availUnits: zeros(), occUnits: zeros(), availSf: zeros(), occSf: zeros(), recoveries: zeros(),
    idx: annualIndex(c.rentGrowthPct, c.rentGrowthByYear, N),
    pool: {},
  }));
  for (const c of comps) for (const r of c.def.units) if (r.phaseId) c.pool[r.phaseId] = (c.pool[r.phaseId] || 0) + r.count;
  const incomeLines = m.otherIncome.map((l) => ({ id: l.id, label: l.label, months: zeros(), idx: annualIndex(l.growthPct, null, N) }));
  const expenseLines = m.expenses.map((l) => ({ id: l.id, label: l.label, category: l.category, belowNoi: l.belowNoi, months: zeros(), idx: annualIndex(l.growthPct, null, N) }));
  const recoveryMonths = zeros();
  const defaultOcc0 = m.inPlace.physicalOccPct === null ? null : pc(m.inPlace.physicalOccPct);
  let assessed = P.price * pc(m.tax.assessedPctOfPrice);
  const taxIdx = annualIndex(m.tax.growthPct, null, N);

  for (let mo = 1; mo <= N; mo += 1) {
    const y = Math.ceil(mo / 12);
    let uAvail = 0; let uOcc = 0;           // unit-mix components only
    for (const c of comps) {
      const d = c.def;
      const stab = pc(d.stabilizedOccPct);
      let avail = 0; let occ = 0; let aSf = 0; let oSf = 0; let gpr = 0; let atStreet = 0; let rent = 0;
      if (d.mode === 'units') {
        for (const r of d.units) {
          if (!r.count) continue;
          const ph = r.phaseId ? phaseById.get(r.phaseId) : null;
          if (r.phaseId && !ph) warn(`${r.label || 'A unit type'} is tied to a phase that no longer exists - it is counted as already there.`, 'income');
          if (ph && (ph.end === null || mo <= ph.end)) continue;
          let o;
          if (!ph) {
            const o0 = r.occupied !== null ? Math.min(1, r.occupied / r.count) : (defaultOcc0 === null ? stab : defaultOcc0);
            const x = d.existingRampMonths ? Math.min(1, mo / d.existingRampMonths) : 1;
            o = o0 + (stab - o0) * x;
          } else if (d.leaseUp.method === 'units_per_month') {
            o = Math.min(stab, (d.leaseUp.unitsPerMonth * (mo - ph.end)) / (c.pool[ph.id] || r.count));
          } else {
            o = stab * curveAt(d.leaseUp.curve, (mo - ph.end) / d.leaseUp.months);
          }
          const street = r.streetRate * c.idx[mo];
          let ratio = pc(d.achievedVsStreetPct);
          if (!ph && r.inPlaceRate !== null && r.streetRate > 0) {
            const r0 = r.inPlaceRate / r.streetRate;
            const x = d.markToMarketMonths ? Math.min(1, mo / d.markToMarketMonths) : 1;
            ratio = r0 + (ratio - r0) * x;
          }
          const ou = r.count * o;
          avail += r.count; occ += ou; aSf += r.count * r.sf; oSf += ou * r.sf;
          gpr += r.count * street; atStreet += ou * street; rent += ou * street * ratio;
        }
        const con = rent * pc(d.concessionPct); const bad = rent * pc(d.badDebtPct);
        M.vacancy[mo] += gpr - atStreet; M.ltl[mo] += atStreet - rent; M.concessions[mo] += con; M.badDebt[mo] += bad;
        c.netRent[mo] = rent - con - bad;
        uAvail += avail; uOcc += occ;
      } else {
        let rec = 0;
        for (const l of d.leases) {
          const ph = l.phaseId ? phaseById.get(l.phaseId) : null;
          if (l.phaseId && ph && ph.end === null) continue;
          const s = (ph ? ph.end : 0) + l.startMonth;
          if (mo <= s) continue;
          const k = mo - s;
          if (l.termMonths > 0 && k > l.termMonths && l.afterTerm === 'vacate') continue;
          const bump = (1 + pc(l.escalatorPct)) ** Math.floor((k - 1) / l.escalatorEveryMonths);
          gpr += l.monthlyRent * bump; rec += l.recoveriesMonthly * bump;
          avail += 1; occ += 1; aSf += l.sf; oSf += l.sf;
        }
        const vac = gpr * pc(d.vacancyPct);
        M.vacancy[mo] += vac;
        c.netRent[mo] = gpr - vac;
        c.recoveries[mo] = rec * (1 - pc(d.vacancyPct));
        recoveryMonths[mo] += c.recoveries[mo];
      }
      c.gpr[mo] = gpr; c.availUnits[mo] = avail; c.occUnits[mo] = occ; c.availSf[mo] = aSf; c.occSf[mo] = oSf;
      M.gpr[mo] += gpr; M.netRent[mo] += c.netRent[mo];
      M.availUnits[mo] += avail; M.occUnits[mo] += occ; M.availSf[mo] += aSf; M.occSf[mo] += oSf;
    }

    const scope = {
      ...scope0, month: mo, year: y, gpr: M.gpr[mo], rent: M.netRent[mo],
      units: uAvail, occupied_units: uOcc, occupancy: uAvail ? uOcc / uAvail : 0, nrsf: M.availSf[mo], occupied_sf: M.occSf[mo],
    };

    let other = recoveryMonths[mo];
    m.otherIncome.forEach((l, i) => {
      const c = l.componentId ? comps.find((x) => x.id === l.componentId) : null;
      const g = incomeLines[i].idx[mo];
      let v;
      if (l.basis === 'pct_rent') v = pc(l.amount) * (c ? c.netRent[mo] : M.netRent[mo]);
      else if (l.basis === 'per_occupied_unit') v = l.amount * g * (c ? c.occUnits[mo] : uOcc);
      else if (l.basis === 'per_unit') v = l.amount * g * (c ? c.availUnits[mo] : uAvail);
      else if (l.basis === 'fixed_month') v = l.amount * g;
      else v = runFx(incomeFx[i], l, scope, 'income');
      incomeLines[i].months[mo] = v; other += v;
    });
    M.otherIncome[mo] = other;
    M.egi[mo] = M.netRent[mo] + other;
    scope.other_income = other; scope.egi = M.egi[mo];

    // The property tax rule: the assessed value steps up each year, and a
    // finished phase adds what was built.
    if (mo > 1 && (mo - 1) % 12 === 0) assessed *= 1 + pc(m.tax.growthPct);
    if (m.tax.includeConstruction) for (const ph of phases) if (ph.end !== null && mo === ph.end + 1) assessed += ph.assessable * pc(m.tax.constructionAssessedPct);
    const taxMonth = (m.tax.method === 'manual' ? m.tax.currentTax * taxIdx[mo] : assessed * pc(m.tax.ratePct)) / 12 + m.tax.directAssessments / 12;

    let opex = 0; let reserves = 0;
    m.expenses.forEach((l, i) => {
      const ph = l.phaseId ? phaseById.get(l.phaseId) : null;
      let v = 0;
      const on = mo > l.startMonth && (!l.phaseId || (ph && ph.end !== null && mo > ph.end));
      if (on) {
        const g = expenseLines[i].idx[mo];
        if (l.basis === 'fixed_year') v = (l.amount / 12) * g;
        else if (l.basis === 'pct_egi') v = pc(l.amount) * M.egi[mo];
        else if (l.basis === 'per_sf_year') v = (l.amount * M.availSf[mo] * g) / 12;
        else if (l.basis === 'per_unit_year') v = (l.amount * uAvail * g) / 12;
        else if (l.basis === 'per_occupied_unit') v = l.amount * uOcc * g;
        else if (l.basis === 'property_tax') { v = taxMonth; M.tax[mo] += v; }
        else v = runFx(expenseFx[i], l, scope, 'expenses');
      }
      expenseLines[i].months[mo] = v;
      if (l.belowNoi) reserves += v; else opex += v;
    });
    M.opex[mo] = opex; M.reserves[mo] = reserves; M.noi[mo] = M.egi[mo] - opex;

    // Triggers are read at the end of the month that meets them.
    for (const ph of phases) {
      if (ph.start !== null || ph.def.start.type !== 'trigger') continue;
      const s = ph.def.start;
      const c = s.componentId ? comps.find((x) => x.id === s.componentId) : null;
      const a = c ? c.availUnits[mo] : uAvail; const o = c ? c.occUnits[mo] : uOcc;
      if (a > 0 && o / a >= pc(s.thresholdPct) - 1e-9) resolvePhase(ph, Math.max(mo + s.lagMonths, s.notBeforeMonth));
    }
  }
  for (const ph of phases) {
    if (ph.start === null) warn(`${ph.name} never starts: its trigger is not met during the hold.`, 'build');
    else if (ph.end > H) warn(`${ph.name} finishes after the sale (month ${ph.end} of ${H}). Lengthen the hold or move the phase.`, 'build');
  }

  // When is it stabilized? Every phase done and every unit mix at its target.
  const lastEnd = Math.max(0, ...phases.filter((p) => p.end !== null).map((p) => p.end));
  let stabMonth = null;
  for (let mo = lastEnd + 1; mo <= N - 11; mo += 1) {
    const full = comps.every((c) => c.mode !== 'units' || !c.availUnits[mo] || c.occUnits[mo] / c.availUnits[mo] >= pc(c.def.stabilizedOccPct) * 0.995);
    if (full) { stabMonth = mo; break; }
  }
  const stabilizes = stabMonth !== null;
  if (!stabilizes) { stabMonth = N - 11; warn('The property does not reach its stabilized occupancy during the hold. Stabilized figures use the last year modeled.', 'returns'); }
  const stabEnd = stabMonth + 12;
  const stabilizedNoi = sum(M.noi, stabMonth, stabEnd);

  // ── Pass two: capital ─────────────────────────────────────────────────
  const closing = P.price * pc(P.closingPct) + P.closingFixed;
  const acqFee = P.price * pc(P.acquisitionFeePct);
  const otherCosts = P.otherCosts.reduce((s, r) => s + r.amount, 0);
  const acqUses = P.price + closing + P.dueDiligence + acqFee + P.initialCapex + otherCosts;

  const cons = zeros(H + 1);
  for (const ph of phases) if (ph.schedule) for (let t = 0; t <= H; t += 1) cons[t] += ph.schedule[t];
  const capex = zeros(H + 1);
  for (const x of m.capex) { if (x.month <= H) capex[x.month] += x.amount; else warn(`${x.label || 'A capital item'} falls after the sale and is left out.`, 'build'); }
  const consTotal = sum(cons); const capexTotal = sum(capex);
  const totalCost = acqUses + consTotal + capexTotal;
  const noiY1 = sum(M.noi, 1, 13);

  const L = m.loans.map((def) => ({
    id: def.id, name: def.name, def, funding: def.funding, open: false, closed: false, bal: 0, amount: 0, commitment: 0,
    firstMonth: null, payoffMonth: null, payment: null, amortFrom: null, buildEnd: 0, warnedMaturity: false,
    months: { bal: zeros(H + 1), proceeds: zeros(H + 1), interest: zeros(H + 1), capInt: zeros(H + 1), principal: zeros(H + 1), fee: zeros(H + 1), payoff: zeros(H + 1) },
    linked: null, linkedTotal: 0, equityFirst: 0, equityIn: 0, drawn: 0,
  }));
  const capBySizing = (def, amount, noi) => {
    let a = amount;
    if (def.sizing.dscrMin) a = Math.min(a, maxLoanForDscr({ noi, dscr: def.sizing.dscrMin, ratePct: def.ratePct, amortYears: def.amortYears, interestOnly: !def.amortYears }));
    if (def.sizing.debtYieldMinPct) a = Math.min(a, noi / pc(def.sizing.debtYieldMinPct));
    return Math.max(0, a);
  };
  for (const ln of L) {
    const d = ln.def;
    if (d.funding === 'draws') {
      const linked = (d.phaseIds.length ? d.phaseIds.map((id) => phaseById.get(id)).filter(Boolean) : phases).filter((p) => p.schedule);
      ln.linked = zeros(H + 1);
      for (const ph of linked) for (let t = 0; t <= H; t += 1) ln.linked[t] += ph.schedule[t];
      ln.linkedTotal = sum(ln.linked);
      ln.buildEnd = Math.max(0, ...linked.map((p) => p.end));
      ln.commitment = d.sizing.type === 'fixed' ? Math.min(d.sizing.amount, ln.linkedTotal) : pc(d.sizing.pct) * ln.linkedTotal;
      ln.equityFirst = ln.linkedTotal - ln.commitment;
      if (!linked.length) warn(`${d.name} draws against a build, but there is no phase for it to fund.`, 'capital');
    }
  }

  const debtBal = zeros(H + 1);
  const proceeds = zeros(H + 1); const interest = zeros(H + 1); const principal = zeros(H + 1);
  const fees = zeros(H + 1); const payoff = zeros(H + 1); const capInt = zeros(H + 1);
  const exitNoi = m.exit.noiBasis === 'trailing' ? sum(M.noi, H - 11, H + 1) : sum(M.noi, H + 1, H + 13);
  const exitValue = pc(m.exit.capRatePct) > 0 ? exitNoi / pc(m.exit.capRatePct) : 0;
  if (!(pc(m.exit.capRatePct) > 0)) warn('The exit cap rate is zero, so there is no sale value.', 'capital');

  for (let t = 0; t <= H; t += 1) {
    for (const ln of L) {
      const d = ln.def; const r = pc(d.ratePct) / 12; const X = ln.months;
      // Service what is outstanding.
      if (ln.open && !ln.closed && t > ln.firstMonth) {
        const i = ln.bal * r;
        const building = d.funding === 'draws' && t <= ln.buildEnd;
        if (building && d.interestReserve) { ln.bal += i; X.capInt[t] = i; } else {
          X.interest[t] = i;
          const amortStart = (d.funding === 'draws' ? ln.buildEnd : ln.firstMonth) + d.ioMonths;
          if (d.amortYears > 0 && t > amortStart) {
            if (ln.payment === null) ln.payment = pmt(ln.bal, r, Math.round(d.amortYears * 12));
            const pr = Math.min(ln.bal, Math.max(0, ln.payment - i));
            X.principal[t] = pr; ln.bal -= pr;
          }
        }
        if (d.termMonths > 0 && t > ln.firstMonth + d.termMonths && ln.bal > 1 && !ln.warnedMaturity) {
          ln.warnedMaturity = true;
          warn(`${d.name} comes due in month ${ln.firstMonth + d.termMonths}, before it is paid off. Add a refinance or shorten the hold.`, 'capital');
        }
      }
      // Fund.
      if (d.funding === 'at_close' && t === 0) {
        const base = d.sizing.type === 'fixed' ? d.sizing.amount : pc(d.sizing.pct) * (d.sizing.type === 'ltc' ? acqUses : P.price);
        ln.amount = capBySizing(d, base, noiY1);
        if (ln.amount > 0) { ln.open = true; ln.firstMonth = 0; ln.bal = ln.amount; X.proceeds[0] = ln.amount; X.fee[0] = ln.amount * pc(d.feePct); }
      } else if (d.funding === 'draws' && !ln.closed) {
        const cost = ln.linked[t];
        if (cost > 0) {
          const eq = Math.min(cost, Math.max(0, ln.equityFirst - ln.equityIn));
          ln.equityIn += eq;
          const draw = Math.min(cost - eq, Math.max(0, ln.commitment - ln.drawn));
          if (draw > 0) {
            if (!ln.open) { ln.open = true; ln.firstMonth = t; X.fee[t] = ln.commitment * pc(d.feePct); }
            ln.drawn += draw; ln.bal += draw; ln.amount += draw; X.proceeds[t] = draw;
          }
        }
      } else if (d.funding === 'refi' && t === d.startMonth && t > 0 && t < H) {
        const fwd = sum(M.noi, t + 1, t + 13);
        const cap = pc(d.capRatePct === null ? m.exit.capRatePct : d.capRatePct);
        const value = cap > 0 ? fwd / cap : 0;
        const base = d.sizing.type === 'fixed' ? d.sizing.amount : pc(d.sizing.pct) * (d.sizing.type === 'ltc' ? totalCost : value);
        ln.amount = capBySizing(d, base, fwd);
        ln.value = value;
        if (ln.amount > 0) {
          for (const o of L) {
            if (o === ln || !o.open || o.closed) continue;
            const due = o.bal * (1 + pc(o.def.prepayPct));
            o.months.payoff[t] += due; o.bal = 0; o.closed = true; o.payoffMonth = t;
            o.months.bal[t] = 0;   // it may already have written this month's balance
          }
          ln.open = true; ln.firstMonth = t; ln.bal = ln.amount; X.proceeds[t] = ln.amount; X.fee[t] = ln.amount * pc(d.feePct);
        }
      }
      // The sale pays everything off.
      if (t === H && ln.open && !ln.closed) {
        X.payoff[t] += ln.bal * (1 + pc(d.prepayPct)); ln.bal = 0; ln.closed = true; ln.payoffMonth = t;
      }
      X.bal[t] = ln.bal;
    }
    for (const ln of L) {
      const X = ln.months;
      proceeds[t] += X.proceeds[t]; interest[t] += X.interest[t]; principal[t] += X.principal[t];
      fees[t] += X.fee[t]; payoff[t] += X.payoff[t]; capInt[t] += X.capInt[t]; debtBal[t] += X.bal[t];
    }
  }
  for (const ln of L) {
    if (ln.def.funding === 'refi' && (ln.def.startMonth <= 0 || ln.def.startMonth >= H)) warn(`${ln.def.name} is set for month ${ln.def.startMonth}, outside the hold, so it never funds.`, 'capital');
  }

  const sellingCosts = exitValue * pc(m.exit.sellingCostPct);
  const saleNet = exitValue - sellingCosts;
  const amFee = zeros(H + 1);
  const lev = zeros(H + 1); const unl = zeros(H + 1);
  unl[0] = -(acqUses + P.workingCapital) - cons[0] - capex[0];
  lev[0] = unl[0] + proceeds[0] - fees[0];
  for (let t = 1; t <= H; t += 1) {
    amFee[t] = M.egi[t] * pc(m.equity.assetMgmtPctEgi);
    unl[t] = M.noi[t] - M.reserves[t] - cons[t] - capex[t];
    lev[t] = unl[t] - amFee[t] + proceeds[t] - interest[t] - principal[t] - fees[t] - payoff[t];
  }
  unl[H] += saleNet + P.workingCapital;
  lev[H] += saleNet + P.workingCapital;

  let contributed = 0; let distributed = 0;
  for (const v of lev) { if (v < 0) contributed -= v; else distributed += v; }
  const wf = runWaterfall(lev, m.equity);

  // ── Years ─────────────────────────────────────────────────────────────
  const years = [];
  let equityToDate = Math.max(0, -lev[0]);
  for (let y = 1; y <= m.general.holdYears + 1; y += 1) {
    const a = (y - 1) * 12 + 1; const b = y * 12 + 1;
    const inHold = y <= m.general.holdYears;
    const ds = inHold ? sum(interest, a, b) + sum(principal, a, b) : 0;
    const noi = sum(M.noi, a, b);
    const avail = sum(M.availUnits, a, b); const occ = sum(M.occUnits, a, b);
    const aSf = sum(M.availSf, a, b); const oSf = sum(M.occSf, a, b);
    const cfOps = inHold ? noi - sum(M.reserves, a, b) - sum(amFee, a, b) - ds : 0;
    if (inHold) for (let t = a; t < b; t += 1) if (lev[t] < 0) equityToDate -= lev[t];
    years.push({
      y, forward: !inHold,
      gpr: sum(M.gpr, a, b), vacancy: sum(M.vacancy, a, b), ltl: sum(M.ltl, a, b), concessions: sum(M.concessions, a, b), badDebt: sum(M.badDebt, a, b),
      netRent: sum(M.netRent, a, b), otherIncome: sum(M.otherIncome, a, b), egi: sum(M.egi, a, b), opex: sum(M.opex, a, b), noi,
      reserves: sum(M.reserves, a, b), tax: sum(M.tax, a, b),
      cons: inHold ? sum(cons, a, b) : 0, capex: inHold ? sum(capex, a, b) : 0,
      interest: inHold ? sum(interest, a, b) : 0, principal: inHold ? sum(principal, a, b) : 0, debtService: ds,
      amFee: inHold ? sum(amFee, a, b) : 0, cfOps,
      lev: inHold ? sum(lev, a, b) : 0, unl: inHold ? sum(unl, a, b) : 0,
      occPct: avail ? occ / avail : (aSf ? oSf / aSf : 0), occSfPct: aSf ? oSf / aSf : 0,
      availSf: M.availSf[b - 1], availUnits: M.availUnits[b - 1],
      dscr: ds > 0 ? noi / ds : null, debtBal: inHold ? debtBal[b - 1] : 0,
      coc: inHold && equityToDate > 0 ? cfOps / equityToDate : null,
      recoveries: sum(recoveryMonths, a, b),
      income: Object.fromEntries(incomeLines.map((l) => [l.id, sum(l.months, a, b)])),
      expense: Object.fromEntries(expenseLines.map((l) => [l.id, sum(l.months, a, b)])),
      comp: Object.fromEntries(comps.map((c) => [c.id, sum(c.netRent, a, b)])),
    });
  }
  const holdYears = years.filter((y) => !y.forward);

  // ── Sources and uses ──────────────────────────────────────────────────
  const firstDebt = L.filter((l) => l.def.funding !== 'refi' && l.amount > 0);
  const debtFunded = firstDebt.reduce((s, l) => s + l.amount + sum(l.months.capInt), 0);
  const feeTotal = firstDebt.reduce((s, l) => s + sum(l.months.fee), 0);
  const capIntTotal = firstDebt.reduce((s, l) => s + sum(l.months.capInt), 0);
  const uses = [
    { key: 'price', label: 'Purchase Price', amount: P.price },
    { key: 'closing', label: 'Closing Costs and Due Diligence', amount: closing + P.dueDiligence + otherCosts },
    { key: 'acq_fee', label: 'Acquisition Fee', amount: acqFee },
    { key: 'initial', label: 'Day-One Repairs and Capital', amount: P.initialCapex },
  ];
  const catTotals = {};
  for (const ph of phases) if (ph.schedule) for (const [k, v] of Object.entries(ph.byCategory)) catTotals[k] = (catTotals[k] || 0) + v;
  const CAT_LABEL = { land: 'Land', site: 'Site Work', hard: 'Hard Costs', soft: 'Soft Costs', ffe: 'Equipment and Systems', fees: 'Development Fees', contingency: 'Contingency', other: 'Other Construction' };
  for (const k of Object.keys(CAT_LABEL)) if (catTotals[k]) uses.push({ key: `c_${k}`, label: CAT_LABEL[k], amount: catTotals[k] });
  uses.push({ key: 'capex', label: 'Scheduled Capital Items', amount: capexTotal });
  uses.push({ key: 'fin', label: 'Loan Fees', amount: feeTotal });
  uses.push({ key: 'capint', label: 'Interest Added to the Loan', amount: capIntTotal });
  uses.push({ key: 'wc', label: 'Working Capital', amount: P.workingCapital });
  const itemized = uses.reduce((s, u) => s + u.amount, 0);
  const sources = firstDebt.map((l) => ({ key: l.id, label: l.name, amount: l.amount + sum(l.months.capInt) }));
  sources.push({ key: 'lp', label: 'Investor Equity', amount: contributed * pc(m.equity.lpPct) });
  sources.push({ key: 'gp', label: 'Sponsor Equity', amount: contributed * (1 - pc(m.equity.lpPct)) });
  const gap = debtFunded + contributed - itemized;
  if (gap > 1) uses.push({ key: 'carry', label: 'Carry and Operating Shortfalls', amount: gap });
  else if (gap < -1) sources.push({ key: 'ops', label: 'Paid From Operations', amount: -gap });
  const su = {
    uses: uses.filter((u) => Math.abs(u.amount) > 0.5), sources: sources.filter((s) => Math.abs(s.amount) > 0.5),
    total: Math.max(itemized, debtFunded + contributed),
  };

  // ── Metrics ───────────────────────────────────────────────────────────
  const sA = Math.min(stabMonth, H - 11 > 0 ? H - 11 : 1); const sB = sA + 12;   // the stabilized year, kept inside the hold
  const dsStab = sum(interest, sA, sB) + sum(principal, sA, sB);
  const opexStab = sum(M.opex, stabMonth, stabEnd);
  const potentialStab = sum(M.gpr, stabMonth, stabEnd) + sum(M.otherIncome, stabMonth, stabEnd);
  const cfStab = sum(M.noi, sA, sB) - sum(M.reserves, sA, sB) - sum(amFee, sA, sB) - dsStab;
  let equityAtStab = 0;
  for (let t = 0; t < sB && t <= H; t += 1) if (lev[t] < 0) equityAtStab -= lev[t];
  const stabYear = Math.ceil(stabMonth / 12);
  const dscrYears = holdYears.filter((y) => y.dscr !== null && (!stabilizes || y.y >= Math.min(stabYear, m.general.holdYears)));
  // The most owed at one time, every loan together; and the most owed on the
  // loans that paid for the deal (a later cash-out refinance is not a cost).
  const peakDebt = Math.max(0, ...debtBal);
  let costDebt = 0;
  for (let t = 0; t <= H; t += 1) costDebt = Math.max(costDebt, firstDebt.reduce((s, l) => s + l.months.bal[t], 0));
  const balAtStab = debtBal[Math.min(H, sA)] || 0;
  const metrics = {
    levered_irr: irrAnnual(lev), unlevered_irr: irrAnnual(unl),
    equity_multiple: contributed > 0 ? distributed / contributed : null,
    yoc: totalCost > 0 ? stabilizedNoi / totalCost : null,
    cap_in: P.price > 0 ? noiY1 / P.price : null,
    cap_broker: P.price > 0 && m.inPlace.brokerNoi ? m.inPlace.brokerNoi / P.price : null,
    cap_t12: P.price > 0 && (m.inPlace.t12Revenue || m.inPlace.t12Expenses) ? (m.inPlace.t12Revenue - m.inPlace.t12Expenses) / P.price : null,
    dev_spread: totalCost > 0 ? stabilizedNoi / totalCost - pc(m.exit.capRatePct) : null,
    dscr_min: dscrYears.length ? Math.min(...dscrYears.map((y) => y.dscr)) : null,
    dscr_stab: dsStab > 0 ? sum(M.noi, sA, sB) / dsStab : null,
    coc_stab: equityAtStab > 0 ? cfStab / equityAtStab : null,
    debt_yield: balAtStab > 0 ? stabilizedNoi / balAtStab : null,
    ltc: totalCost > 0 ? costDebt / totalCost : null,
    breakeven_occ: potentialStab > 0 ? (opexStab + dsStab) / potentialStab : null,
    equity: contributed, distributed, profit: distributed - contributed,
    stabilized_noi: stabilizedNoi, noi_y1: noiY1, total_cost: totalCost,
    price_per_sf: ourPricePerSf(m),       // one rule, shared with the comparable sales (market.js)
    price_per_unit: existingUnits > 0 ? P.price / existingUnits : null,
    cost_per_sf: plannedSf > 0 ? totalCost / plannedSf : null,
    lp_irr: wf.lpIrr, lp_multiple: wf.lpMultiple, gp_irr: wf.gpIrr, gp_multiple: wf.gpMultiple, promote: wf.promote,
    stab_month: stabilizes ? stabMonth : null,
    npv: npv(monthlyOf(pc(m.general.discountRatePct)), lev),
    stabilized_value: pc(m.exit.capRatePct) > 0 ? stabilizedNoi / pc(m.exit.capRatePct) : null,
    exit_value: exitValue, debt: peakDebt, nrsf: plannedSf, units: plannedUnits, price: P.price,
    expense_ratio: years[0]?.egi > 0 ? years[0].opex / years[0].egi : null,
    rent_vs_market: mktMetrics.rent_vs_market, sf_per_person: mktMetrics.sf_per_person, comp_occ: mktMetrics.comp_occ,
    new_supply: mktMetrics.new_supply, price_vs_comps: mktMetrics.price_vs_comps, comp_cap: mktMetrics.comp_cap,
    ...rateMetrics,
  };
  if (mkt) for (const w of mkt.warnings) warn(w.text, w.where);

  // Custom metrics read everything above, year figures and the variables.
  const mscope = { ...scope0 };
  for (const def of METRICS) mscope[def.key] = metrics[def.key] ?? 0;
  Object.assign(mscope, { exit_value: exitValue, debt: peakDebt, nrsf: plannedSf, units: plannedUnits, distributed, stabilized_value: metrics.stabilized_value ?? 0, npv: metrics.npv });
  for (const y of holdYears) Object.assign(mscope, { [`noi_y${y.y}`]: y.noi, [`egi_y${y.y}`]: y.egi, [`cf_y${y.y}`]: y.cfOps, [`ds_y${y.y}`]: y.debtService, [`occ_y${y.y}`]: y.occPct });
  const custom = m.metrics.map((c) => {
    if (!c.formula.trim()) return { id: c.id, label: c.label, fmt: c.fmt, value: null, error: '' };
    try { return { id: c.id, label: c.label, fmt: c.fmt, value: compile(c.formula)(mscope), error: '' }; } catch (e) { return { id: c.id, label: c.label, fmt: c.fmt, value: null, error: e.message }; }
  });

  return {
    model: m, warnings, H, N, stabMonth: stabilizes ? stabMonth : null, stabilizes,
    months: { ...M, cons, capex, interest, principal, proceeds, fees, payoff, capInt, amFee, lev, unl, debtBal, recoveries: recoveryMonths },
    lines: {
      income: incomeLines, expense: expenseLines,
      components: comps.map((c) => ({ id: c.id, name: c.name, type: c.type, mode: c.mode, netRent: c.netRent, gpr: c.gpr, availUnits: c.availUnits, occUnits: c.occUnits, availSf: c.availSf, occSf: c.occSf, recoveries: c.recoveries })),
    },
    years, holdYears,
    phases: phases.map(({ def, schedule, ...p }) => ({ ...p, resolved: p.start !== null, trigger: def.start.type === 'trigger', durationMonths: def.durationMonths, schedule })),
    loans: L.map((l) => ({
      id: l.id, name: l.name, funding: l.funding, amount: l.amount, commitment: l.commitment, value: l.value || null, ratePct: l.def.ratePct,
      firstMonth: l.firstMonth, payoffMonth: l.payoffMonth, fee: sum(l.months.fee), capInt: sum(l.months.capInt),
      interestPaid: sum(l.months.interest), principalPaid: sum(l.months.principal), paidOff: sum(l.months.payoff), months: l.months,
    })),
    su, acq: { price: P.price, closing, dueDiligence: P.dueDiligence, acqFee, initialCapex: P.initialCapex, otherCosts, acqUses, consTotal, capexTotal, totalCost },
    exit: { noi: exitNoi, value: exitValue, sellingCosts, payoff: payoff[H], net: saleNet - payoff[H] },
    equity: { contributed, distributed }, waterfall: wf, metrics, custom, lineErrors, varErrors, scope: mscope,
    sizes: { plannedSf, plannedUnits, existingSf, existingUnits },
    market: mkt,
    ratesAsOf: rateMetrics.t10_today === null ? null : (opts.rates?.asOf || null),
  };
}
