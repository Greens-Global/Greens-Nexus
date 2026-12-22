// Underwriting: the shape of a model, the lists its screens offer, and
// `normalizeModel`, which makes any stored model safe to run (a model saved
// by an older build, a library item applied to a newer one). Percents are
// kept the way a person types them - 6.5 means 6.5% - and only the engine
// divides by 100. Money is whole dollars; months count from the close
// (month 0 = the day of closing, month 1 = the first month owned).

export const MODEL_VERSION = 1;

let seq = 0;
export const uid = (p = 'x') => {
  seq += 1;
  return `${p}${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
};

// What a piece of income can be. `mode` says how it is entered: `units` is a
// unit mix that fills up (storage, parking), `leases` is a rent roll of
// named leases (a house, an office, a tower). A new kind is one row here.
export const COMPONENT_TYPES = [
  { key: 'self_storage', label: 'Self Storage', mode: 'units', unitWord: 'Unit', stabilizedOccPct: 90, leaseUpMonths: 36 },
  { key: 'rv_boat', label: 'RV and Boat Storage', mode: 'units', unitWord: 'Space', stabilizedOccPct: 92, leaseUpMonths: 24 },
  { key: 'residential', label: 'Residential', mode: 'leases', vacancyPct: 5 },
  { key: 'office', label: 'Office', mode: 'leases', vacancyPct: 7 },
  { key: 'retail', label: 'Retail', mode: 'leases', vacancyPct: 7 },
  { key: 'cell_tower', label: 'Cell Tower', mode: 'leases', vacancyPct: 0 },
  { key: 'billboard', label: 'Billboard', mode: 'leases', vacancyPct: 0 },
  { key: 'land', label: 'Land Lease', mode: 'leases', vacancyPct: 0 },
  { key: 'other', label: 'Other Income', mode: 'leases', vacancyPct: 0 },
];
export const componentType = (key) => COMPONENT_TYPES.find((t) => t.key === key) || COMPONENT_TYPES[COMPONENT_TYPES.length - 1];

export const DEAL_KINDS = [
  { key: 'acquisition', label: 'Acquisition', hint: 'Buy a property that is already operating' },
  { key: 'development', label: 'Ground-Up Development', hint: 'Buy land and build' },
  { key: 'expansion', label: 'Expansion or Modification', hint: 'Add to or change a property we own or are buying' },
  { key: 'conversion', label: 'Conversion', hint: 'Turn an existing building into storage' },
  { key: 'refinance', label: 'Refinance or Hold Review', hint: 'Look again at a property we already own' },
];

export const DEAL_STATUSES = [
  { key: 'screening', label: 'Screening', open: true },
  { key: 'underwriting', label: 'Underwriting', open: true },
  { key: 'loi', label: 'LOI Out', open: true },
  { key: 'contract', label: 'Under Contract', open: true },
  { key: 'closed', label: 'Closed', open: false },
  { key: 'passed', label: 'Passed', open: false },
];
export const statusLabel = (key) => DEAL_STATUSES.find((s) => s.key === key)?.label || 'Screening';

export const INCOME_BASES = [
  { key: 'pct_rent', label: '% of Rent', unit: '%' },
  { key: 'per_occupied_unit', label: '$ per Occupied Unit a Month', unit: '$' },
  { key: 'per_unit', label: '$ per Unit a Month', unit: '$' },
  { key: 'fixed_month', label: '$ a Month', unit: '$' },
  { key: 'formula', label: 'Formula (a Month)', unit: 'f' },
];
export const EXPENSE_BASES = [
  { key: 'fixed_year', label: '$ a Year', unit: '$' },
  { key: 'pct_egi', label: '% of Income', unit: '%' },
  { key: 'per_sf_year', label: '$ per Sq Ft a Year', unit: '$' },
  { key: 'per_unit_year', label: '$ per Unit a Year', unit: '$' },
  { key: 'per_occupied_unit', label: '$ per Occupied Unit a Month', unit: '$' },
  { key: 'property_tax', label: 'Property Tax Rule', unit: '' },
  { key: 'formula', label: 'Formula (a Month)', unit: 'f' },
];
export const EXPENSE_CATEGORIES = ['Taxes', 'Insurance', 'Payroll', 'Management', 'Marketing', 'Utilities', 'Repairs', 'Administrative', 'Other', 'Reserves'];

export const BUDGET_CATEGORIES = [
  { key: 'land', label: 'Land' },
  { key: 'site', label: 'Site Work' },
  { key: 'hard', label: 'Hard Costs' },
  { key: 'soft', label: 'Soft Costs' },
  { key: 'ffe', label: 'Equipment and Systems' },
  { key: 'fees', label: 'Fees' },
  { key: 'contingency', label: 'Contingency' },
  { key: 'other', label: 'Other' },
];
export const BUDGET_BASES = [
  { key: 'fixed', label: '$ Total', unit: '$' },
  { key: 'per_sf', label: '$ per Sq Ft Built', unit: '$' },
  { key: 'per_unit', label: '$ per Unit Built', unit: '$' },
  { key: 'pct_hard', label: '% of Hard and Site', unit: '%' },
  { key: 'pct_subtotal', label: '% of Everything Above', unit: '%' },
];
export const BUDGET_TIMINGS = [
  { key: 'curve', label: 'Over the Build' },
  { key: 'start', label: 'At the Start' },
  { key: 'end', label: 'At Completion' },
];
export const SPEND_CURVES = [
  { key: 'straight', label: 'Even' },
  { key: 's_curve', label: 'S-Curve' },
  { key: 'front', label: 'Front-Loaded' },
  { key: 'back', label: 'Back-Loaded' },
];
export const LEASEUP_CURVES = [
  { key: 'linear', label: 'Even' },
  { key: 's_curve', label: 'S-Curve' },
  { key: 'front', label: 'Fast Start' },
];

export const LOAN_FUNDINGS = [
  { key: 'at_close', label: 'At Closing', hint: 'An acquisition or permanent loan funded the day we close' },
  { key: 'draws', label: 'Construction Draws', hint: 'Pays for the build as it is spent, after our share goes in' },
  { key: 'refi', label: 'Refinance', hint: 'A new loan later on that pays off what is outstanding' },
];
export const LOAN_SIZINGS = [
  { key: 'ltv', label: '% of Price or Value' },
  { key: 'ltc', label: '% of Cost' },
  { key: 'fixed', label: 'A Set Amount' },
];

// A starting point for the property tax rule, by state. Only the states whose
// rule we have written down; everywhere else starts from the general default
// and the screen says to confirm it with the county.
export const STATE_TAX = {
  CA: { ratePct: 1.2, growthPct: 2, assessedPctOfPrice: 100, note: 'California reassesses to the purchase price on a sale (Prop 13) and then grows the assessed value by no more than 2% a year.' },
  TX: { ratePct: 2.2, growthPct: 4, assessedPctOfPrice: 100, note: 'Texas taxes market value. The appraisal district may or may not reach the purchase price - plan for it.' },
  default: { ratePct: 1.3, growthPct: 3, assessedPctOfPrice: 100, note: 'A general starting point. Confirm the rate and how a sale is reassessed with the county.' },
};
export const stateTax = (state) => STATE_TAX[String(state || '').toUpperCase()] || STATE_TAX.default;

// The metrics a rule, a custom metric or a sensitivity table can read.
// `fmt`: pct (a ratio shown as %), money, x (a multiple), num.
export const METRICS = [
  { key: 'levered_irr', label: 'Levered IRR', fmt: 'pct', better: 'high' },
  { key: 'unlevered_irr', label: 'Unlevered IRR', fmt: 'pct', better: 'high' },
  { key: 'equity_multiple', label: 'Equity Multiple', fmt: 'x', better: 'high' },
  { key: 'yoc', label: 'Yield on Cost', fmt: 'pct', better: 'high' },
  { key: 'cap_in', label: 'Going-In Cap Rate', fmt: 'pct', better: 'high' },
  { key: 'dev_spread', label: 'Spread Over Exit Cap', fmt: 'pct', better: 'high' },
  { key: 'dscr_min', label: 'Lowest DSCR', fmt: 'x', better: 'high' },
  { key: 'dscr_stab', label: 'Stabilized DSCR', fmt: 'x', better: 'high' },
  { key: 'coc_stab', label: 'Stabilized Cash on Cash', fmt: 'pct', better: 'high' },
  { key: 'debt_yield', label: 'Stabilized Debt Yield', fmt: 'pct', better: 'high' },
  { key: 'ltc', label: 'Loan to Cost', fmt: 'pct', better: 'low' },
  { key: 'breakeven_occ', label: 'Breakeven Occupancy', fmt: 'pct', better: 'low' },
  { key: 'equity', label: 'Equity Needed', fmt: 'money', better: 'low' },
  { key: 'profit', label: 'Profit', fmt: 'money', better: 'high' },
  { key: 'stabilized_noi', label: 'Stabilized NOI', fmt: 'money', better: 'high' },
  { key: 'noi_y1', label: 'Year 1 NOI', fmt: 'money', better: 'high' },
  { key: 'total_cost', label: 'Total Cost', fmt: 'money', better: 'low' },
  { key: 'price_per_sf', label: 'Price per Sq Ft', fmt: 'money2', better: 'low' },
  { key: 'cost_per_sf', label: 'All-In Cost per Sq Ft', fmt: 'money2', better: 'low' },
  { key: 'lp_irr', label: 'Investor IRR', fmt: 'pct', better: 'high' },
  { key: 'lp_multiple', label: 'Investor Multiple', fmt: 'x', better: 'high' },
  { key: 'stab_month', label: 'Months to Stabilize', fmt: 'num', better: 'low' },
  // From the deal's market study (engine/market.js). No study = no figure, and a rule on one then says so.
  { key: 'rent_vs_market', label: 'Our Rents vs. Competitors', fmt: 'pct', better: 'low', market: true },
  { key: 'sf_per_person', label: 'Storage Sq Ft per Person', fmt: 'num', better: 'low', market: true },
  { key: 'comp_occ', label: 'Competitor Occupancy', fmt: 'pct', better: 'high', market: true },
  { key: 'new_supply', label: 'New Supply Coming', fmt: 'pct', better: 'low', market: true },
  // From the study's comparable sales. The first is a ratio like Our Rents vs. Competitors (0.06 = 6% above their
  // average a sq ft). The second is context, not a score: a higher cap rate on the sales means they sold cheaper,
  // which leaves our exit cap rate more room - so higher reads as the better side.
  { key: 'price_vs_comps', label: 'Our Price vs. Comparable Sales', fmt: 'pct', better: 'low', market: true },
  { key: 'comp_cap', label: 'Comparable Sales Cap Rate', fmt: 'pct', better: 'high', market: true },
  // Today's US rates (GET /markets, Neil 12/21/2026). They move no dollar either; with no rates read, no figure.
  // A cap rate well over the 10-Year is the usual cushion; a loan rate over it is what the lender charges for risk.
  { key: 'exit_cap_over_t10', label: 'Exit Cap Over the 10-Year', fmt: 'pct', better: 'high', rates: true },
  { key: 'loan_over_t10', label: 'Loan Rate Over the 10-Year', fmt: 'pct', better: 'low', rates: true },
  { key: 't10_today', label: '10-Year Treasury Today', fmt: 'pct', better: 'low', rates: true },
  { key: 'sofr_today', label: 'SOFR Today', fmt: 'pct', better: 'low', rates: true },
];
export const metricDef = (key) => METRICS.find((m) => m.key === key);

export const DEFAULT_CRITERIA = () => [
  { id: uid('c'), metric: 'levered_irr', op: '>=', value: 15, must: true },
  { id: uid('c'), metric: 'yoc', op: '>=', value: 7.5, must: true },
  { id: uid('c'), metric: 'dscr_min', op: '>=', value: 1.2, must: true },
  { id: uid('c'), metric: 'equity_multiple', op: '>=', value: 1.8, must: false },
];

export const PACKAGE_SECTIONS = [
  { key: 'summary', label: 'Summary and Verdict' },
  { key: 'thesis', label: 'Thesis and Open Questions' },
  { key: 'property', label: 'Property and Unit Mix' },
  { key: 'market', label: 'Market and Competitors' },
  { key: 'year1', label: 'Year 1: Broker vs. Ours' },
  { key: 'received', label: 'Packages Received' },
  { key: 'sources_uses', label: 'Sources and Uses' },
  { key: 'build', label: 'Construction and Phases' },
  { key: 'proforma', label: 'Annual Cash Flow' },
  { key: 'debt', label: 'Debt' },
  { key: 'returns', label: 'Returns and Waterfall' },
  { key: 'sensitivity', label: 'Sensitivity' },
  { key: 'assumptions', label: 'Assumptions' },
];

const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const str = (v, d = '') => (typeof v === 'string' ? v : d);
const arr = (v) => (Array.isArray(v) ? v : []);
const bool = (v, d = false) => (typeof v === 'boolean' ? v : d);
const oneOf = (v, list, d) => (list.includes(v) ? v : d);

export function unitRow(r = {}) {
  return {
    id: str(r.id) || uid('u'), label: str(r.label), count: Math.max(0, num(r.count)), sf: Math.max(0, num(r.sf)),
    occupied: r.occupied === null || r.occupied === undefined || r.occupied === '' ? null : Math.max(0, num(r.occupied)),
    inPlaceRate: r.inPlaceRate === null || r.inPlaceRate === undefined || r.inPlaceRate === '' ? null : num(r.inPlaceRate),
    streetRate: num(r.streetRate), phaseId: str(r.phaseId),
  };
}
export function leaseRow(r = {}) {
  return {
    id: str(r.id) || uid('l'), label: str(r.label), sf: Math.max(0, num(r.sf)), monthlyRent: num(r.monthlyRent),
    startMonth: Math.max(0, Math.round(num(r.startMonth, 0))), termMonths: Math.max(0, Math.round(num(r.termMonths, 0))),
    escalatorPct: num(r.escalatorPct, 3), escalatorEveryMonths: Math.max(1, Math.round(num(r.escalatorEveryMonths, 12))),
    afterTerm: oneOf(r.afterTerm, ['renew', 'vacate'], 'renew'), recoveriesMonthly: num(r.recoveriesMonthly), phaseId: str(r.phaseId),
  };
}
export function component(c = {}) {
  const t = componentType(c.type);
  return {
    id: str(c.id) || uid('k'), name: str(c.name) || t.label, type: t.key, mode: t.mode,
    units: arr(c.units).map(unitRow),
    leases: arr(c.leases).map(leaseRow),
    stabilizedOccPct: num(c.stabilizedOccPct, t.stabilizedOccPct ?? 90),
    existingRampMonths: Math.max(0, Math.round(num(c.existingRampMonths, 12))),
    leaseUp: {
      method: oneOf(c.leaseUp?.method, ['months', 'units_per_month'], 'months'),
      months: Math.max(1, Math.round(num(c.leaseUp?.months, t.leaseUpMonths ?? 36))),
      unitsPerMonth: Math.max(0, num(c.leaseUp?.unitsPerMonth, 15)),
      curve: oneOf(c.leaseUp?.curve, LEASEUP_CURVES.map((x) => x.key), 'linear'),
    },
    rentGrowthPct: num(c.rentGrowthPct, 3),
    rentGrowthByYear: arr(c.rentGrowthByYear).map((v) => (v === null || v === '' || v === undefined ? null : num(v))),
    markToMarketMonths: Math.max(0, Math.round(num(c.markToMarketMonths, 24))),
    achievedVsStreetPct: num(c.achievedVsStreetPct, 100),
    concessionPct: num(c.concessionPct, t.mode === 'units' ? 2 : 0),
    badDebtPct: num(c.badDebtPct, t.mode === 'units' ? 1.5 : 0),
    vacancyPct: num(c.vacancyPct, t.vacancyPct ?? 0),
  };
}
export function incomeLine(r = {}) {
  return {
    id: str(r.id) || uid('i'), label: str(r.label), basis: oneOf(r.basis, INCOME_BASES.map((b) => b.key), 'fixed_month'),
    amount: num(r.amount), growthPct: num(r.growthPct, 3), componentId: str(r.componentId), formula: str(r.formula),
  };
}
export function expenseLine(r = {}) {
  return {
    id: str(r.id) || uid('e'), label: str(r.label), category: oneOf(r.category, EXPENSE_CATEGORIES, 'Other'),
    basis: oneOf(r.basis, EXPENSE_BASES.map((b) => b.key), 'fixed_year'), amount: num(r.amount), growthPct: num(r.growthPct, 3),
    startMonth: Math.max(0, Math.round(num(r.startMonth, 0))), phaseId: str(r.phaseId), belowNoi: bool(r.belowNoi), formula: str(r.formula),
  };
}
export function budgetLine(r = {}) {
  return {
    id: str(r.id) || uid('b'), label: str(r.label), category: oneOf(r.category, BUDGET_CATEGORIES.map((b) => b.key), 'hard'),
    basis: oneOf(r.basis, BUDGET_BASES.map((b) => b.key), 'fixed'), amount: num(r.amount),
    timing: oneOf(r.timing, BUDGET_TIMINGS.map((b) => b.key), 'curve'),
  };
}
export function phase(p = {}) {
  const s = p.start || {};
  return {
    id: str(p.id) || uid('p'), name: str(p.name) || 'Phase',
    start: {
      type: oneOf(s.type, ['month', 'trigger'], 'month'), month: Math.max(0, Math.round(num(s.month, 0))),
      componentId: str(s.componentId), thresholdPct: num(s.thresholdPct, 85), lagMonths: Math.max(0, Math.round(num(s.lagMonths, 3))),
      notBeforeMonth: Math.max(0, Math.round(num(s.notBeforeMonth, 0))),
    },
    durationMonths: Math.max(1, Math.round(num(p.durationMonths, 10))),
    curve: oneOf(p.curve, SPEND_CURVES.map((c) => c.key), 's_curve'),
    budget: arr(p.budget).map(budgetLine), notes: str(p.notes),
  };
}
export function loan(l = {}) {
  const z = l.sizing || {};
  return {
    id: str(l.id) || uid('n'), name: str(l.name) || 'Loan', funding: oneOf(l.funding, LOAN_FUNDINGS.map((f) => f.key), 'at_close'),
    sizing: {
      type: oneOf(z.type, LOAN_SIZINGS.map((s) => s.key), 'ltv'), pct: num(z.pct, 65), amount: num(z.amount),
      dscrMin: z.dscrMin === null || z.dscrMin === '' || z.dscrMin === undefined ? null : num(z.dscrMin),
      debtYieldMinPct: z.debtYieldMinPct === null || z.debtYieldMinPct === '' || z.debtYieldMinPct === undefined ? null : num(z.debtYieldMinPct),
    },
    phaseIds: arr(l.phaseIds).filter((x) => typeof x === 'string'),
    startMonth: Math.max(0, Math.round(num(l.startMonth, 0))), ratePct: num(l.ratePct, 6.5), ioMonths: Math.max(0, Math.round(num(l.ioMonths, 0))),
    amortYears: Math.max(0, num(l.amortYears, 25)), termMonths: Math.max(0, Math.round(num(l.termMonths, 120))),
    feePct: num(l.feePct, 1), interestReserve: bool(l.interestReserve, false), prepayPct: num(l.prepayPct, 0),
    capRatePct: l.capRatePct === null || l.capRatePct === '' || l.capRatePct === undefined ? null : num(l.capRatePct),
  };
}

export function normalizeModel(raw = {}) {
  const g = raw.general || {}; const p = raw.purchase || {}; const ip = raw.inPlace || {};
  const tx = raw.tax || {}; const ex = raw.exit || {}; const eq = raw.equity || {};
  const st = stateTax(g.state);
  const holdYears = Math.min(30, Math.max(1, Math.round(num(g.holdYears, 10))));
  return {
    v: MODEL_VERSION,
    general: {
      startDate: /^\d{4}-\d{2}/.test(str(g.startDate)) ? `${g.startDate.slice(0, 7)}-01` : '',
      holdYears, state: str(g.state).toUpperCase().slice(0, 2), costInflationPct: num(g.costInflationPct, 3),
      discountRatePct: num(g.discountRatePct, 10),
    },
    purchase: {
      price: Math.max(0, num(p.price)), closingPct: num(p.closingPct, 1.5), closingFixed: num(p.closingFixed),
      dueDiligence: num(p.dueDiligence), acquisitionFeePct: num(p.acquisitionFeePct), initialCapex: num(p.initialCapex),
      workingCapital: num(p.workingCapital),
      otherCosts: arr(p.otherCosts).map((r) => ({ id: str(r.id) || uid('o'), label: str(r.label), amount: num(r.amount) })),
    },
    inPlace: {
      t12Revenue: num(ip.t12Revenue), t12Expenses: num(ip.t12Expenses), brokerNoi: num(ip.brokerNoi),
      physicalOccPct: ip.physicalOccPct === null || ip.physicalOccPct === '' || ip.physicalOccPct === undefined ? null : num(ip.physicalOccPct),
      economicOccPct: ip.economicOccPct === null || ip.economicOccPct === '' || ip.economicOccPct === undefined ? null : num(ip.economicOccPct),
      yearBuilt: str(ip.yearBuilt), acres: num(ip.acres),
    },
    components: arr(raw.components).map(component),
    otherIncome: arr(raw.otherIncome).map(incomeLine),
    expenses: arr(raw.expenses).map(expenseLine),
    tax: {
      method: oneOf(tx.method, ['reassess', 'manual'], 'reassess'), ratePct: num(tx.ratePct, st.ratePct),
      assessedPctOfPrice: num(tx.assessedPctOfPrice, st.assessedPctOfPrice), growthPct: num(tx.growthPct, st.growthPct),
      currentTax: num(tx.currentTax), includeConstruction: bool(tx.includeConstruction, true),
      constructionAssessedPct: num(tx.constructionAssessedPct, 100), directAssessments: num(tx.directAssessments),
    },
    phases: arr(raw.phases).map(phase),
    capex: arr(raw.capex).map((r) => ({ id: str(r.id) || uid('x'), label: str(r.label), amount: num(r.amount), month: Math.max(0, Math.round(num(r.month, 1))) })),
    loans: arr(raw.loans).map(loan),
    exit: {
      capRatePct: num(ex.capRatePct, 6), sellingCostPct: num(ex.sellingCostPct, 2), noiBasis: oneOf(ex.noiBasis, ['forward', 'trailing'], 'forward'),
    },
    equity: {
      lpPct: Math.min(100, Math.max(0, num(eq.lpPct, 90))),
      tiers: (arr(eq.tiers).length ? arr(eq.tiers) : [{ hurdlePct: 8, promotePct: 0 }, { hurdlePct: 15, promotePct: 20 }, { hurdlePct: null, promotePct: 35 }])
        .map((t) => ({ id: str(t.id) || uid('t'), hurdlePct: t.hurdlePct === null || t.hurdlePct === '' || t.hurdlePct === undefined ? null : num(t.hurdlePct), promotePct: Math.min(100, Math.max(0, num(t.promotePct))) })),
      assetMgmtPctEgi: num(eq.assetMgmtPctEgi),
    },
    variables: arr(raw.variables).map((r) => ({ id: str(r.id) || uid('v'), name: str(r.name), value: r.value === undefined || r.value === null ? '' : String(r.value), note: str(r.note) })),
    metrics: arr(raw.metrics).map((r) => ({ id: str(r.id) || uid('m'), label: str(r.label), formula: str(r.formula), fmt: oneOf(r.fmt, ['pct', 'money', 'x', 'num'], 'num') })),
    criteria: (raw.criteria === undefined ? DEFAULT_CRITERIA() : arr(raw.criteria)).map((r) => ({ id: str(r.id) || uid('c'), metric: str(r.metric), op: oneOf(r.op, ['>=', '<='], '>='), value: num(r.value), must: bool(r.must, true) })),
    thesis: str(raw.thesis),
    // `task` = it was sent to Tasks from Open Questions (Make Tasks), so it is not offered twice.
    checklist: arr(raw.checklist).map((r) => ({ id: str(r.id) || uid('q'), text: str(r.text), done: bool(r.done), ...(r.task ? { task: true } : {}) })),
    package: { hidden: arr(raw.package?.hidden).filter((k) => PACKAGE_SECTIONS.some((s) => s.key === k)) },
  };
}

export const blankModel = (over = {}) => normalizeModel(over);
