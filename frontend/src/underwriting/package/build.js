// The deal package as plain data: sections made of blocks (a paragraph, a
// list of figures, a table). The on-screen preview, the PDF and the Excel
// file all read this one structure, so what is reviewed is what is sent.
//
//   block: { type: 'p', text }
//        | { type: 'verdict', text, tone, line }
//        | { type: 'h', text }
//        | { type: 'lines', rows: [[label, value]] }
//        | { type: 'list', items: [{ text, done }] }
//        | { type: 'table', head, rows: [{ cells, total, quiet }], align, note }
//        | { type: 'chart', spec, title, note }   a graphic (../viz/specs.js); the screen and the PDF paint the same one
//
// A section marked `wide` (the annual cash flow) gets a landscape page.
import {
  BUDGET_CATEGORIES, DEAL_KINDS, EXPENSE_BASES, LOAN_FUNDINGS, PACKAGE_SECTIONS, componentType, statusLabel,
} from '../engine/defaults';
import { driverDef, sensitivityGrid, tornado } from '../engine/analyze';
import { VERDICTS, count, day, fmtBy, money, monthWords, mult, pct, pts, verdictWords } from '../lib';
import { cashFlowRows, cellText } from './cashflow';
import { dealRead, marketRead, readText, salesRead } from '../read';
import { compStatus, latestRate } from '../engine/market';
import { whenToSell, whenToSellRead } from '../engine/whenToSell';
import { dateLabel, datedRows, datesRead, todayIso } from '../dealDates';
import { receivedView } from './received';
import {
  budgetSpec, capitalStackSpec, cashSpec, coverageSpec, equityFlowSpec, expensesSpec, fundingSpec, occupancySpec, phasesSpec,
  SALES_DRAWN, profitBridgeSpec, ratesSpec, rentBridgeSpec, salesSpec, supplySpec, tornadoSpec, unitMixSpec, usesSpec, whenToSellSpec,
} from '../viz/specs';
import { signOf } from '../../lib/numberText';

const row = (cells, o = {}) => ({ cells, total: !!o.total, quiet: !!o.quiet });
/** A chart block, or nothing when the spec has nothing to draw. */
const chart = (spec, title, note = '') => (spec ? [{ type: 'chart', spec, title, note }] : []);
const step = (d, s) => (s === 0 ? 'As Is' : `${s > 0 ? '+' : ''}${s}${d.unit === '%' ? '%' : d.unit === 'pts' ? ' pts' : d.unit === 'mo' ? ' mo' : ' yr'}`);
const catLabel = (k) => BUDGET_CATEGORIES.find((c) => c.key === k)?.label || 'Other';
const place = (deal) => [deal.address, [deal.city, deal.state].filter(Boolean).join(', ')].filter(Boolean).join(', ');

/** The heavy part (the model run again ~50 times), kept apart so a screen can work it out a beat later. */
export function packageExtras(model, market = null, rates = null) {
  const out = { grid: null, tornado: null, sell: null };
  try { out.sell = whenToSell(model, { market, rates }); } catch { /* the package still builds without it */ }
  try {
    const hasRent = model.components.some((c) => c.units.length || c.leases.length);
    if (hasRent) out.grid = { ...sensitivityGrid(model, { x: { key: 'exit_cap' }, y: { key: 'rent' }, metric: 'levered_irr' }), x: 'exit_cap', y: 'rent' };
    out.tornado = tornado(model, 'levered_irr');
  } catch { /* the package still builds without them */ }
  return out;
}

function summary({ deal, model, result, today }) {
  const k = result.metrics; const v = result.verdict;
  const read = readText(dealRead({ deal, model, result }));
  const blocks = [
    { type: 'verdict', text: verdictWords(v.verdict, v.targetPrice), tone: (VERDICTS[v.verdict] || VERDICTS.none).tone, line: v.line },
    ...(read ? [{ type: 'p', text: read }] : []),
    {
      type: 'lines', rows: [
        ['Purchase Price', money(k.price)],
        k.price_per_sf ? ['Price a Sq Ft', money(k.price_per_sf, { cents: true })] : null,
        ['Total Cost', money(k.total_cost)],
        ['Equity Needed', money(k.equity)],
        ['Year 1 NOI', money(k.noi_y1)],
        ['Stabilized NOI', money(k.stabilized_noi)],
        ['Going-In Cap Rate', pct(k.cap_in, 2)],
        ['Yield on Cost', pct(k.yoc, 2)],
        ['Levered IRR', pct(k.levered_irr)],
        ['Equity Multiple', mult(k.equity_multiple)],
        ['Profit', money(k.profit)],
        ['Lowest DSCR', mult(k.dscr_min)],
        ['Hold', `${model.general.holdYears} years`],
      ].filter(Boolean),
    },
    ...chart(cashSpec(result, { height: 150 }), 'Net Operating Income and Cash Flow After Debt'),
  ];
  if (v.checks.length) {
    blocks.push({ type: 'h', text: 'Against Our Rules' });
    blocks.push({
      type: 'table', head: ['Rule', 'Needs', 'Is', 'Result'], align: ['left', 'right', 'right', 'left'],
      rows: v.checks.map((c) => row([
        `${c.label}${c.must ? '' : ' (not a must-have)'}`, `${c.op === '>=' ? 'At least' : 'At most'} ${fmtBy(c.fmt, c.target, { asRule: true })}`,
        fmtBy(c.fmt, c.value, { asRule: true }), c.value === null ? 'No answer' : c.pass ? 'Passes' : 'Misses',
      ])),
    });
  }
  if (result.warnings.length) {
    blocks.push({ type: 'h', text: 'To Check' });
    blocks.push({ type: 'list', items: result.warnings.map((w) => ({ text: w.text })) });
  }
  blocks.push(...keyDates(deal, today));
  return blocks;
}

/** The deal's key dates: the sentences the screen reads, then every dated row in order. Nothing with no date on file. */
function keyDates(deal, today) {
  const at = today ? todayIso(new Date(today)) : undefined;       // the reader's own day, not UTC's
  const rows = datedRows(deal.dates, at);
  if (!rows.length) return [];
  const open = !['closed', 'passed'].includes(deal.status);
  const read = open ? datesRead(deal.dates, at).map((r) => r.text).join(' ') : '';
  return [
    { type: 'h', text: 'Key Dates' },
    ...(read ? [{ type: 'p', text: read }] : []),
    {
      type: 'table', head: ['What', 'Date', 'Where It Stands', 'Note'], align: ['left', 'left', 'left', 'left'],
      rows: rows.map((r) => row([dateLabel(r), day(r.on), r.done ? 'Done' : r.days < 0 ? 'Past, not marked done' : 'Ahead', r.note || ''])),
    },
  ];
}

function thesis({ model }) {
  const blocks = [];
  if (model.thesis.trim()) blocks.push({ type: 'p', text: model.thesis.trim() });
  const open = model.checklist.filter((q) => q.text.trim());
  if (open.length) {
    blocks.push({ type: 'h', text: 'Open Questions' });
    blocks.push({ type: 'list', items: open.map((q) => ({ text: q.text.trim(), done: q.done })) });
  }
  return blocks;
}

function property({ deal, model, result }) {
  const IP = model.inPlace; const z = result.sizes;
  const blocks = [{
    type: 'lines', rows: [
      place(deal) ? ['Location', place(deal)] : null,
      IP.yearBuilt ? ['Year Built', IP.yearBuilt] : null,
      IP.acres ? ['Land', `${count(IP.acres, 2)} acres`] : null,
      z.existingSf ? ['Rentable Sq Ft Today', count(z.existingSf)] : null,
      z.plannedSf !== z.existingSf ? ['Rentable Sq Ft Once Built', count(z.plannedSf)] : null,
      z.existingUnits ? ['Units Today', count(z.existingUnits)] : null,
      z.plannedUnits !== z.existingUnits ? ['Units Once Built', count(z.plannedUnits)] : null,
      IP.physicalOccPct !== null ? ['Physical Occupancy, as Presented', pts(IP.physicalOccPct, 0)] : null,
      IP.economicOccPct !== null ? ['Economic Occupancy, as Presented', pts(IP.economicOccPct, 0)] : null,
    ].filter(Boolean),
  }];
  const phaseName = (id) => (id ? model.phases.find((p) => p.id === id)?.name || 'A phase' : 'Existing');
  for (const c of model.components) {
    if (c.mode === 'units' && c.units.length) {
      const units = c.units.reduce((s, u) => s + u.count, 0); const sf = c.units.reduce((s, u) => s + u.count * u.sf, 0);
      const rent = c.units.reduce((s, u) => s + u.count * u.streetRate, 0);
      blocks.push({ type: 'h', text: `${c.name} - ${componentType(c.type).label}` });
      blocks.push({
        type: 'table', head: ['Type', 'Units', 'Sq Ft Each', 'In-Place Rent', 'Street Rate', 'A Sq Ft', model.phases.length ? 'Opens With' : null].filter(Boolean),
        align: ['left', 'right', 'right', 'right', 'right', 'right', 'left'],
        rows: [
          ...c.units.map((u) => row([u.label || '-', count(u.count), count(u.sf), u.phaseId ? '' : (u.inPlaceRate === null ? 'Street' : money(u.inPlaceRate, { cents: true })), money(u.streetRate, { cents: true }),
            u.sf ? money(u.streetRate / u.sf, { cents: true }) : '-', model.phases.length ? phaseName(u.phaseId) : null].filter((x) => x !== null))),
          row(['Total', count(units), units ? count(sf / units) : '-', '', units ? money(rent / units, { cents: true }) : '-', sf ? money(rent / sf, { cents: true }) : '-', model.phases.length ? '' : null].filter((x) => x !== null), { total: true }),
        ],
        note: `Stabilizes at ${c.stabilizedOccPct}% occupied. Rents grow ${c.rentGrowthPct}% a year.`,
      });
    } else if (c.mode === 'leases' && c.leases.length) {
      blocks.push({ type: 'h', text: `${c.name} - ${componentType(c.type).label}` });
      blocks.push({
        type: 'table', head: ['Tenant or Space', 'Sq Ft', 'Rent a Month', 'Bump', 'Term Left', 'After'], align: ['left', 'right', 'right', 'right', 'right', 'left'],
        rows: c.leases.map((l) => row([l.label || '-', l.sf ? count(l.sf) : '-', money(l.monthlyRent), `${l.escalatorPct}% every ${l.escalatorEveryMonths} mo`,
          l.termMonths ? `${l.termMonths} mo` : 'Through the hold', l.afterTerm === 'renew' ? 'Renews' : 'Leaves'])),
      });
    }
  }
  blocks.push(...chart(unitMixSpec(model), 'What Each Size Can Earn a Month', 'At street rate, with every unit rented.'));
  blocks.push(...chart(occupancySpec(result, model), 'How It Fills', result.phases.some((p) => p.resolved) ? 'The shaded months are construction.' : ''));
  return blocks;
}

/** The market study: the read, each competitor's newest rates, ours against theirs, the supply and the comparable sales. */
function market({ result }) {
  const f = result.market;
  if (!f || (!f.market.competitors.length && f.market.area.population === null && !f.sales)) return [];
  const a = f.market.area; const s = f.supply;
  const blocks = [];
  const read = readText(marketRead(f));
  if (read) blocks.push({ type: 'p', text: read });
  const cols = f.lines.filter((l) => l.n > 0 || l.ours).slice(0, 6);       // what fits across a page
  const gap = (g) => (g === null ? '-' : Math.abs(g) < 0.005 ? 'Level' : `${pct(Math.abs(g), 0)} ${g > 0 ? 'above' : 'below'}`);
  if (f.open.length) {
    blocks.push({ type: 'h', text: 'Competitors' });
    blocks.push({
      type: 'table', head: ['Competitor', 'Miles', 'Sq Ft', ...cols.map((l) => l.label), 'Occupied', 'Surveyed'],
      rows: [
        ...f.open.slice().sort((x, y) => (x.distanceMiles ?? 1e9) - (y.distanceMiles ?? 1e9)).map((c) => {
          const occ = c.surveys.find((x) => x.occupancyPct !== null)?.occupancyPct;
          return row([c.name || '-', c.distanceMiles !== null ? count(c.distanceMiles, 1) : '-', c.nrsf ? count(c.nrsf) : '-',
            ...cols.map((l) => { const r = latestRate(c, l.id); return r ? money(r.rate) : '-'; }),
            occ !== undefined && occ !== null ? `${count(occ)}%` : '-', c.surveys[0] ? day(c.surveys[0].date) : '-']);
        }),
        row(['Competitor Average', '', s.openSf ? count(s.openSf) : '', ...cols.map((l) => (l.avg ? money(l.avg) : '-')), f.occ !== null ? pct(f.occ, 0) : '-', ''], { total: true }),
        row(['Ours', '', s.ourExisting ? count(s.ourExisting) : '', ...cols.map((l) => (l.ours ? money(l.ours) : '-')), '', ''], { quiet: true }),
      ],
      note: f.lines.length > cols.length ? `${f.lines.length - cols.length} more sizes are tracked on the Market tab.` : '',
    });
  }
  const compared = f.lines.filter((l) => l.avg || l.ours);
  if (compared.length) {
    blocks.push({ type: 'h', text: 'Rates Against the Market' });
    blocks.push(...chart(ratesSpec(f), '', "Each size is measured against the competitors' own average for it. A dot to the right of the line is a rate above theirs."));
    blocks.push({
      type: 'table', head: ['Size', 'Ours', 'Their Average', 'Low', 'High', 'Surveyed', 'We Are', 'Since the Survey Before'],
      align: ['left', 'right', 'right', 'right', 'right', 'right', 'left', 'right'],
      rows: compared.map((l) => row([l.label || '-', l.ours ? money(l.ours) : '-', l.avg ? money(l.avg) : '-', l.low ? money(l.low) : '-', l.high ? money(l.high) : '-',
        l.n ? `${l.n} of ${f.open.length}` : '-', gap(l.gap), l.change === null ? '-' : `${signOf(l.change * 100, 1)}${pct(Math.abs(l.change), 1)}`])),
      note: f.rentGap !== null ? `Weighted by our own units, street rates are ${gap(f.rentGap).toLowerCase()}${Math.abs(f.rentGap) < 0.005 ? ' with' : ''} the competitors' average.` : '',
    });
  }
  if (f.coming.length) {
    blocks.push({ type: 'h', text: 'New Supply' });
    blocks.push({
      type: 'table', head: ['Project', 'Status', 'Sq Ft', 'Miles', 'Expected to Open'], align: ['left', 'left', 'right', 'right', 'right'],
      rows: f.coming.map((c) => row([c.name || '-', compStatus(c.status).label, c.nrsf ? count(c.nrsf) : '-', c.distanceMiles !== null ? count(c.distanceMiles, 1) : '-', c.opensOn ? day(c.opensOn) : '-'])),
    });
  }
  const per = (v) => (v !== null ? ` - ${v.toFixed(1)} a person` : '');
  const lines = [
    a.population !== null ? [`Population Within ${count(a.radiusMiles, 1)} Miles`, count(a.population)] : null,
    a.households !== null ? ['Households', count(a.households)] : null,
    a.medianIncome !== null ? ['Median Household Income', money(a.medianIncome)] : null,
    a.growthPct !== null ? ['Population Growth a Year', pts(a.growthPct)] : null,
    s.now ? ['Storage in the Area Today', `${count(s.now)} sq ft${per(s.perPersonNow)}`] : null,
    s.comingSf ? ['Coming Nearby', `${count(s.comingSf)} sq ft`] : null,
    s.ourNew ? ['This Deal Adds', `${count(s.ourNew)} sq ft`] : null,
    s.all > s.now ? ['With All of It', `${count(s.all)} sq ft${per(s.perPersonAll)}`] : null,
    a.source ? ['Source', a.source] : null,
  ].filter(Boolean);
  blocks.push(...chart(supplySpec(f), ''));
  if (lines.length) { blocks.push({ type: 'h', text: 'The Trade Area' }); blocks.push({ type: 'lines', rows: lines }); }
  const sold = f.sales;
  if (sold) {
    const cap = (v) => (v > 0 ? pts(v, 2) : '-');
    const usd = (v) => (v > 0 ? money(v, { cents: true }) : '-');
    blocks.push({ type: 'h', text: 'Comparable Sales' });
    blocks.push({ type: 'p', text: readText(salesRead(f)) });
    blocks.push({
      type: 'table', head: ['Property', 'Place', 'Sold', 'Price', 'Sq Ft', '$ / Sq Ft', 'Cap Rate'], align: ['left', 'left', 'right', 'right', 'right', 'right', 'right'],
      rows: [
        ...sold.rows.map((r) => row([r.name || '-', r.place || '-', r.soldOn ? day(r.soldOn) : '-', r.price > 0 ? money(r.price) : '-', r.nrsf > 0 ? count(r.nrsf) : '-', usd(r.psf), cap(r.capRatePct)])),
        sold.count > 1 && (sold.psf.avg !== null || sold.cap.avg !== null) ? row(['Average', '', '', '', '', usd(sold.psf.avg), cap(sold.cap.avg)], { total: true }) : null,
        sold.ours !== null ? row(['Ours', '', '', money(result.metrics.price), '', usd(sold.ours), sold.ourCap !== null ? `${cap(sold.ourCap)} exit` : '-'], { quiet: true }) : null,
      ].filter(Boolean),
      note: [sold.cap.n > 0 && sold.cap.n < sold.count ? `${sold.cap.n} of the ${sold.count} sales ${sold.cap.n === 1 ? 'gives' : 'give'} a cap rate.` : '',
        sold.rows.some((r) => r.source) ? `Sources: ${[...new Set(sold.rows.map((r) => r.source.trim()).filter(Boolean))].join(', ')}.` : ''].filter(Boolean).join(' '),
    });
    blocks.push(...chart(salesSpec(f), '', `Each bar is what a sale went for over its rentable sq ft. Ours is our price over the sq ft we are buying.${sold.psf.n > SALES_DRAWN ? ` The ${SALES_DRAWN} newest sales are drawn.` : ''}`));
  }
  if (f.market.notes.trim()) blocks.push({ type: 'p', text: f.market.notes.trim() });
  return blocks;
}

function year1({ model, result }) {
  const IP = model.inPlace; const k = result.metrics; const P = model.purchase.price;
  const t12 = IP.t12Revenue || IP.t12Expenses ? IP.t12Revenue - IP.t12Expenses : null;
  const cap = (noi) => (P > 0 && noi !== null ? pct(noi / P, 2) : '-');
  const y1 = result.years[0];
  const rows = [
    IP.brokerNoi ? row(['Broker', '', '', money(IP.brokerNoi), cap(IP.brokerNoi)]) : null,
    t12 !== null ? row(['Trailing 12 Months', money(IP.t12Revenue), money(IP.t12Expenses), money(t12), cap(t12)]) : null,
    row(['Ours, Year 1', money(y1?.egi), money(y1?.opex), money(k.noi_y1), cap(k.noi_y1)], { total: true }),
    row(['Ours, Stabilized', '', '', money(k.stabilized_noi), cap(k.stabilized_noi)]),
  ].filter(Boolean);
  const blocks = [{ type: 'table', head: ['', 'Income', 'Expenses', 'NOI', 'Cap Rate at This Price'], rows }];
  blocks.push(...chart(rentBridgeSpec(result, 1), 'From Rent to Net Operating Income, Year 1'));
  const lines = result.lines.expense.filter((l) => !l.belowNoi && Math.abs(y1?.expense?.[l.id] || 0) > 0.5);
  if (lines.length) {
    blocks.push({ type: 'h', text: 'Our Year 1 Expenses' });
    blocks.push(...chart(expensesSpec(result, 1), ''));
    blocks.push({
      type: 'table', head: ['Line', 'A Year', 'Of Income'],
      rows: [...lines.map((l) => row([l.label || 'Expense', money(y1.expense[l.id]), y1.egi ? pct(y1.expense[l.id] / y1.egi) : '-'])),
        row(['Operating Expenses', money(y1.opex), y1.egi ? pct(y1.opex / y1.egi) : '-'], { total: true })],
      note: model.tax.method === 'reassess' ? `Property tax is figured on ${model.tax.assessedPctOfPrice}% of the purchase price at ${model.tax.ratePct}%, not on what the seller pays today.` : '',
    });
  }
  return blocks;
}

const factText = (fmt, v) => (fmt === 'money' ? money(Number(v)) : fmt === 'pct' ? pts(Number(v)) : fmt === 'int' ? count(Number(v))
  : fmt === 'year' ? String(Math.round(Number(v))) : fmt === 'num' ? count(Number(v), 2) : String(v));

/**
 * What was received on the deal (its Received tab): each package and what was done with it,
 * the seller's own income and expense lines as printed, and where every figure that was kept
 * says so in the files. `received` is the deal's packages; with none the section is left out.
 */
function received({ received: packages }) {
  const view = receivedView(packages);
  if (!view) return [];
  // One sentence a package: a name can be long, and a sentence wraps where a table row cannot.
  const came = (p) => (p.ours ? `brought in on ${day(p.createdAt)} with no file - ${p.oursCame}`
    : `${p.sender ? `from ${p.sender}` : 'received'} on ${day(p.createdAt)}, ${p.files ? `${p.files} ${p.files === 1 ? 'file' : 'files'}` : 'no file stored'}`);
  const blocks = [{ type: 'list', items: view.packages.map((p) => ({ text: `${p.name}, ${came(p)}. ${p.done}.` })) }];

  if (view.seller) {
    const { income, expenses, pkgName } = view.seller;
    const sum = (rows) => rows.reduce((s, x) => s + x.amount, 0);
    const lines = (rows) => rows.map((x) => row([x.label, money(x.amount), x.source || '']));
    blocks.push({ type: 'h', text: "The Seller's Trailing Twelve Months, as Printed" });
    blocks.push({
      type: 'table', head: ['Line', 'A Year', 'Where It Says So'], align: ['left', 'right', 'left'],
      rows: [
        ...lines(income), ...(income.length ? [row(['Income', money(sum(income)), ''], { total: true })] : []),
        ...lines(expenses), ...(expenses.length ? [row(['Expenses', money(sum(expenses)), ''], { total: true })] : []),
        ...(income.length && expenses.length ? [row(['Net Operating Income', money(sum(income) - sum(expenses)), ''], { total: true })] : []),
      ],
      note: `As printed in ${pkgName}. These are the seller's lines and are never put into our expenses; ours are under Year 1.`,
    });
  }

  if (view.kept.length) {
    blocks.push({ type: 'h', text: 'Where the Kept Figures Came From' });
    // One package behind them all is said once, under the table; several get a column.
    const one = view.onePackage;
    blocks.push({
      type: 'table', head: ['Figure', 'As Read', 'Where It Says So', ...(one ? [] : ['Package'])], align: ['left', 'right', 'left', 'left'],
      rows: view.kept.map((x) => row([x.label, factText(x.fmt, x.value), x.source, ...(one ? [] : [x.pkgName])])),
      note: `${one ? `All from ${view.kept[0].pkgName}. ` : ''}Each was ticked by a person on the Received tab. A figure changed in the model since then is the model's, not the package's.`,
    });
  }
  return blocks;
}

function sourcesUses({ result }) {
  const su = result.su; const n = Math.max(su.sources.length, su.uses.length);
  const total = (list) => list.reduce((s, r) => s + r.amount, 0);
  const share = (r, list) => (total(list) ? pct(r.amount / total(list), 0) : '');
  return [...chart(capitalStackSpec(result), ''), ...chart(usesSpec(result), 'Where the Money Goes'), {
    type: 'table', head: ['Sources', '', '', 'Uses', '', ''], align: ['left', 'right', 'right', 'left', 'right', 'right'],
    rows: [
      ...Array.from({ length: n }, (_, i) => row([
        su.sources[i]?.label || '', su.sources[i] ? money(su.sources[i].amount) : '', su.sources[i] ? share(su.sources[i], su.sources) : '',
        su.uses[i]?.label || '', su.uses[i] ? money(su.uses[i].amount) : '', su.uses[i] ? share(su.uses[i], su.uses) : '',
      ])),
      row(['Total', money(total(su.sources)), '', 'Total', money(total(su.uses)), ''], { total: true }),
    ],
  }];
}

function build({ model, result }) {
  if (!model.phases.length && !model.capex.length) return [];
  const blocks = [];
  if (result.phases.length) {
    blocks.push({
      type: 'table', head: ['Phase', 'Starts', 'Opens', 'Cost', 'Adds', 'A Sq Ft'], align: ['left', 'left', 'left', 'right', 'right', 'right'],
      rows: [
        ...result.phases.map((p) => row([
          p.name, p.resolved ? monthWords(model, p.start) : 'Never during the hold', p.resolved ? monthWords(model, p.end + 1) : '-', money(p.total),
          p.newSf ? `${count(p.newSf)} sq ft` : '-', p.newSf ? money(p.total / p.newSf, { cents: true }) : '-',
        ])),
        result.phases.length > 1 ? row(['All Phases', '', '', money(result.acq.consTotal), '', ''], { total: true }) : null,
      ].filter(Boolean),
    });
    blocks.push(...chart(phasesSpec(result, model), 'When It Happens'));
    blocks.push(...chart(fundingSpec(result, model), 'Spent So Far and the Loan Balance', 'The gap between the two lines is the equity in the deal.'));
    blocks.push(...chart(budgetSpec(result), 'The Budget by Kind of Cost'));
    for (const p of result.phases) {
      const def = model.phases.find((x) => x.id === p.id);
      blocks.push({ type: 'h', text: `${p.name} Budget` });
      if (def?.start.type === 'trigger') {
        const comp = model.components.find((c) => c.id === def.start.componentId);
        blocks.push({ type: 'p', text: `Starts ${def.start.lagMonths} months after ${comp ? comp.name : 'what is open'} reaches ${def.start.thresholdPct}% occupied.` });
      }
      blocks.push({
        type: 'table', head: ['Line', 'Category', 'Amount'], align: ['left', 'left', 'right'],
        rows: [...p.lines.map((l) => row([l.label || '-', catLabel(l.category), money(l.amount)])), row(['Total', '', money(p.total)], { total: true })],
      });
      if (def?.notes.trim()) blocks.push({ type: 'p', text: def.notes.trim() });
    }
  }
  if (model.capex.length) {
    blocks.push({ type: 'h', text: 'Scheduled Capital' });
    blocks.push({ type: 'table', head: ['Item', 'When', 'Amount'], align: ['left', 'left', 'right'], rows: model.capex.map((c) => row([c.label || '-', monthWords(model, c.month), money(c.amount)])) });
  }
  return blocks;
}

/**
 * The annual cash flow. A hold of ten years is one table (closing, the years,
 * the buyer's year); a longer one is cut into tables of even width, so the
 * last table is never a lone column.
 */
function proforma({ result }, per = 12) {
  const { cols, rows } = cashFlowRows(result);
  const size = Math.ceil(cols.length / Math.ceil(cols.length / per));
  const blocks = [];
  for (let at = 0; at < cols.length; at += size) {
    const part = cols.slice(at, at + size);
    blocks.push({
      type: 'table', head: ['', ...part.map((c) => c.label)], compact: true,
      rows: rows.map((r) => (r.gap ? { gap: true } : row([r.label, ...r.cells.slice(at, at + size).map((v) => cellText(r.kind, v))], { total: r.total, quiet: r.quiet }))),
    });
  }
  return blocks;
}

function debt({ model, result }) {
  if (!result.loans.length) return [{ type: 'p', text: 'No debt: the deal is paid for with equity.' }];
  const k = result.metrics;
  const fund = (key) => LOAN_FUNDINGS.find((f) => f.key === key)?.label || '';
  return [
    {
      type: 'table', head: ['Loan', 'Funds', 'Amount', 'Rate', 'Interest Only', 'Amortization', 'Paid Off'], align: ['left', 'left', 'right', 'right', 'right', 'right', 'left'],
      rows: result.loans.map((l) => {
        const def = model.loans.find((x) => x.id === l.id);
        return row([l.name, l.firstMonth === null ? 'Never funds' : `${fund(l.funding)}${l.firstMonth ? `, ${monthWords(model, l.firstMonth)}` : ''}`, money(l.amount + l.capInt), pts(l.ratePct, 2),
          def?.ioMonths ? `${def.ioMonths} mo` : '-', def?.amortYears ? `${def.amortYears} yr` : 'None', l.payoffMonth !== null && l.payoffMonth < result.H ? monthWords(model, l.payoffMonth) : 'At the sale']);
      }),
    },
    {
      type: 'lines', rows: [
        ['Most Debt at One Time', money(k.debt)], ['Loan to Cost', pct(k.ltc)], ['Lowest DSCR', mult(k.dscr_min)], ['Stabilized DSCR', mult(k.dscr_stab)],
        ['Stabilized Debt Yield', pct(k.debt_yield)], ['Breakeven Occupancy', pct(k.breakeven_occ)],
      ],
    },
    ...chart(coverageSpec(result, model), 'Debt Coverage by Year', "Net operating income over that year's debt service."),
    ...ratesLine(result),
  ];
}

/** "Rates on 12/21/2026: ..." - today's rates beside the loans (Neil, 12/21/2026). Nothing when none were read. */
export function ratesLine(result) {
  const k = result.metrics;
  if (k.t10_today === null || k.t10_today === undefined) return [];
  const bp = (v) => `${Math.abs(Math.round(v * 10000))} bp ${v >= 0 ? 'over' : 'under'} it`;
  const parts = [`10-Year Treasury ${pct(k.t10_today, 2)}`, k.sofr_today !== null && `SOFR ${pct(k.sofr_today, 2)}`].filter(Boolean).join(', ');
  const vs = [k.loan_over_t10 !== null && `the loan rate is ${bp(k.loan_over_t10)}`, k.exit_cap_over_t10 !== null && `the exit cap rate ${bp(k.exit_cap_over_t10)}`].filter(Boolean);
  return [{ type: 'p', text: `Rates${result.ratesAsOf ? ` on ${day(result.ratesAsOf)}` : ''}: ${parts}${vs.length ? ` - ${vs.join(' and ')}` : ''}.` }];
}

/** When to Sell: the read, the picture and a row a year. Nothing until the extras are worked out. */
function sellBlocks(sell) {
  if (!sell?.best) return [];
  const judged = sell.rows.some((r) => r.passes !== null);
  const read = whenToSellRead(sell).join(' ');
  return [
    { type: 'h', text: 'When to Sell' },
    ...(read ? [{ type: 'p', text: read }] : []),
    ...chart(whenToSellSpec(sell), ''),
    {
      type: 'table', head: ['Sell at the End Of', 'Sale Price', 'Levered IRR', 'Equity Multiple', 'Profit', 'Investor IRR', ...(judged ? ['Must-Have Rules'] : [])],
      rows: sell.rows.map((r) => row([`Year ${r.y}${r.plan ? ' - the plan' : ''}`, money(r.value), pct(r.irr), mult(r.multiple), money(r.profit), pct(r.lpIrr), ...(judged ? [r.passes ? 'Pass' : 'Miss'] : [])], { total: r.plan })),
      note: 'Each row is the whole model run again with the sale moved to that year; nothing else changes.',
    },
  ];
}

function returns({ model, result, extras }) {
  const k = result.metrics; const wf = result.waterfall; const x = result.exit;
  const blocks = [
    {
      type: 'lines', rows: [
        ['Levered IRR', pct(k.levered_irr)], ['Unlevered IRR', pct(k.unlevered_irr)], ['Equity Multiple', mult(k.equity_multiple)], ['Profit', money(k.profit)],
        ['Stabilized Cash on Cash', pct(k.coc_stab)], ['Net Present Value', `${money(k.npv)} at ${model.general.discountRatePct}%`],
        ['Stabilized', result.stabilizes ? monthWords(model, result.stabMonth) : 'Not during the hold'],
        ...result.custom.filter((c) => c.label && !c.error).map((c) => [c.label, fmtBy(c.fmt, c.value)]),
      ],
    },
    ...chart(profitBridgeSpec(result), 'What Goes In and What Comes Back'),
    ...chart(equityFlowSpec(result), "The Equity's Cash, Year by Year", 'The sale is in the last year.'),
    { type: 'h', text: 'The Sale' },
    {
      type: 'lines', rows: [
        ['Sold', `End of year ${model.general.holdYears}`], ['Exit Cap Rate', pts(model.exit.capRatePct, 2)], ['NOI the Price Is Set On', money(x.noi)], ['Sale Price', money(x.value)],
        ['Selling Costs', money(-x.sellingCosts)], x.payoff ? ['Loans Paid Off', money(-x.payoff)] : null, ['Cash to Equity at the Sale', money(x.net)],
      ].filter(Boolean),
    },
    ...sellBlocks(extras?.sell),
    { type: 'h', text: 'Who Gets What' },
    {
      type: 'table', head: ['', 'Put In', 'Gets Back', 'Multiple', 'IRR'],
      rows: [
        row(['Investors', money(wf.lpIn), money(wf.lpOut), mult(wf.lpMultiple), pct(wf.lpIrr)]),
        row(['Sponsor', money(wf.gpIn), money(wf.gpOut), mult(wf.gpMultiple), pct(wf.gpIrr)]),
        row(['Whole Deal', money(k.equity), money(k.distributed), mult(k.equity_multiple), pct(k.levered_irr)], { total: true }),
      ],
      note: `Investors put in ${model.equity.lpPct}% of the equity. `
        + [...model.equity.tiers].sort((a, b) => (a.hurdlePct === null ? 1 : b.hurdlePct === null ? -1 : a.hurdlePct - b.hurdlePct))
          .map((t) => (t.hurdlePct === null ? `After that, ${t.promotePct}% promote.` : `${t.promotePct}% promote until they earn ${t.hurdlePct}%.`)).join(' '),
    },
  ];
  return blocks;
}

function sensitivity({ extras }) {
  const blocks = [];
  const g = extras?.grid;
  if (g) {
    const dx = driverDef(g.x); const dy = driverDef(g.y);
    blocks.push({ type: 'h', text: `Levered IRR: ${dy.label} Down, ${dx.label} Across` });
    blocks.push({
      type: 'table', head: ['', ...g.xs.map((s) => step(dx, s))],
      rows: g.ys.map((s, i) => row([step(dy, s), ...g.rows[i].map((v) => fmtBy(g.fmt, v, { asRule: true }))], { total: s === 0 })),
    });
  }
  const t = extras?.tornado;
  const moved = (t?.rows || []).filter((r) => r.swing > 1e-9).slice(0, 8);
  if (moved.length) {
    const f = (v) => (v === null ? '-' : fmtBy(t.fmt, v, { asRule: true }));
    blocks.push({ type: 'h', text: 'What Moves the Levered IRR Most' });
    blocks.push(...chart(tornadoSpec(t), ''));
    blocks.push({
      type: 'table', head: ['Input', 'Moved Down', 'Gives', 'Moved Up', 'Gives'], align: ['left', 'right', 'right', 'right', 'right'],
      rows: moved.map((r) => row([r.label, r.lo === null ? '-' : step(r, r.lo), f(r.low), r.hi === null ? '-' : step(r, r.hi), f(r.high)])),
      note: `As it stands: ${f(t.base)}. Each row moves one input and leaves the rest alone.`,
    });
  }
  return blocks;
}

function assumptions({ model }) {
  const P = model.purchase; const T = model.tax;
  const blocks = [{
    type: 'lines', rows: [
      model.general.startDate ? ['Closing', monthWords(model, 0)] : null,
      ['Hold', `${model.general.holdYears} years`],
      ['Closing Costs', `${P.closingPct}%${P.closingFixed ? ` plus ${money(P.closingFixed)}` : ''}`],
      P.dueDiligence ? ['Due Diligence', money(P.dueDiligence)] : null,
      P.acquisitionFeePct ? ['Acquisition Fee', `${P.acquisitionFeePct}%`] : null,
      P.initialCapex ? ['Day-One Repairs and Capital', money(P.initialCapex)] : null,
      P.workingCapital ? ['Working Capital', money(P.workingCapital)] : null,
      ['Property Tax', T.method === 'reassess' ? `${T.ratePct}% of ${T.assessedPctOfPrice}% of the price, growing ${T.growthPct}% a year` : `${money(T.currentTax)} today, growing ${T.growthPct}% a year`],
      model.phases.length ? ['Construction Cost Inflation', `${model.general.costInflationPct}% a year`] : null,
      ['Exit Cap Rate', `${model.exit.capRatePct}% on ${model.exit.noiBasis === 'forward' ? "the buyer's next 12 months" : 'our last 12 months'}`],
      ['Selling Costs', `${model.exit.sellingCostPct}%`],
      model.equity.assetMgmtPctEgi ? ['Asset Management Fee', `${model.equity.assetMgmtPctEgi}% of income`] : null,
    ].filter(Boolean),
  }];
  if (model.expenses.length) {
    const basis = (e) => {
      const b = EXPENSE_BASES.find((x) => x.key === e.basis);
      if (e.basis === 'property_tax') return 'Property tax rule';
      if (e.basis === 'formula') return e.formula || 'Formula';
      return `${b.unit === '%' ? `${e.amount}%` : money(e.amount, { cents: e.basis !== 'fixed_year' })} - ${b.label.replace(/^[$%] /, '')}`;
    };
    blocks.push({ type: 'h', text: 'Expense Lines' });
    blocks.push({
      type: 'table', head: ['Line', 'Figured As', 'Growth'], align: ['left', 'left', 'right'],
      rows: model.expenses.map((e) => row([`${e.label || 'Expense'}${e.belowNoi ? ' (below NOI)' : ''}`, basis(e), ['pct_egi', 'property_tax', 'formula'].includes(e.basis) ? '' : `${e.growthPct}%`])),
    });
  }
  if (model.variables.filter((v) => v.name).length) {
    blocks.push({ type: 'h', text: 'Our Own Numbers' });
    blocks.push({ type: 'table', head: ['Name', 'Value', 'What It Is'], align: ['left', 'left', 'left'], rows: model.variables.filter((v) => v.name).map((v) => row([v.name, v.value, v.note])) });
  }
  return blocks;
}

const BUILDERS = { summary, thesis, property, market, year1, received, sources_uses: sourcesUses, build, proforma, debt, returns, sensitivity, assumptions };

/**
 * { title, subtitle, stamp, sections: [{ key, title, wide, blocks }], disclaimer }
 * Sections the deal hides (model.package.hidden) or that have nothing to say
 * are left out.
 */
export function buildPackage({ deal, scenario, model, result, extras, today, received: packages = null }) {
  const ctx = { deal, scenario, model, result, extras, received: packages, today };
  const kind = DEAL_KINDS.find((k) => k.key === deal.kind)?.label || '';
  const sections = PACKAGE_SECTIONS
    .filter((s) => !model.package.hidden.includes(s.key))
    .map((s) => ({ key: s.key, title: s.label, wide: s.key === 'proforma', blocks: BUILDERS[s.key](ctx) }))
    .filter((s) => s.blocks.length);
  return {
    title: deal.name,
    subtitle: [place(deal), kind, statusLabel(deal.status)].filter(Boolean).join(' - '),
    stamp: [scenario?.name ? `Scenario: ${scenario.name}` : '', today ? `Prepared ${day(today)}` : ''].filter(Boolean).join(' - '),
    sections,
    disclaimer: 'A screening model built from the assumptions shown. It is not an appraisal, an offer or investment advice; confirm the figures before relying on them.',
  };
}
