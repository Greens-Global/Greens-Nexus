// Demo deals (Neil, 12/10/2026): one filled-in example of each kind of deal -
// a working model, a market study, key dates, a thesis with open questions
// and a Downside scenario - to explore and change. Every name, place and
// figure here is made up. A demo is saved as an ordinary deal marked `demo`,
// which the server shows to the person who added it and nobody else, and
// which can never be tied to one of our places.
//
// The builders are plain data over the starters (starters.js), so a demo
// runs through the same engine as any deal; nothing here is worked out by
// hand. Dates are counted from the day the demo is added, so the key dates
// always read as live ones.
import { normalizeModel } from './defaults.js';
import { buildStarter } from './starters.js';
import { linesFromUnitMix, normalizeMarket } from './market.js';

/** A day `n` days from `today` (yyyy-mm-dd), on the person's own calendar. */
export function dayFrom(today, n) {
  const [y, m, d] = today.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

/**
 * A market study around the model: one tracked size per unit type, and each
 * competitor's survey priced against our street rates (`gap` 1.04 = 4% above
 * ours). `ago` is how many days back the survey was taken; a second, older
 * survey is kept when `before` is given, so the rate history has a line.
 */
function study(model, today, { area, comps, sales = [], notes = '' }) {
  const lines = linesFromUnitMix(model, []);
  const units = [];
  for (const c of model.components) for (const u of c.units) units.push(u);
  const rateOf = (line) => units.find((u) => u.label === line.label && u.sf === line.sf)?.streetRate || 0;
  const priced = (gap) => Object.fromEntries(lines.map((l) => [l.id, Math.round(rateOf(l) * gap)]).filter(([, r]) => r > 0));
  return normalizeMarket({
    area, lines, notes,
    competitors: comps.map((c) => ({
      ...c,
      surveys: [
        { date: dayFrom(today, -(c.ago ?? 12)), source: c.source || 'Website', occupancyPct: c.occ ?? null, promo: c.promo || '', rates: priced(c.gap ?? 1) },
        ...(c.before ? [{ date: dayFrom(today, -(c.ago ?? 12) - 120), source: 'Website', occupancyPct: null, promo: '', rates: priced(c.before) }] : []),
      ],
    })),
    sales: sales.map((s) => ({ ...s, soldOn: dayFrom(today, -s.daysAgo) })),
  });
}

/** The Downside case: street rents 7% lower, a slower lease-up and a half point more on the exit cap rate. */
export function downside(model) {
  const m = normalizeModel(JSON.parse(JSON.stringify(model)));
  for (const c of m.components) {
    for (const u of c.units) u.streetRate = Math.round(u.streetRate * 0.93);
    c.leaseUp.months = Math.round(c.leaseUp.months * 1.25);
    c.existingRampMonths = Math.round(c.existingRampMonths * 1.25);
  }
  m.exit.capRatePct = Math.round((m.exit.capRatePct + 0.5) * 100) / 100;
  return m;
}


export const DEMOS = [
  {
    kind: 'acquisition', name: 'Riverbend Self Storage', city: 'Boise', state: 'ID', address: '4180 Riverbend Rd',
    status: 'underwriting', source: 'Broker (made up for the demo)',
    line: 'A 520-unit facility renting under the street: a senior loan, a ten-year hold, five competitors surveyed and three recent sales.',
    model: () => buildStarter('storage_acquisition', { state: 'ID', price: 8100000 }),
    thesis: 'An older drive-up facility run by its owner, with in-place rents about 4% under street and occupancy at 86%. Professional management, a rate program and modest climate conversions should lift income within two years. The lower price per sq ft than the three recent sales leaves room on the exit.',
    open: ['Why has occupancy held at 86% when the two closest competitors report 92%?', 'Confirm the 2026 property tax bill and whether a sale triggers a reassessment.', 'Is the 1.2 acres behind Building C buildable for a later climate building?', 'Get the delinquency report - how much of the rent roll is more than 60 days late?'],
    dates: [['offers_due', 6], ['loi', 13], ['dd_end', 58], ['closing', 96]],
    market: (model, today) => study(model, today, {
      area: { radiusMiles: 3, population: 61200, households: 24100, medianIncome: 71500, growthPct: 2.1, source: 'Census estimate (made up for the demo)' },
      comps: [
        { name: 'Bench Street Storage', operator: 'Independent', distanceMiles: 1.1, nrsf: 54000, units: 430, yearBuilt: 2004, occ: 92, gap: 1.05, before: 1.02 },
        { name: 'StowAway Boise', operator: 'Regional operator', distanceMiles: 1.8, nrsf: 82000, units: 690, yearBuilt: 2016, occ: 90, gap: 1.12, promo: 'First month $1' },
        { name: 'Overland Mini Storage', operator: 'Independent', distanceMiles: 2.4, nrsf: 38000, units: 300, yearBuilt: 1996, occ: 94, gap: 0.97 },
        { name: 'Cole Road Self Storage', operator: 'National REIT', distanceMiles: 2.9, nrsf: 96000, units: 820, yearBuilt: 2019, occ: 88, gap: 1.15, promo: '50% off two months' },
        { name: 'Five Mile Storage', operator: 'Developer', distanceMiles: 2.2, nrsf: 74000, status: 'construction', ago: 30, gap: 1.1 },
      ],
      sales: [
        { name: 'Ustick Road Storage', place: 'Boise, ID', miles: 3.4, daysAgo: 140, price: 9300000, nrsf: 68000, units: 540, capRatePct: 6.1, occupancyPct: 91, yearBuilt: 2008 },
        { name: 'Meridian Lock and Store', place: 'Meridian, ID', miles: 6.2, daysAgo: 260, price: 7200000, nrsf: 51000, units: 410, capRatePct: 6.4, occupancyPct: 89, yearBuilt: 2001 },
        { name: 'Garden City Storage', place: 'Garden City, ID', miles: 4.1, daysAgo: 410, price: 11600000, nrsf: 80000, units: 660, capRatePct: 5.9, occupancyPct: 93, yearBuilt: 2017 },
      ],
    }),
  },
  {
    kind: 'development', name: 'Desert Sky RV and Boat', city: 'Surprise', state: 'AZ', address: 'Grand Ave and 163rd Ave',
    status: 'screening', source: 'Land broker (made up for the demo)',
    line: 'Land and two phases of open, covered and enclosed spaces - the second starts when the first is 80% full - on a construction loan with a take-out.',
    model: () => buildStarter('rv_ground_up', { state: 'AZ', price: 1750000 }),
    thesis: 'Nine acres on a highway frontage road in a fast-growing retirement and lake-town market where HOAs ban RV parking at home. Two closest competitors are full with wait lists. Build the first phase, prove the rents, and start the second phase only when the first is 80% occupied.',
    open: ['Does the zoning allow covered canopies at 16 feet clear, or do we need a variance?', 'What do the utility and paving bids come to against the $1.65M site budget?', 'Can we reach the lake traffic from the frontage road without a new curb cut?'],
    dates: [['offers_due', 11], ['dd_end', 75], ['financing', 105], ['closing', 120]],
    market: (model, today) => study(model, today, {
      area: { radiusMiles: 5, population: 148000, households: 58000, medianIncome: 78000, growthPct: 3.4, source: 'Census estimate (made up for the demo)' },
      comps: [
        { name: 'Bell Road RV Storage', operator: 'Independent', distanceMiles: 2.6, nrsf: 210000, units: 380, yearBuilt: 2012, occ: 98, gap: 1.06, before: 1.0 },
        { name: 'Lakeside Toy Storage', operator: 'Regional operator', distanceMiles: 4.8, nrsf: 160000, units: 290, yearBuilt: 2018, occ: 96, gap: 1.12 },
        { name: 'Sun Valley Covered Parking', operator: 'Independent', distanceMiles: 3.9, nrsf: 95000, units: 170, yearBuilt: 2007, occ: 99, gap: 0.94 },
      ],
      sales: [
        { name: 'Waddell RV and Boat', place: 'Waddell, AZ', miles: 7.5, daysAgo: 190, price: 14800000, nrsf: 240000, units: 430, capRatePct: 6.2, occupancyPct: 95, yearBuilt: 2019 },
      ],
      notes: 'Wait lists at two of the three competitors were confirmed by phone.',
    }),
  },
  {
    kind: 'expansion', name: 'Lakeside Storage, Phase 2', city: "Coeur d'Alene", state: 'ID', address: '2250 N Government Way',
    status: 'loi', source: 'Our own facility (made up for the demo)',
    line: 'A climate-controlled building on the spare acre of a facility we own, leased up over 30 months beside the existing units.',
    model: () => buildStarter('storage_expansion', { state: 'ID', price: 8600000 }),
    thesis: 'The drive-up units have run above 90% for three summers and the nearest climate-controlled storage is four miles away. A 40,000 sq ft climate building on the back acre adds the unit sizes we turn people away from, under one office and one payroll.',
    open: ['Will the city count the new building against the lot coverage limit?', 'Price the building with two general contractors before the LOI goes hard.', 'How many of our drive-up tenants would move to climate units - and at what rent?'],
    dates: [['loi', -4], ['psa', 18], ['dd_end', 62], ['closing', 90]],
    market: (model, today) => study(model, today, {
      area: { radiusMiles: 3, population: 47300, households: 19600, medianIncome: 66800, growthPct: 2.6, source: 'Census estimate (made up for the demo)' },
      comps: [
        { name: 'Hayden Climate Storage', operator: 'Regional operator', distanceMiles: 4.1, nrsf: 61000, units: 520, yearBuilt: 2015, occ: 93, gap: 1.08 },
        { name: 'Northwest Mini Storage', operator: 'Independent', distanceMiles: 1.7, nrsf: 42000, units: 350, yearBuilt: 1999, occ: 95, gap: 0.96, before: 0.93 },
        { name: 'Ramsey Road Storage', operator: 'Independent', distanceMiles: 2.3, nrsf: 33000, units: 260, yearBuilt: 2003, occ: 91, gap: 0.98 },
      ],
      sales: [
        { name: 'Post Falls Storage Center', place: 'Post Falls, ID', miles: 8.3, daysAgo: 220, price: 10400000, nrsf: 72000, units: 600, capRatePct: 6.0, occupancyPct: 92, yearBuilt: 2011 },
      ],
    }),
  },
  {
    kind: 'conversion', name: 'Northgate Conversion', city: 'Columbus', state: 'OH', address: '6100 Northgate Blvd',
    status: 'screening', source: 'Retail broker (made up for the demo)',
    line: 'A vacant 98,000 sq ft store turned into climate storage: the conversion budget, a lease-up from empty and a take-out loan.',
    model: () => buildStarter('conversion', { state: 'OH', price: 3900000 }),
    thesis: 'A dark big-box store on a busy retail corridor, bought for well under replacement cost. The shell, roof and parking are sound; the work is inside. A conversion opens in about a year against a ground-up build of two, in a submarket with little new supply.',
    open: ['What does the roof inspection say about the remaining life of the membrane?', 'Does the shopping center declaration allow storage, or do we need the other owners to consent?', 'Is there a tenant improvement or abatement program for reusing a vacant store?', 'Confirm the fire sprinkler system can be reused for the new floor plan.'],
    dates: [['offers_due', 9], ['dd_end', 70], ['closing', 110]],
    market: (model, today) => study(model, today, {
      area: { radiusMiles: 3, population: 88400, households: 36700, medianIncome: 64200, growthPct: 1.2, source: 'Census estimate (made up for the demo)' },
      comps: [
        { name: 'Morse Road Storage', operator: 'National REIT', distanceMiles: 1.6, nrsf: 88000, units: 760, yearBuilt: 2018, occ: 89, gap: 1.06, promo: 'First month free' },
        { name: 'Sinclair Self Storage', operator: 'Independent', distanceMiles: 2.2, nrsf: 47000, units: 380, yearBuilt: 2001, occ: 92, gap: 0.92 },
        { name: 'Polaris Climate Storage', operator: 'Regional operator', distanceMiles: 2.8, nrsf: 71000, units: 610, yearBuilt: 2021, occ: 84, gap: 1.1, before: 1.14 },
        { name: 'Karl Road Lockers', operator: 'Independent', distanceMiles: 1.3, nrsf: 29000, units: 240, yearBuilt: 1992, occ: 95, gap: 0.88 },
      ],
      sales: [
        { name: 'Westerville Climate Storage', place: 'Westerville, OH', miles: 4.9, daysAgo: 170, price: 9800000, nrsf: 74000, units: 640, capRatePct: 6.3, occupancyPct: 90, yearBuilt: 2020 },
        { name: 'Clintonville Storage', place: 'Columbus, OH', miles: 3.6, daysAgo: 320, price: 6100000, nrsf: 52000, units: 430, capRatePct: 6.7, occupancyPct: 88, yearBuilt: 2004 },
      ],
    }),
  },
  {
    kind: 'refinance', name: 'Pine Hollow Storage', city: 'Ocala', state: 'FL', address: '3300 SW College Rd',
    status: 'underwriting', source: 'Our own facility (made up for the demo)',
    line: 'One of ours, looked at again: keep it, refinance it or sell it - with When to Sell and a Downside scenario.',
    model: () => {
      const m = buildStarter('storage_acquisition', { state: 'FL', price: 9400000 });
      // Ours already: no closing costs or due diligence, a new loan at today's value.
      Object.assign(m.purchase, { closingPct: 0, dueDiligence: 0, initialCapex: 90000, workingCapital: 0 });
      m.inPlace.physicalOccPct = 91;
      m.loans = [{ ...m.loans[0], name: 'Refinance Loan', sizing: { ...m.loans[0].sizing, pct: 60 }, ratePct: 6.25, ioMonths: 24 }];
      m.general.holdYears = 7;
      return normalizeModel(m);
    },
    thesis: 'Bought in 2019 and stabilized at 91%. The loan matures next year. Value it as if we were buying it today: what a new loan would bring out, what holding seven more years earns against selling now, and how the answer holds up if rents soften.',
    open: ['Get two lender quotes for a 60% loan with two years of interest only.', 'What would a broker opinion of value say against our 6% exit cap rate?', 'Are any of the hurricane repairs from last season still open with the insurer?'],
    dates: [['financing', 45], ['other', 150, 'Current Loan Matures']],
    market: (model, today) => study(model, today, {
      area: { radiusMiles: 3, population: 54900, households: 23800, medianIncome: 54300, growthPct: 2.8, source: 'Census estimate (made up for the demo)' },
      comps: [
        { name: 'College Road Storage', operator: 'Independent', distanceMiles: 0.9, nrsf: 51000, units: 420, yearBuilt: 2006, occ: 90, gap: 0.98 },
        { name: 'Ocala Climate Storage', operator: 'Regional operator', distanceMiles: 2.7, nrsf: 79000, units: 660, yearBuilt: 2020, occ: 87, gap: 1.07, promo: 'First month free', before: 1.1 },
        { name: 'Paddock Park Storage', operator: 'National REIT', distanceMiles: 3.0, nrsf: 92000, units: 800, yearBuilt: 2017, occ: 91, gap: 1.11 },
      ],
      sales: [
        { name: 'Silver Springs Storage', place: 'Ocala, FL', miles: 5.8, daysAgo: 230, price: 10200000, nrsf: 64000, units: 520, capRatePct: 6.2, occupancyPct: 90, yearBuilt: 2010 },
        { name: 'Belleview Self Storage', place: 'Belleview, FL', miles: 9.4, daysAgo: 360, price: 7600000, nrsf: 50000, units: 400, capRatePct: 6.6, occupancyPct: 92, yearBuilt: 2002 },
      ],
    }),
  },
];

/**
 * Everything one demo needs, ready to save: the deal's fields, the base
 * model, the market study, the key dates and the Downside model. `today` is
 * the person's own day (yyyy-mm-dd).
 */
export function buildDemo(kind, today) {
  const d = DEMOS.find((x) => x.kind === kind);
  if (!d) return null;
  const model = normalizeModel({
    ...d.model(),
    thesis: d.thesis,
    checklist: d.open.map((text) => ({ text })),
  });
  model.general.state = d.state;
  return {
    deal: { name: d.name, kind: d.kind, status: d.status, city: d.city, state: d.state, address: d.address, source: d.source, demo: true },
    model,
    market: d.market(model, today),
    dates: d.dates.map(([k, n, label], i) => ({ id: `dt-demo-${i}`, kind: k, label: label || '', on: dayFrom(today, n), note: '', done: n < 0 })),
    downside: downside(model),
  };
}
