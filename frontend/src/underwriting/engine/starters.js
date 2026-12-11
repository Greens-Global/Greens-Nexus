// Starter models: a filled-in place to begin, by the kind of deal. Every
// number in them is a placeholder to be replaced - they exist so a new deal
// opens as a working model (a unit mix that leases, an expense load, a
// capital stack) instead of a wall of empty boxes. The team's own versions
// live in the Library; these are only what ships with Nexus.
import { normalizeModel, stateTax, DEFAULT_CRITERIA } from './defaults.js';

const storageExpenses = ({ payroll = 78000 } = {}) => [
  { label: 'Property Taxes', category: 'Taxes', basis: 'property_tax' },
  { label: 'Insurance', category: 'Insurance', basis: 'per_sf_year', amount: 0.45 },
  { label: 'On-Site Payroll', category: 'Payroll', basis: 'fixed_year', amount: payroll },
  { label: 'Management Fee', category: 'Management', basis: 'pct_egi', amount: 6 },
  { label: 'Marketing', category: 'Marketing', basis: 'per_sf_year', amount: 0.25 },
  { label: 'Utilities', category: 'Utilities', basis: 'per_sf_year', amount: 0.3 },
  { label: 'Repairs and Maintenance', category: 'Repairs', basis: 'per_sf_year', amount: 0.3 },
  { label: 'Office, Software and Card Fees', category: 'Administrative', basis: 'pct_egi', amount: 2.5 },
  { label: 'Capital Reserve', category: 'Reserves', basis: 'per_sf_year', amount: 0.15, belowNoi: true },
];
const storageOtherIncome = () => [
  { label: 'Tenant Protection Plans', basis: 'per_occupied_unit', amount: 9 },
  { label: 'Fees and Late Charges', basis: 'pct_rent', amount: 3 },
  { label: 'Locks and Merchandise', basis: 'pct_rent', amount: 0.5 },
];
const storageMix = (occ = 0.86, gap = 0.96) => [
  ['5x5 Climate', 60, 25, 62], ['5x10 Climate', 90, 50, 89], ['10x10 Climate', 110, 100, 149], ['10x15 Climate', 50, 150, 199],
  ['10x10 Drive-Up', 80, 100, 129], ['10x20 Drive-Up', 90, 200, 219], ['10x30 Drive-Up', 30, 300, 299],
].map(([label, count, sf, streetRate]) => ({ label, count, sf, streetRate, occupied: Math.round(count * occ), inPlaceRate: Math.round(streetRate * gap) }));

const seniorLoan = (over = {}) => ({ name: 'Senior Loan', funding: 'at_close', sizing: { type: 'ltv', pct: 65, dscrMin: 1.25 }, ratePct: 6.5, ioMonths: 12, amortYears: 25, termMonths: 120, feePct: 1, ...over });
const buildLoan = (over = {}) => ({ name: 'Construction Loan', funding: 'draws', sizing: { type: 'ltc', pct: 60 }, ratePct: 8.25, ioMonths: 24, amortYears: 0, termMonths: 48, feePct: 1, interestReserve: true, ...over });
const takeout = (month, over = {}) => ({ name: 'Permanent Loan', funding: 'refi', startMonth: month, sizing: { type: 'ltv', pct: 65, dscrMin: 1.3 }, ratePct: 6.75, ioMonths: 0, amortYears: 25, termMonths: 120, feePct: 1, ...over });

function base(state, over) {
  const t = stateTax(state);
  return {
    general: { holdYears: 10, state, costInflationPct: 3, discountRatePct: 10 },
    tax: { method: 'reassess', ratePct: t.ratePct, growthPct: t.growthPct, assessedPctOfPrice: t.assessedPctOfPrice },
    exit: { capRatePct: 6, sellingCostPct: 2 },
    equity: { lpPct: 90, assetMgmtPctEgi: 1 },
    criteria: DEFAULT_CRITERIA(),
    checklist: ['Trailing 12-month income statement', 'Current rent roll with move-in dates', 'Property tax bill and any appeal', 'Insurance loss runs', 'Phase I environmental report'].map((text) => ({ text })),
    ...over,
  };
}

export const STARTERS = [
  {
    key: 'storage_acquisition', label: 'Self Storage Acquisition', kinds: ['acquisition', 'refinance'],
    hint: 'An operating facility: in-place rents below street, a senior loan, a ten-year hold.',
    build: ({ state = '', price = 8400000 } = {}) => base(state, {
      purchase: { price, closingPct: 1.5, dueDiligence: 45000, initialCapex: 150000, workingCapital: 50000 },
      inPlace: { physicalOccPct: 86 },
      components: [{ name: 'Self Storage', type: 'self_storage', units: storageMix(), stabilizedOccPct: 91, existingRampMonths: 18, markToMarketMonths: 18, achievedVsStreetPct: 102 }],
      otherIncome: storageOtherIncome(), expenses: storageExpenses(), loans: [seniorLoan()],
    }),
  },
  {
    key: 'storage_expansion', label: 'Storage With an Expansion', kinds: ['expansion', 'acquisition'],
    hint: 'An operating facility plus a new climate-controlled building on its spare land.',
    build: ({ state = '', price = 8400000 } = {}) => {
      const phaseId = 'p_expand';
      return base(state, {
        purchase: { price, closingPct: 1.5, dueDiligence: 60000, initialCapex: 150000, workingCapital: 75000 },
        inPlace: { physicalOccPct: 90 },
        components: [{
          name: 'Self Storage', type: 'self_storage', stabilizedOccPct: 91, existingRampMonths: 12, leaseUp: { method: 'months', months: 30, curve: 's_curve' },
          units: [
            ...storageMix(0.9),
            { label: '5x10 Climate (New)', count: 140, sf: 50, streetRate: 92, phaseId },
            { label: '10x10 Climate (New)', count: 180, sf: 100, streetRate: 155, phaseId },
            { label: '10x15 Climate (New)', count: 80, sf: 150, streetRate: 205, phaseId },
          ],
        }],
        otherIncome: storageOtherIncome(), expenses: storageExpenses(),
        phases: [{
          id: phaseId, name: 'Climate Building', start: { type: 'month', month: 6 }, durationMonths: 12, curve: 's_curve',
          budget: [
            { label: 'Site Work', category: 'site', basis: 'per_sf', amount: 9 },
            { label: 'Building Shell and Interior', category: 'hard', basis: 'per_sf', amount: 78 },
            { label: 'Doors, Hallways and Security', category: 'ffe', basis: 'per_sf', amount: 9 },
            { label: 'Design, Permits and Fees', category: 'soft', basis: 'pct_hard', amount: 12 },
            { label: 'Contingency', category: 'contingency', basis: 'pct_subtotal', amount: 5 },
            { label: 'Development Fee', category: 'fees', basis: 'pct_subtotal', amount: 3 },
          ],
        }],
        loans: [seniorLoan(), buildLoan({ ioMonths: 18 }), takeout(42)],
      });
    },
  },
  {
    key: 'rv_ground_up', label: 'RV and Boat Storage, Ground-Up', kinds: ['development'],
    hint: 'Land, a first phase of open, covered and enclosed spaces, and a second phase that starts when the first fills.',
    build: ({ state = '', price = 1800000 } = {}) => {
      const p1 = 'p_one'; const p2 = 'p_two'; const comp = 'k_rv';
      const lines = (site, canopy, enclosed) => [
        { label: 'Site Work, Paving and Utilities', category: 'site', basis: 'fixed', amount: site },
        { label: 'Covered Canopies', category: 'hard', basis: 'fixed', amount: canopy },
        { label: 'Enclosed Buildings', category: 'hard', basis: 'fixed', amount: enclosed },
        { label: 'Design, Permits and Fees', category: 'soft', basis: 'pct_hard', amount: 10 },
        { label: 'Contingency', category: 'contingency', basis: 'pct_subtotal', amount: 5 },
        { label: 'Development Fee', category: 'fees', basis: 'pct_subtotal', amount: 3 },
      ];
      return base(state, {
        purchase: { price, closingPct: 2, dueDiligence: 85000, workingCapital: 150000 },
        components: [{
          id: comp, name: 'RV and Boat Storage', type: 'rv_boat', stabilizedOccPct: 92, concessionPct: 3, badDebtPct: 1,
          leaseUp: { method: 'units_per_month', unitsPerMonth: 14, months: 24 },
          units: [
            { label: 'Open 12x40', count: 220, sf: 480, streetRate: 135, phaseId: p1 },
            { label: 'Covered 12x45', count: 120, sf: 540, streetRate: 245, phaseId: p1 },
            { label: 'Enclosed 14x50', count: 40, sf: 700, streetRate: 495, phaseId: p1 },
            { label: 'Covered 12x45 (Phase 2)', count: 100, sf: 540, streetRate: 245, phaseId: p2 },
            { label: 'Enclosed 14x50 (Phase 2)', count: 40, sf: 700, streetRate: 495, phaseId: p2 },
          ],
        }],
        otherIncome: [{ label: 'Fees, Dump Station and Wash', basis: 'pct_rent', amount: 3 }, { label: 'Tenant Protection Plans', basis: 'per_occupied_unit', amount: 7 }],
        expenses: [
          { label: 'Property Taxes', category: 'Taxes', basis: 'property_tax' },
          { label: 'Insurance', category: 'Insurance', basis: 'per_sf_year', amount: 0.12 },
          { label: 'On-Site Payroll', category: 'Payroll', basis: 'fixed_year', amount: 58000, phaseId: p1 },
          { label: 'Management Fee', category: 'Management', basis: 'pct_egi', amount: 6 },
          { label: 'Marketing', category: 'Marketing', basis: 'fixed_year', amount: 24000, phaseId: p1 },
          { label: 'Utilities', category: 'Utilities', basis: 'fixed_year', amount: 22000, phaseId: p1 },
          { label: 'Repairs and Maintenance', category: 'Repairs', basis: 'per_sf_year', amount: 0.08 },
          { label: 'Office, Software and Card Fees', category: 'Administrative', basis: 'pct_egi', amount: 2.5 },
          { label: 'Capital Reserve', category: 'Reserves', basis: 'per_sf_year', amount: 0.05, belowNoi: true },
        ],
        phases: [
          { id: p1, name: 'Phase 1', start: { type: 'month', month: 3 }, durationMonths: 9, curve: 's_curve', budget: [...lines(1650000, 1430000, 1340000), { label: 'Office, Gate and Security', category: 'ffe', basis: 'fixed', amount: 350000 }] },
          { id: p2, name: 'Phase 2', start: { type: 'trigger', componentId: comp, thresholdPct: 80, lagMonths: 3 }, durationMonths: 7, curve: 's_curve', budget: lines(420000, 1190000, 1340000) },
        ],
        loans: [buildLoan({ phaseIds: [p1], termMonths: 60 }), takeout(54)],
        exit: { capRatePct: 6.5, sellingCostPct: 2 },
      });
    },
  },
  {
    key: 'mixed', label: 'Storage With Other Income', kinds: ['acquisition', 'expansion'],
    hint: 'Self storage plus RV parking, a cell tower lease, a rented house and an office suite.',
    build: ({ state = '', price = 9600000 } = {}) => base(state, {
      purchase: { price, closingPct: 1.5, dueDiligence: 55000, initialCapex: 120000, workingCapital: 50000 },
      inPlace: { physicalOccPct: 86 },
      components: [
        { name: 'Self Storage', type: 'self_storage', units: storageMix(), stabilizedOccPct: 91, existingRampMonths: 18 },
        { name: 'RV and Boat Storage', type: 'rv_boat', stabilizedOccPct: 94, units: [{ label: 'Open 12x35', count: 60, sf: 420, streetRate: 120, occupied: 52, inPlaceRate: 110 }] },
        { name: 'Cell Tower', type: 'cell_tower', leases: [{ label: 'Tower Ground Lease', monthlyRent: 2200, escalatorPct: 3, escalatorEveryMonths: 12 }] },
        { name: 'Manager House', type: 'residential', vacancyPct: 5, leases: [{ label: 'House', sf: 1400, monthlyRent: 2400, escalatorPct: 3 }] },
        { name: 'Office Suite', type: 'office', vacancyPct: 7, leases: [{ label: 'Suite A', sf: 1800, monthlyRent: 3300, termMonths: 36, escalatorPct: 3, recoveriesMonthly: 450 }] },
      ],
      otherIncome: storageOtherIncome().map((l) => ({ ...l })), expenses: storageExpenses(), loans: [seniorLoan()],
    }),
  },
  {
    key: 'conversion', label: 'Conversion to Storage', kinds: ['conversion'],
    hint: 'A vacant building turned into climate storage: the conversion budget, a lease-up from empty and a take-out loan.',
    build: ({ state = '', price = 3900000 } = {}) => {
      const p = 'p_convert';
      return base(state, {
        purchase: { price, closingPct: 1.5, dueDiligence: 70000, workingCapital: 100000 },
        inPlace: { physicalOccPct: 0 },
        components: [{
          name: 'Climate Storage', type: 'self_storage', stabilizedOccPct: 90, leaseUp: { method: 'months', months: 36, curve: 's_curve' },
          units: [
            ['5x5 Climate', 140, 25, 62], ['5x10 Climate', 220, 50, 88], ['10x10 Climate', 260, 100, 149],
            ['10x15 Climate', 120, 150, 192], ['10x20 Climate', 70, 200, 235],
          ].map(([label, count, sf, streetRate]) => ({ label, count, sf, streetRate, phaseId: p })),
        }],
        otherIncome: storageOtherIncome(), expenses: storageExpenses({ payroll: 85000 }).map((e) => (e.basis === 'fixed_year' || e.label === 'Marketing' ? { ...e, phaseId: p } : e)),
        phases: [{
          id: p, name: 'Conversion', start: { type: 'month', month: 3 }, durationMonths: 10, curve: 's_curve',
          budget: [
            { label: 'Demolition and Roof Repairs', category: 'site', basis: 'fixed', amount: 640000 },
            { label: 'Partitions, Doors and Hallways', category: 'hard', basis: 'per_sf', amount: 32 },
            { label: 'Climate Control, Fire and Electrical', category: 'hard', basis: 'per_sf', amount: 14 },
            { label: 'Elevators, Security and Office', category: 'ffe', basis: 'fixed', amount: 420000 },
            { label: 'Design, Permits and Fees', category: 'soft', basis: 'pct_hard', amount: 9 },
            { label: 'Contingency', category: 'contingency', basis: 'pct_subtotal', amount: 7 },
            { label: 'Development Fee', category: 'fees', basis: 'pct_subtotal', amount: 3 },
          ],
        }],
        loans: [buildLoan({ phaseIds: [p], sizing: { type: 'ltc', pct: 65 }, termMonths: 48 }), takeout(42)],
        exit: { capRatePct: 6.25, sellingCostPct: 2 },
      });
    },
  },
  {
    key: 'blank', label: 'Blank', kinds: [],
    hint: 'Nothing filled in. Add each piece yourself or bring it in from the Library.',
    build: ({ state = '', price = 0 } = {}) => base(state, { purchase: { price }, checklist: [], components: [{ name: 'Self Storage', type: 'self_storage' }], expenses: [{ label: 'Property Taxes', category: 'Taxes', basis: 'property_tax' }, { label: 'Management Fee', category: 'Management', basis: 'pct_egi', amount: 6 }] }),
  },
];

export const starterFor = (kind) => STARTERS.find((s) => s.kinds.includes(kind)) || STARTERS[0];

/** A starter as a ready model. */
export function buildStarter(key, opts = {}) {
  const s = STARTERS.find((x) => x.key === key) || STARTERS[0];
  return normalizeModel(s.build(opts));
}
