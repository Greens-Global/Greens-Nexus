import { describe, it, expect } from 'vitest';
import { compile, evaluate, slugName, tryCompile } from './expr.js';
import { irr, irrAnnual, pmt, npv, spreadWeights, maxLoanForDscr } from './finance.js';
import { normalizeModel } from './defaults.js';
import { runModel } from './run.js';
import { runWaterfall } from './waterfall.js';
import { analyze, evaluateCriteria, maxPassingPrice, priceFor, sensitivityGrid, tornado, headline, verdictFor } from './analyze.js';
import { STARTERS, buildStarter } from './starters.js';

const near = (a, b, tol = 0.01) => expect(Math.abs(a - b)).toBeLessThan(tol);

// 100 units of 100 sq ft at $100, held flat at 90% - every figure can be
// worked out by hand: $9,000 a month, $108,000 a year.
const flat = (over = {}) => normalizeModel({
  general: { holdYears: 5, costInflationPct: 0 },
  purchase: { price: 1200000, closingPct: 0 },
  components: [{
    id: 'k1', type: 'self_storage', stabilizedOccPct: 90, existingRampMonths: 0, rentGrowthPct: 0, concessionPct: 0, badDebtPct: 0, markToMarketMonths: 0,
    units: [{ id: 'u1', label: '10x10', count: 100, sf: 100, occupied: 90, inPlaceRate: 100, streetRate: 100 }],
  }],
  expenses: [], otherIncome: [], loans: [], criteria: [],
  exit: { capRatePct: 9, sellingCostPct: 0 }, equity: { lpPct: 90, assetMgmtPctEgi: 0 },
  ...over,
});

describe('formulas', () => {
  it('does arithmetic with the usual precedence', () => {
    expect(compile('1 + 2 * 3')()).toBe(7);
    expect(compile('(1 + 2) * 3')()).toBe(9);
    expect(compile('-2 ^ 2')()).toBe(-4);
    expect(compile('2 ^ 3 ^ 2')()).toBe(512);
    expect(compile('=10 / 4')()).toBe(2.5);
  });
  it('reads percents, names and functions', () => {
    expect(compile('egi * 6%')({ egi: 1000 })).toBeCloseTo(60);
    expect(compile('if(occupancy > 0.85, 1500, 0)')({ occupancy: 0.9 })).toBe(1500);
    expect(compile('if(occupancy > 0.85 and year >= 2, 1, 0)')({ occupancy: 0.9, year: 1 })).toBe(0);
    expect(compile('max(1, min(5, 9)) + round(2.345, 2)')()).toBeCloseTo(7.35);
    expect(compile('not (1 > 2) or 0')()).toBe(1);
  });
  it('says what is wrong instead of guessing', () => {
    expect(tryCompile('1 +').error).toBeTruthy();
    expect(tryCompile('nope(1)').error).toMatch(/no function/);
    expect(evaluate('unknown_name * 2', {}).error).toMatch(/unknown_name/);
    expect(evaluate('1 / 0', {}).error).toMatch(/number/);
    expect(tryCompile('window.alert(1)').error).toBeTruthy();
  });
  it('makes a safe name from a label', () => {
    expect(slugName('Rent Bump %')).toBe('rent_bump');
    expect(slugName('2nd Phase')).toBe('v_2nd_phase');
  });
});

describe('finance', () => {
  it('finds a simple IRR and none where there is none', () => {
    near(irr([-100, 110]), 0.1, 1e-6);
    near(irrAnnual([-1200000, ...new Array(59).fill(9000), 9000 + 1200000]), 1.0075 ** 12 - 1, 1e-6);
    expect(irr([100, 100])).toBeNull();
    expect(irr([-100, 0])).toBeNull();
  });
  it('prices a level payment and its present value', () => {
    near(pmt(100000, 0.005, 360), 599.55, 0.01);
    near(npv(0.005, [0, ...new Array(360).fill(pmt(100000, 0.005, 360))]), 100000, 0.01);
    near(spreadWeights('s_curve', 7).reduce((a, b) => a + b, 0), 1, 1e-9);
    near(maxLoanForDscr({ noi: 120000, dscr: 1.25, ratePct: 6, amortYears: 0 }), 1600000, 1);
  });
});

describe('the engine, by hand', () => {
  it('prices a flat, stabilized property', () => {
    const r = runModel(flat());
    near(r.metrics.noi_y1, 108000);
    near(r.metrics.cap_in, 0.09, 1e-9);
    near(r.exit.value, 1200000);
    near(r.metrics.unlevered_irr, 1.0075 ** 12 - 1, 1e-6);
    near(r.metrics.levered_irr, r.metrics.unlevered_irr, 1e-9);
    near(r.metrics.equity, 1200000);
    near(r.metrics.yoc, 0.09, 1e-9);
    expect(r.stabMonth).toBe(1);
    expect(r.warnings).toEqual([]);
  });

  it('levers it with an interest-only loan', () => {
    const r = runModel(flat({ loans: [{ funding: 'at_close', sizing: { type: 'ltv', pct: 50 }, ratePct: 6, ioMonths: 0, amortYears: 0, feePct: 0 }] }));
    near(r.loans[0].amount, 600000);
    near(r.years[0].debtService, 36000);
    near(r.metrics.equity, 600000);
    near(r.metrics.levered_irr, 1.01 ** 12 - 1, 1e-6);
    near(r.metrics.dscr_min, 3, 1e-9);
    near(r.exit.payoff, 600000);
    near(r.metrics.ltc, 0.5, 1e-9);
  });

  it('caps a loan by its DSCR test and amortizes it', () => {
    const r = runModel(flat({ loans: [{ funding: 'at_close', sizing: { type: 'ltv', pct: 90, dscrMin: 2 }, ratePct: 6, ioMonths: 0, amortYears: 0, feePct: 0 }] }));
    near(r.loans[0].amount, 108000 / 2 / 0.06, 1);          // not 90% of the price
    const a = runModel(flat({ loans: [{ funding: 'at_close', sizing: { type: 'fixed', amount: 600000 }, ratePct: 6, ioMonths: 0, amortYears: 30, feePct: 0 }] }));
    near(a.years[0].debtService, pmt(600000, 0.005, 360) * 12, 0.5);
    expect(a.loans[0].months.bal[12]).toBeLessThan(600000);
    near(a.loans[0].months.bal[12] + a.years[0].principal, 600000, 0.5);
  });

  it('grows rents once a year and fills what is empty', () => {
    const g = runModel(flat({ components: [{ ...flat().components[0], rentGrowthPct: 3, rentGrowthByYear: [null, 10] }] }));
    near(g.years[1].noi, 108000 * 1.03, 0.5);
    near(g.years[2].noi, 108000 * 1.03 * 1.1, 0.5);
    const f = runModel(flat({ components: [{ ...flat().components[0], units: [{ ...flat().components[0].units[0], occupied: 60 }], existingRampMonths: 12 }] }));
    near(f.months.occUnits[6], 75, 1e-6);                       // halfway from 60 to 90
    near(f.months.occUnits[12], 90, 1e-6);
    expect(f.stabMonth).toBe(12);
  });

  it('closes the gap between in-place and street rents', () => {
    const c = flat().components[0];
    const r = runModel(flat({ components: [{ ...c, markToMarketMonths: 10, units: [{ ...c.units[0], inPlaceRate: 80 }] }] }));
    near(r.months.netRent[1], 90 * 100 * 0.82, 1e-6);
    near(r.months.netRent[10], 9000, 1e-6);
    near(r.months.ltl[1], 90 * 100 * 0.18, 1e-6);
  });

  it('adds other income and expenses on each basis, and the tax rule', () => {
    const r = runModel(flat({
      otherIncome: [{ id: 'i1', label: 'Fees', basis: 'pct_rent', amount: 10 }, { id: 'i2', label: 'Plans', basis: 'per_occupied_unit', amount: 10, growthPct: 0 }],
      expenses: [
        { id: 'e1', label: 'Mgmt', basis: 'pct_egi', amount: 5 },
        { id: 'e2', label: 'Payroll', basis: 'fixed_year', amount: 12000, growthPct: 0 },
        { id: 'e3', label: 'Insurance', basis: 'per_sf_year', amount: 1.2, growthPct: 0 },
        { id: 'e4', label: 'Taxes', basis: 'property_tax' },
        { id: 'e5', label: 'Reserve', basis: 'fixed_year', amount: 6000, growthPct: 0, belowNoi: true },
        { id: 'e6', label: 'Custom', basis: 'formula', formula: 'if(month <= 6, 100, 0)' },
      ],
      tax: { method: 'reassess', ratePct: 1, growthPct: 2, assessedPctOfPrice: 100 },
    }));
    const egi = 9000 + 900 + 900;
    near(r.months.egi[1], egi);
    near(r.months.opex[1], egi * 0.05 + 1000 + 1000 + 1000 + 100);
    near(r.months.reserves[1], 500);
    near(r.years[0].expense.e6, 600);
    near(r.years[0].tax, 12000);
    near(r.years[1].tax, 12240);                                 // the assessed value grew 2%
  });

  it('builds a phase: budget, schedule and the units it delivers', () => {
    const c = flat().components[0];
    const m = flat({
      general: { holdYears: 5, costInflationPct: 0 },
      components: [{ ...c, leaseUp: { method: 'months', months: 10, curve: 'linear' }, units: [c.units[0], { id: 'u2', label: 'New', count: 50, sf: 200, streetRate: 200, phaseId: 'p1' }] }],
      phases: [{
        id: 'p1', name: 'Phase 1', start: { type: 'month', month: 2 }, durationMonths: 4, curve: 'straight',
        budget: [
          { id: 'b1', label: 'Land', category: 'land', basis: 'fixed', amount: 100000, timing: 'start' },
          { id: 'b2', label: 'Hard', category: 'hard', basis: 'per_sf', amount: 50 },
          { id: 'b3', label: 'Soft', category: 'soft', basis: 'pct_hard', amount: 10 },
          { id: 'b4', label: 'Contingency', category: 'contingency', basis: 'pct_subtotal', amount: 5 },
        ],
      }],
    });
    const r = runModel(m);
    const ph = r.phases[0];
    near(ph.total, (100000 + 500000 + 50000) * 1.05);
    expect([ph.start, ph.end]).toEqual([2, 6]);
    near(r.months.cons[2], 100000);
    near(r.months.cons[3], (500000 + 50000 + 32500) / 4);
    near(r.months.cons.reduce((a, b) => a + b, 0), ph.total);
    expect(r.months.availUnits[6]).toBe(100);
    expect(r.months.availUnits[7]).toBe(150);
    near(r.months.occUnits[7], 90 + 50 * 0.9 * 0.1, 1e-6);       // one month into a ten-month lease-up
    near(r.months.occUnits[16], 135, 1e-6);
    expect(r.stabMonth).toBe(16);
    near(r.metrics.total_cost, 1200000 + ph.total);
  });

  it('starts a phase when its trigger is met, and warns when it never is', () => {
    const c = flat().components[0];
    const withTrigger = (thresholdPct) => runModel(flat({
      components: [{ ...c, existingRampMonths: 10, units: [{ ...c.units[0], occupied: 70 }, { id: 'u2', label: 'New', count: 10, sf: 100, streetRate: 100, phaseId: 'p1' }] }],
      phases: [{ id: 'p1', name: 'Phase 2', start: { type: 'trigger', componentId: 'k1', thresholdPct, lagMonths: 2 }, durationMonths: 3, budget: [{ label: 'Hard', category: 'hard', basis: 'fixed', amount: 90000 }] }],
    }));
    const r = withTrigger(80);                                   // 70% -> 90% over 10 months reaches 80% in month 5
    expect(r.phases[0].start).toBe(7);
    expect(r.phases[0].end).toBe(10);
    const never = withTrigger(95);
    expect(never.phases[0].resolved).toBe(false);
    expect(never.warnings.some((w) => /never starts/.test(w.text))).toBe(true);
    near(never.metrics.total_cost, 1200000);
  });

  it('inflates a later phase and adds what was built to the tax roll', () => {
    const p = (month) => runModel(flat({
      general: { holdYears: 5, costInflationPct: 10 },
      expenses: [{ id: 'e4', label: 'Taxes', basis: 'property_tax' }],
      tax: { method: 'reassess', ratePct: 1, growthPct: 0, assessedPctOfPrice: 100 },
      phases: [{ id: 'p1', name: 'P', start: { type: 'month', month }, durationMonths: 2, budget: [{ label: 'Hard', category: 'hard', basis: 'fixed', amount: 100000 }, { label: 'Land', category: 'land', basis: 'fixed', amount: 50000 }] }],
    }));
    near(p(0).phases[0].total, 150000);
    near(p(12).phases[0].total, 110000 + 50000);                 // land is not inflated
    near(p(0).months.tax[2], 1000);
    near(p(0).months.tax[3], 1000 + (100000 * 0.01) / 12);        // the improvements, not the land
  });

  it('draws a construction loan after our share and adds its interest to the balance', () => {
    const m = flat({
      phases: [{ id: 'p1', name: 'P', start: { type: 'month', month: 0 }, durationMonths: 4, curve: 'straight', budget: [{ label: 'Hard', category: 'hard', basis: 'fixed', amount: 400000 }] }],
      loans: [{ id: 'n1', name: 'Build', funding: 'draws', sizing: { type: 'ltc', pct: 50 }, ratePct: 12, ioMonths: 0, amortYears: 0, feePct: 1, interestReserve: true }],
    });
    const r = runModel(m);
    const ln = r.loans[0];
    near(ln.commitment, 200000);
    expect(ln.firstMonth).toBe(3);                               // months 1-2 are our half
    near(ln.months.proceeds[3] + ln.months.proceeds[4], 200000);
    near(ln.months.capInt[4], 1000);                             // 1% on the first draw
    near(ln.months.bal[4], 201000);
    near(ln.fee, 2000);
    near(ln.months.interest[5], 2010);                           // paid in cash once the build is done
    near(ln.paidOff, 201000);
    const su = r.su;
    near(su.uses.reduce((s, u) => s + u.amount, 0), su.sources.reduce((s, x) => s + x.amount, 0), 1);
  });

  it('refinances: pays off what is owed and sends the rest out', () => {
    const r = runModel(flat({
      loans: [
        { id: 'a', name: 'First', funding: 'at_close', sizing: { type: 'fixed', amount: 500000 }, ratePct: 6, amortYears: 0, feePct: 0, prepayPct: 1 },
        { id: 'b', name: 'Perm', funding: 'refi', startMonth: 24, sizing: { type: 'ltv', pct: 75 }, ratePct: 6, amortYears: 0, feePct: 0 },
      ],
    }));
    const [first, perm] = r.loans;
    near(perm.value, 1200000);
    near(perm.amount, 900000);
    expect(first.payoffMonth).toBe(24);
    near(first.paidOff, 505000);
    near(r.months.lev[24], 9000 - 2500 + 900000 - 505000);
    // The month of the refinance owes the new loan only, never both.
    near(r.months.debtBal[24], 900000);
    near(r.months.debtBal[23], 500000);
    near(r.months.debtBal[25], 900000);
    near(r.exit.payoff, 900000);
    expect(runModel(flat({ loans: [{ funding: 'refi', startMonth: 90 }] })).warnings.some((w) => /outside the hold/.test(w.text))).toBe(true);
  });

  it('keeps sources equal to uses and warns about a loan that comes due early', () => {
    const r = runModel(flat({ loans: [{ name: 'Bridge', funding: 'at_close', sizing: { type: 'ltv', pct: 60 }, ratePct: 7, amortYears: 0, termMonths: 24 }] }));
    near(r.su.uses.reduce((s, u) => s + u.amount, 0), r.su.sources.reduce((s, x) => s + x.amount, 0), 1);
    expect(r.warnings.some((w) => /comes due in month 24/.test(w.text))).toBe(true);
  });

  it('reads leases: steps, a term that ends and what is billed back', () => {
    const r = runModel(flat({
      components: [{
        id: 'k2', type: 'office', vacancyPct: 10,
        leases: [
          { id: 'l1', label: 'Tower', monthlyRent: 1000, escalatorPct: 10, escalatorEveryMonths: 12 },
          { id: 'l2', label: 'Suite', sf: 500, monthlyRent: 2000, termMonths: 6, afterTerm: 'vacate', escalatorPct: 0, recoveriesMonthly: 100 },
        ],
      }],
    }));
    near(r.months.gpr[1], 3000);
    near(r.months.netRent[1], 2700);
    near(r.months.otherIncome[1], 90);
    near(r.months.gpr[7], 1000);
    near(r.months.gpr[13], 1100);
  });

  it('works out variables, custom metrics and formula errors', () => {
    const r = runModel(flat({
      variables: [{ id: 'v1', name: 'fee', value: '250' }, { id: 'v2', name: 'double_fee', value: 'fee * 2' }, { id: 'v3', name: 'bad', value: 'nope +' }],
      otherIncome: [{ id: 'i1', label: 'Custom', basis: 'formula', formula: 'double_fee' }, { id: 'i2', label: 'Broken', basis: 'formula', formula: 'missing_thing' }],
      metrics: [{ id: 'm1', label: 'NOI per Unit', formula: 'noi_y1 / units', fmt: 'money' }, { id: 'm2', label: 'Bad', formula: 'zzz', fmt: 'num' }],
    }));
    near(r.months.otherIncome[1], 500);
    expect(r.lineErrors.i2).toMatch(/missing_thing/);
    expect(r.varErrors.v3).toBeTruthy();
    near(r.custom[0].value, (108000 + 6000) / 100);
    expect(r.custom[1].error).toMatch(/zzz/);
    expect(r.warnings.length).toBeGreaterThanOrEqual(2);
  });
});

describe('the waterfall', () => {
  it('splits by ownership when there is no promote', () => {
    const w = runWaterfall([-1000, 0, 1500], { lpPct: 90, tiers: [{ hurdlePct: null, promotePct: 0 }] });
    near(w.lpIn, 900); near(w.lpOut, 1350); near(w.gpOut, 150); expect(w.promote).toBe(0);
  });
  it('pays the hurdle first and the promote after it', () => {
    // One year, 12% hurdle: investors are owed 100 x 1.12 = 112 before any promote.
    const lev = [-100, ...new Array(11).fill(0), 212];
    const w = runWaterfall(lev, { lpPct: 100, tiers: [{ hurdlePct: 12, promotePct: 0 }, { hurdlePct: null, promotePct: 20 }] });
    near(w.tiers[0].paid, 112, 1e-6);
    near(w.promote, 20, 1e-6);
    near(w.lpOut, 192, 1e-6);
    near(w.lpOut + w.gpOut, 212, 1e-9);
  });
  it('never loses a dollar', () => {
    const r = runModel(buildStarter('storage_expansion'));
    r.months.lev.forEach((v, t) => near(r.waterfall.lp[t] + r.waterfall.gp[t], v, 1e-6));
    expect(r.waterfall.lpIrr).toBeLessThanOrEqual(r.metrics.levered_irr + 1e-9);
  });
});

describe('judging a deal', () => {
  const rules = [{ id: 'c1', metric: 'cap_in', op: '>=', value: 10, must: true }, { id: 'c2', metric: 'equity_multiple', op: '>=', value: 99, must: false }];
  it('checks the rules and finds the price that passes', () => {
    const a = analyze(flat({ criteria: rules }));
    expect(a.verdict.verdict).toBe('lower');
    expect(a.verdict.failing.map((f) => f.metric)).toEqual(['cap_in']);
    expect(a.verdict.targetPrice).toBe(1080000);                 // 108,000 / 10%
    expect(evaluateCriteria(a).find((c) => c.id === 'c2').pass).toBe(false);
    expect(analyze(flat({ criteria: [{ ...rules[0], value: 8 }] })).verdict.verdict).toBe('pursue');
    expect(analyze(flat({ criteria: [{ id: 'c', metric: 'cap_in', op: '>=', value: 40, must: true }] })).verdict.verdict).toBe('pass');
    expect(analyze(flat()).verdict.verdict).toBe('none');
    expect(maxPassingPrice(normalizeModel(flat({ criteria: rules })))).toBe(1080000);
  });
  it('solves for a price, and tables move one thing at a time', () => {
    const m = flat();
    expect(priceFor(m, 'cap_in', 12)).toBe(900000);
    const g = sensitivityGrid(m, { x: { key: 'price' }, y: { key: 'exit_cap' }, metric: 'unlevered_irr' });
    expect(g.rows.length).toBe(5); expect(g.rows[0].length).toBe(5);
    near(g.rows[2][2], runModel(m).metrics.unlevered_irr * 100, 1e-9);
    expect(g.rows[2][0]).toBeGreaterThan(g.rows[2][4]);            // a lower price returns more
    expect(g.rows[0][2]).toBeGreaterThan(g.rows[4][2]);            // a lower exit cap returns more
    const t = tornado(m, 'unlevered_irr');
    expect(t.rows[0].swing).toBeGreaterThanOrEqual(t.rows[t.rows.length - 1].swing);
    expect(t.rows.some((r) => r.key === 'build_cost')).toBe(false);
  });
});

describe('starters', () => {
  it.each(STARTERS.map((s) => [s.key]))('%s runs clean and makes sense', (key) => {
    const a = analyze(buildStarter(key, { state: 'CA' }));
    expect(a.warnings.map((w) => w.text)).toEqual([]);
    if (key === 'blank') return;
    for (const k of ['levered_irr', 'unlevered_irr', 'equity_multiple', 'yoc', 'stabilized_noi', 'equity']) expect(Number.isFinite(a.metrics[k]), k).toBe(true);
    expect(a.metrics.levered_irr).toBeGreaterThan(0);
    expect(a.metrics.levered_irr).toBeLessThan(0.6);
    expect(a.metrics.yoc).toBeGreaterThan(0.03);
    near(a.su.uses.reduce((s, u) => s + u.amount, 0), a.su.sources.reduce((s, x) => s + x.amount, 0), 2);
    const h = headline(a);
    expect(h.verdict).toBe(verdictFor(a).verdict);
    expect(JSON.stringify(h)).not.toMatch(/NaN|Infinity/);
  });
  it('starts the second RV phase off the first one filling', () => {
    const a = analyze(buildStarter('rv_ground_up'));
    const [p1, p2] = a.phases;
    expect(p2.trigger).toBe(true);
    expect(p2.start).toBeGreaterThan(p1.end);
  });
});
