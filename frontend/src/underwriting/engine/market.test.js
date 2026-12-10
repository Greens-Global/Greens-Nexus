// The market study (engine/market.js): the figures it comes to, how
// competitors are brought in without doubling up, how it reaches the rules
// and the read, that a deal with no study is exactly as it was, and the
// comparable sales that hold our price and exit cap rate against the market's.
import { describe, it, expect } from 'vitest';
import { analyze, sensitivityGrid, tornado } from './analyze';
import { runModel } from './run';
import { buildStarter } from './starters';
import { normalizeModel } from './defaults';
import {
  MAX_SALES, NO_MARKET_METRICS, applyMarketRates, applyOffering, emptyMarket, fromOperations, fromPastedText, hasMarket, latestRate, linesFromUnitMix, marketFigures,
  mergeCompetitors, normalizeMarket, ourPricePerSf, rateHistory, sale, toCompSet,
} from './market';
import { dealRead, marketRead, readText, salesRead } from '../read';
import { buildPackage } from '../package/build';
import { packagePdf } from '../package/pdf';
import { packageXlsx } from '../package/xlsx';
import { PDFDocument } from 'pdf-lib';
import * as XLSX from 'xlsx';

const TODAY = '2026-12-09';
/** A model with two unit types we can reason about: 100 x 10x10 at $150 and 50 x 10x20 at $240, all existing. */
function model() {
  const m = buildStarter('storage_acquisition', { price: 8400000 });
  m.components[0].units = [
    { id: 'u1', label: '10 x 10 Climate', count: 100, sf: 100, occupied: 90, inPlaceRate: null, streetRate: 150, phaseId: '' },
    { id: 'u2', label: '10 x 20 Drive-Up', count: 50, sf: 200, occupied: 45, inPlaceRate: null, streetRate: 240, phaseId: '' },
  ];
  m.components = m.components.slice(0, 1);
  return normalizeModel(m);
}
/** Two open competitors with two surveys each, one being built, and a trade area of 20,000 people. */
function study() {
  return normalizeMarket({
    area: { radiusMiles: 3, population: 20000 },
    lines: [{ id: 'a', label: '10x10 Climate', sf: 100 }, { id: 'b', label: '10x20 Drive-Up', sf: 200 }, { id: 'c', label: '5x5', sf: 25 }],
    competitors: [
      { id: 'c1', name: 'Lock Box Storage', distanceMiles: 1.2, nrsf: 60000, status: 'open', surveys: [
        { date: '2026-09-01', rates: { a: 120, b: 190 }, occupancyPct: 90 },
        { date: '2026-12-01', rates: { a: 130, b: 200 }, occupancyPct: 92 },
      ] },
      { id: 'c2', name: 'Birchside Mini', distanceMiles: 2.4, nrsf: 40000, status: 'open', surveys: [
        { date: '2026-11-15', rates: { a: 140 }, occupancyPct: 88 },
      ] },
      { id: 'c3', name: 'Summit Self Storage', nrsf: 50000, status: 'construction', opensOn: '2027-06-01', surveys: [] },
      { id: 'c4', name: 'Old Depot Storage', nrsf: 30000, status: 'closed', surveys: [{ date: '2026-12-05', rates: { a: 500 } }] },
    ],
  });
}

describe('the market figures', () => {
  it('takes each open competitor\'s newest rate, and compares it with the unit type named like it', () => {
    const f = marketFigures(study(), model(), { today: TODAY });
    const [a, b, c] = f.lines;
    expect(a).toMatchObject({ avg: 135, low: 130, high: 140, n: 2, ours: 150, ourCount: 100 });   // the closed one's $500 is not the market
    expect(a.gap).toBeCloseTo(150 / 135 - 1, 6);
    expect(b).toMatchObject({ avg: 200, n: 1, ours: 240 });
    expect(c).toMatchObject({ avg: null, n: 0, ours: null, gap: null });
    // Weighted by OUR units: (100*150 + 50*240) / (100*135 + 50*200) - 1.
    expect(f.rentGap).toBeCloseTo(27000 / 23500 - 1, 6);
    // Same competitor, its newest rate against the one before it.
    expect(a.change).toBeCloseTo(130 / 120 - 1, 6);
    expect(latestRate(study().competitors[0], 'a')).toMatchObject({ rate: 130, date: '2026-12-01', prev: 120 });
  });

  it('counts the storage the area has a person, today and with what is coming', () => {
    const f = marketFigures(study(), model(), { today: TODAY });
    const ours = 100 * 100 + 50 * 200;                       // 20,000 sq ft, all existing
    expect(f.supply).toMatchObject({ openSf: 100000, comingSf: 50000, ourExisting: ours, ourNew: 0 });
    expect(f.supply.perPersonNow).toBeCloseTo(120000 / 20000, 6);
    expect(f.supply.perPersonAll).toBeCloseTo(170000 / 20000, 6);
    expect(f.supply.added).toBeCloseTo(50000 / 120000, 6);
    expect(f.occ).toBeCloseTo(0.9, 6);                       // 92 and 88, each one's newest
    expect(f.newest).toBe('2026-12-05');
  });

  it('a size tied to a unit type follows the tie, whatever it is called', () => {
    const mk = study();
    mk.lines[2].unitId = 'u2';
    mk.competitors[0].surveys[0].rates.c = 100;
    const f = marketFigures(mk, model(), { today: TODAY });
    expect(f.lines[2]).toMatchObject({ ours: 240, avg: 100, matched: ['u2'] });
  });

  it('flags rents above the market, an area that reads as full, and a survey gone old', () => {
    const mk = study();
    const words = (x) => marketFigures(x, model(), { today: TODAY }).warnings.map((w) => w.text).join(' | ');
    expect(words(mk)).toMatch(/15% above the competitors' average/);
    expect(words(mk)).toMatch(/50,000 sq ft is planned or being built/);
    expect(words(mk)).not.toMatch(/set as full/);            // 8.5 a person, under the 9 set
    mk.area.fullSfPerPerson = 8;
    expect(words(mk)).toMatch(/8\.5 sq ft of storage a person - above the 8 set as full/);
    mk.area.rentGapWarnPct = 20;
    expect(words(mk)).not.toMatch(/above the competitors' average/);
    expect(marketFigures(mk, model(), { today: '2027-06-01' }).warnings.map((w) => w.text).join(' ')).toMatch(/178 days old/);
    expect(marketFigures(mk, model(), { today: TODAY }).warnings.every((w) => w.where === 'market')).toBe(true);
  });

  it('is nothing at all when there is no study', () => {
    expect(marketFigures(null, model())).toBeNull();
    expect(marketFigures(emptyMarket(), model())).toBeNull();
    expect(hasMarket(emptyMarket())).toBe(false);
    expect(normalizeMarket({ competitors: 'nope', lines: null, area: 7 }).competitors).toEqual([]);
  });

  it('keeps surveys newest first and drops a rate that is not a number', () => {
    const mk = normalizeMarket({ competitors: [{ name: 'X', surveys: [{ date: '2026-01-01', rates: { a: 'abc', b: -5, c: 99 } }, { date: '2026-06-01', rates: {} }] }] });
    expect(mk.competitors[0].surveys.map((s) => s.date)).toEqual(['2026-06-01', '2026-01-01']);
    expect(mk.competitors[0].surveys[1].rates).toEqual({ c: 99 });
  });

  it('charts a size as the average on each survey day, each competitor at its newest rate by then', () => {
    expect(rateHistory(study(), 'a')).toEqual([
      { date: '2026-09-01', avg: 120, low: 120, high: 120, n: 1 },
      { date: '2026-11-15', avg: 130, low: 120, high: 140, n: 2 },
      { date: '2026-12-01', avg: 135, low: 130, high: 140, n: 2 },
    ]);
  });
});

describe('what the study changes, and what it never does', () => {
  it('moves no dollar by itself: the same model runs to the same numbers with a study and without', () => {
    const m = model();
    const plain = analyze(m);
    const withStudy = analyze(m, { market: study(), today: TODAY });
    for (const key of ['levered_irr', 'noi_y1', 'total_cost', 'equity', 'profit', 'yoc']) expect(withStudy.metrics[key]).toBe(plain.metrics[key]);
    expect(plain.market).toBeNull();
    expect(plain.metrics.rent_vs_market).toBeNull();
    expect(withStudy.metrics.rent_vs_market).toBeCloseTo(27000 / 23500 - 1, 6);
    expect(withStudy.warnings.some((w) => w.where === 'market')).toBe(true);
    expect(plain.warnings.some((w) => w.where === 'market')).toBe(false);
  });

  it('a rule can read the study, and says "no figure" when there is none', () => {
    const m = model();
    m.criteria = [{ id: 'r1', metric: 'rent_vs_market', op: '<=', value: 10, must: true }];
    const none = analyze(m).verdict.checks[0];
    expect(none).toMatchObject({ value: null, pass: false, label: 'Our Rents vs. Competitors' });
    const miss = analyze(m, { market: study(), today: TODAY }).verdict;
    expect(miss.checks[0].value).toBeCloseTo(14.89, 1);
    expect(miss.checks[0].pass).toBe(false);
    // A lower PRICE does not move our rents against the market, so the verdict is Pass, not a lower price.
    expect(miss.verdict).toBe('pass');
    m.criteria[0].value = 20;
    expect(analyze(m, { market: study(), today: TODAY }).verdict.checks[0].pass).toBe(true);
  });

  it('a formula can read it too', () => {
    const m = model();
    m.metrics = [{ id: 'x1', label: 'Room Above the Market', fmt: 'pct', formula: '0.20 - rent_vs_market' }];
    const r = runModel(normalizeModel(m), { market: study(), today: TODAY });
    expect(r.custom[0].value).toBeCloseTo(0.2 - (27000 / 23500 - 1), 6);
    expect(runModel(normalizeModel(m)).custom[0].value).toBeCloseTo(0.2, 6);       // no study reads as zero in a formula
  });

  it('the sensitivity tables read it: our rents against the market move with Rental Rates and with nothing else', () => {
    const m = model();
    const opts = { market: study(), today: TODAY };
    const base = 27000 / 23500 - 1;
    const g = sensitivityGrid(m, { x: { key: 'rent' }, y: { key: 'exit_cap' }, metric: 'rent_vs_market' }, opts);
    expect(g.fmt).toBe('pct');
    const at = (step) => g.rows[g.ys.indexOf(0)][g.xs.indexOf(step)];
    expect(at(0)).toBeCloseTo(base * 100, 6);
    expect(at(10)).toBeCloseTo((27000 * 1.1 / 23500 - 1) * 100, 6);
    expect(at(-10)).toBeCloseTo((27000 * 0.9 / 23500 - 1) * 100, 6);
    // The exit cap is not a rent: every row down the table is the same.
    for (const row of g.rows) expect(row[g.xs.indexOf(5)]).toBeCloseTo(at(5), 9);
    // With no study there is no figure, in every cell - as on the rail.
    expect(sensitivityGrid(m, { x: { key: 'rent' }, y: { key: 'exit_cap' }, metric: 'rent_vs_market' }).rows.flat().every((v) => v === null)).toBe(true);
    // A formula of ours built on the market answers in the table what it answers on the rail.
    m.metrics = [{ id: 'x1', label: 'Room Above the Market', fmt: 'pct', formula: '0.20 - rent_vs_market' }];
    const own = sensitivityGrid(normalizeModel(m), { x: { key: 'rent' }, y: { key: 'exit_cap' }, metric: 'm:x1' }, opts);
    expect(own.rows[own.ys.indexOf(0)][own.xs.indexOf(0)]).toBeCloseTo((0.2 - base) * 100, 6);
    // What moves it most is Rental Rates, alone; and the study moves no dollar in a table either.
    const t = tornado(m, 'rent_vs_market', opts);
    expect(t.rows[0].key).toBe('rent');
    expect(t.rows.filter((r) => r.swing > 1e-9).map((r) => r.key)).toEqual(['rent']);
    const irr = (o) => sensitivityGrid(m, { x: { key: 'rent' }, y: { key: 'exit_cap' }, metric: 'levered_irr' }, o).rows;
    expect(irr(opts)).toEqual(irr());
  });

  it('sets our street rates from the competitors\' average only where a size is matched', () => {
    const m = model();
    const f = marketFigures(study(), m, { today: TODAY });
    expect(applyMarketRates(m, f, 0)).toBe(2);
    expect(m.components[0].units.map((u) => u.streetRate)).toEqual([135, 200]);
    expect(applyMarketRates(m, marketFigures(study(), m, { today: TODAY }), 0)).toBe(0);       // already there
    applyMarketRates(m, f, -5);
    expect(m.components[0].units.map((u) => u.streetRate)).toEqual([128, 190]);
    expect(applyMarketRates(m, null, 0)).toBe(0);
  });

  it('offers a tracked size for every unit type that has none', () => {
    const m = model();
    expect(linesFromUnitMix(m, study().lines)).toEqual([]);                        // both are tracked, by name
    const made = linesFromUnitMix(m, []);
    expect(made.map((l) => [l.label, l.sf])).toEqual([['10 x 10 Climate', 100], ['10 x 20 Drive-Up', 200]]);
  });
});

describe('bringing competitors in', () => {
  it('adds new ones, and gives one already on file its new surveys instead of a second copy', () => {
    const ops = fromOperations([
      { opsId: 'oc-1', name: 'lock box storage', address: '1 Main St', distanceMiles: 1.25, rates: [
        { label: '10x10 Climate', sf: 100, rate: 133, date: '2026-12-08', promo: 'First month free' },
        { label: '10x30', sf: 300, rate: 310, date: '2026-12-08', promo: '' },
        { label: '10x20 Drive-Up', sf: 200, rate: 205, date: '2026-11-20', promo: '' }] },
      { opsId: 'oc-9', name: 'Canyon Storage', distanceMiles: 3.1, rates: [{ label: '10 X 10 climate', sf: 100, rate: 125, date: '2026-12-08', promo: '' }] },
    ]);
    const r = mergeCompetitors(study(), ops);
    expect(r).toMatchObject({ added: 1, updated: 1, surveys: 3 });
    const mk = r.market;
    expect(mk.competitors).toHaveLength(5);
    const lock = mk.competitors.find((c) => c.id === 'c1');
    expect(lock.surveys.map((s) => s.date)).toEqual(['2026-12-08', '2026-12-01', '2026-11-20', '2026-09-01']);
    expect(lock).toMatchObject({ address: '1 Main St', opsId: 'oc-1', distanceMiles: 1.2 });     // a blank is filled; what was on file stays
    expect(lock.surveys[0]).toMatchObject({ source: 'Operations', promo: 'First month free' });
    // "10x10 Climate" and "10 X 10 climate" are the size already tracked; "10x30" is new.
    expect(mk.lines.map((l) => l.label)).toEqual(['10x10 Climate', '10x20 Drive-Up', '5x5', '10x30']);
    expect(lock.surveys[0].rates.a).toBe(133);
    // The same rows again change nothing.
    expect(mergeCompetitors(mk, ops)).toMatchObject({ added: 0, updated: 0, surveys: 0 });
  });

  it('keeps what AI read as one survey dated today, and a set travels by size name', () => {
    const read = fromPastedText([{ name: 'Harbor Storage', operator: '', address: '', distanceMiles: null, nrsf: null, yearBuilt: null, occupancyPct: 91, special: '50% off',
      rates: [{ label: '5x5', sf: 25, rate: 49 }] }], TODAY);
    const r = mergeCompetitors(study(), read);
    const harbor = r.market.competitors.find((c) => c.name === 'Harbor Storage');
    expect(harbor.surveys[0]).toMatchObject({ date: TODAY, source: 'Pasted Text', occupancyPct: 91, promo: '50% off', rates: { c: 49 } });

    const set = toCompSet(study());
    expect(JSON.stringify(set)).not.toMatch(/"a":|"id":"c1"/);                      // none of this deal's ids travel
    const into = mergeCompetitors(normalizeMarket({ lines: [{ id: 'zz', label: '10 x 10 climate', sf: 100 }] }), set.competitors);
    expect(into.added).toBe(4);
    expect(into.market.lines.map((l) => l.label)).toEqual(['10 x 10 climate', '10x20 Drive-Up']);
    expect(into.market.competitors[0].surveys[0].rates.zz).toBe(130);
  });
});

describe('the read, the package and an offering memorandum', () => {
  const DEAL = { id: 'd1', name: 'Maple Street Storage', kind: 'acquisition', status: 'screening', city: 'Reno', state: 'NV', rev: 1 };

  it('says the market in sentences, and the deal\'s own read carries one of them', () => {
    const m = model();
    const result = analyze(m, { market: study(), today: TODAY });
    const text = readText(marketRead(result.market));
    expect(text).toMatch(/Two competitors are on file within 3 miles, 100,000 sq ft between them and 90% occupied on average\./);
    expect(text).toMatch(/our street rates run 15% above their average/);
    expect(text).toMatch(/6\.0 sq ft of storage a person today and 8\.5 with the 50,000 sq ft coming nearby\./);
    expect(text).toMatch(/The newest survey is from 12\/05\/2026\./);
    expect(text).not.toMatch(/—/);
    expect(readText(dealRead({ deal: DEAL, model: m, result }))).toMatch(/Against the market, street rates here are 15% above the average of the two competitors surveyed/);
    expect(readText(dealRead({ deal: DEAL, model: m, result: analyze(m) }))).not.toMatch(/market/i);
    expect(marketRead(null)).toEqual([]);
  });

  it('the package has a Market section only when there is a study', () => {
    const m = model();
    const scenario = { id: 's1', name: 'Base Case' };
    const withStudy = buildPackage({ deal: DEAL, scenario, model: m, result: analyze(m, { market: study(), today: TODAY }), extras: { grid: null, tornado: null } });
    const section = withStudy.sections.find((s) => s.key === 'market');
    expect(section.title).toBe('Market and Competitors');
    const table = section.blocks.find((b) => b.type === 'table');
    expect(table.head).toEqual(['Competitor', 'Miles', 'Sq Ft', '10x10 Climate', '10x20 Drive-Up', 'Occupied', 'Surveyed']);
    expect(table.rows[0].cells).toEqual(['Lock Box Storage', '1.2', '60,000', '$130', '$200', '92%', '12/01/2026']);
    expect(section.blocks.some((b) => b.type === 'table' && b.head[0] === 'Project')).toBe(true);
    const plain = buildPackage({ deal: DEAL, scenario, model: m, result: analyze(m), extras: { grid: null, tornado: null } });
    expect(plain.sections.some((s) => s.key === 'market')).toBe(false);
  });

  it('the PDF opens with the Market section in it, and the workbook gains Market and Rate Surveys', async () => {
    const m = model();
    const scenario = { id: 's1', name: 'Base Case' };
    const result = analyze(m, { market: study(), today: TODAY });
    const pkg = buildPackage({ deal: DEAL, scenario, model: m, result, extras: { grid: null, tornado: null } });
    const plain = buildPackage({ deal: DEAL, scenario, model: m, result: analyze(m), extras: { grid: null, tornado: null } });
    const pages = (await PDFDocument.load(await packagePdf(pkg))).getPageCount();
    expect(pages).toBeGreaterThanOrEqual((await PDFDocument.load(await packagePdf(plain))).getPageCount());

    const wb = XLSX.read(await packageXlsx({ deal: DEAL, scenario, model: m, result }), { type: 'array' });
    expect(wb.SheetNames).toContain('Market');
    expect(wb.SheetNames).toContain('Rate Surveys');
    const surveys = XLSX.utils.sheet_to_json(wb.Sheets['Rate Surveys'], { header: 1 });
    // One row a rate: Lock Box's two sizes on each of its two days.
    expect(surveys.filter((r) => r[0] === 'Lock Box Storage')).toHaveLength(4);
    expect(surveys.flat()).toContain(130);
    const none = XLSX.read(await packageXlsx({ deal: DEAL, scenario, model: m, result: analyze(m) }), { type: 'array' });
    expect(none.SheetNames).not.toContain('Market');
    expect(none.SheetNames).not.toContain('Rate Surveys');
  }, 20000);

  it('puts what was read from an offering memorandum where it belongs, and only what was read', () => {
    const m = buildStarter('storage_expansion', { price: 5400000 });
    const phaseUnits = m.components[0].units.filter((u) => u.phaseId).length;
    expect(phaseUnits).toBeGreaterThan(0);
    const out = normalizeModel(applyOffering(m, {
      brokerNoi: 580000, t12Revenue: 910000, t12Expenses: null, physicalOccPct: 88, economicOccPct: null, yearBuilt: 2004, acres: 3.1,
      units: [{ label: '10x10 Climate', count: 120, sf: 100, occupied: 104, rate: 165 }, { label: '', count: 5, sf: 50, occupied: null, rate: 60 }],
      notes: ['Two acres of expansion land.'],
    }));
    expect(out.inPlace).toMatchObject({ brokerNoi: 580000, t12Revenue: 910000, t12Expenses: m.inPlace.t12Expenses, physicalOccPct: 88, yearBuilt: '2004', acres: 3.1 });
    const units = out.components[0].units;
    expect(units.filter((u) => !u.phaseId).map((u) => [u.label, u.count, u.occupied, u.streetRate])).toEqual([['10x10 Climate', 120, 104, 165]]);
    expect(units.filter((u) => u.phaseId)).toHaveLength(phaseUnits);               // what a phase builds is left alone
    expect(out.checklist[out.checklist.length - 1].text).toBe('From the offering memorandum: Two acres of expansion land.');
    expect(Number.isFinite(analyze(out).metrics.total_cost)).toBe(true);
  });
});

// ── Comparable sales ───────────────────────────────────────────────────────
// Ours is $8,400,000 over 20,000 sq ft = $420 a sq ft. Two of the three sales give a price a
// sq ft ($380 and $400, so $390 on average) and a cap rate (6.6% and 6.2%, so 6.4%).
const SALES = [
  { id: 'x1', name: 'Cedar Point Storage', place: 'Sparks, NV', miles: 4.2, soldOn: '2025-03-14', price: 7600000, nrsf: 20000, units: 160, capRatePct: 6.6, occupancyPct: 91, yearBuilt: 2004, buyer: 'Granite Fund', seller: 'A Family Trust', source: 'Broker', notes: 'Sold with two acres.' },
  { id: 'x2', name: 'Harbor Mini', place: 'Reno, NV', soldOn: '2026-06-01', price: 4000000, nrsf: 10000, capRatePct: 6.2, source: 'County Record' },
  { id: 'x3', name: 'Depot Lockers', soldOn: '2026-01-10', price: 3000000 },
];
const withSales = (over = {}) => normalizeMarket({ ...study(), sales: SALES, ...over });
/** The model above, selling at a 5.5% cap. */
const model55 = () => { const m = model(); m.exit.capRatePct = 5.5; return m; };

describe('comparable sales', () => {
  it('keeps a sale bounded: a blank is not known, a number is never below zero, and no more than the study holds', () => {
    const s = sale({ name: '  Cedar Point Storage ', place: 'x'.repeat(400), miles: '', soldOn: '03/14/2025', price: '7600000', nrsf: -5, units: 'many', capRatePct: 140, occupancyPct: 91, yearBuilt: '2004', buyer: 7, notes: 'n'.repeat(5000) });
    // The front is trimmed and the length held; the end is left, so a space can be typed between two words.
    expect(s).toMatchObject({ name: 'Cedar Point Storage ', miles: null, soldOn: '', price: 7600000, nrsf: null, units: null, capRatePct: null, occupancyPct: 91, yearBuilt: 2004, buyer: '', seller: '', source: '' });
    expect(s.id).toMatch(/^mx/);
    expect(s.place).toHaveLength(160);
    expect(s.notes).toHaveLength(1000);
    expect(sale({ soldOn: '2025-03-14T08:00:00Z', price: Infinity }).soldOn).toBe('2025-03-14');
    expect(sale({ price: Infinity }).price).toBeNull();
    const many = normalizeMarket({ sales: Array.from({ length: MAX_SALES + 15 }, (_, i) => ({ name: `Sale ${i}` })) });
    expect(many.sales).toHaveLength(MAX_SALES);
    expect(normalizeMarket({ sales: 'nope' }).sales).toEqual([]);
    // A study saved before there were sales reads as one with none, and with the flag at its default.
    const old = normalizeMarket({ v: 1, area: { population: 100 }, lines: [], competitors: [] });
    expect(old.sales).toEqual([]);
    expect(old.area.priceOverCompsPct).toBe(10);
    expect(normalizeMarket({ area: { priceOverCompsPct: 4 } }).area.priceOverCompsPct).toBe(4);
    // Normalizing twice changes nothing: ids are kept.
    const kept = withSales();
    expect(normalizeMarket(kept)).toEqual(kept);
  });

  it('works out each sale a sq ft and a unit, the average, low and high, and the cap rate of the sales that give one', () => {
    const f = marketFigures(withSales(), model55(), { today: TODAY });
    const s = f.sales;
    expect(s.count).toBe(3);
    expect(s.rows.map((r) => r.id)).toEqual(['x2', 'x3', 'x1']);          // newest first
    expect(s.rows.find((r) => r.id === 'x1')).toMatchObject({ psf: 380, perUnit: 47500 });
    expect(s.rows.find((r) => r.id === 'x2')).toMatchObject({ psf: 400, perUnit: null });
    expect(s.rows.find((r) => r.id === 'x3')).toMatchObject({ psf: null, perUnit: null });   // no size on file: no price a sq ft, and none made up
    expect(s.psf).toEqual({ avg: 390, low: 380, high: 400, n: 2 });
    expect(s.cap.n).toBe(2);
    expect(s.cap.avg).toBeCloseTo(6.4, 9);
    expect(s).toMatchObject({ newest: '2026-06-01', oldest: '2025-03-14', ageMonths: 6, ours: 420, ourCap: 5.5 });
    expect(s.priceGap).toBeCloseTo(420 / 390 - 1, 9);
    expect(s.capGap).toBeCloseTo(5.5 - 6.4, 9);
    // What a rule reads: ratios, like every other percent on the rail.
    expect(f.metrics.price_vs_comps).toBeCloseTo(420 / 390 - 1, 9);
    expect(f.metrics.comp_cap).toBeCloseTo(0.064, 9);
  });

  it('our price a sq ft is the engine\'s own Price per Sq Ft, by one rule', () => {
    for (const key of ['storage_acquisition', 'storage_expansion', 'blank']) {
      const m = buildStarter(key, { price: 5400000 });
      const r = analyze(m, { market: withSales(), today: TODAY });
      expect(r.metrics.price_per_sf).toBe(ourPricePerSf(r.model));
      expect(r.market.sales.ours).toBe(r.metrics.price_per_sf > 0 ? r.metrics.price_per_sf : null);
    }
    // Nothing built yet: the price over what is planned. Nothing at all: no figure.
    const m = model(); m.components[0].units.forEach((u) => { u.phaseId = 'p1'; });
    expect(ourPricePerSf(m)).toBe(420);
    expect(ourPricePerSf({ purchase: { price: 5 }, components: [] })).toBeNull();
    expect(ourPricePerSf(null)).toBeNull();
  });

  it('no sales is no figure: the study, the rules and a formula all say so', () => {
    const f = marketFigures(study(), model55(), { today: TODAY });
    expect(f.sales).toBeNull();
    expect(f.metrics.price_vs_comps).toBeNull();
    expect(f.metrics.comp_cap).toBeNull();
    expect(NO_MARKET_METRICS).toMatchObject({ price_vs_comps: null, comp_cap: null });
    expect(analyze(model55()).metrics).toMatchObject({ price_vs_comps: null, comp_cap: null });
    expect(f.warnings.some((w) => /comparable/.test(w.text))).toBe(false);
    // Sales with no price and size between them: counted, and still no figure.
    const bare = marketFigures(withSales({ sales: [{ name: 'Depot Lockers', soldOn: '2026-01-10' }] }), model55(), { today: TODAY });
    expect(bare.sales).toMatchObject({ count: 1, priceGap: null, capGap: null });
    expect(bare.sales.psf).toEqual({ avg: null, low: null, high: null, n: 0 });
    expect(bare.metrics).toMatchObject({ price_vs_comps: null, comp_cap: null });
    // A model with no price has nothing of ours to set beside them.
    const free = model55(); free.purchase.price = 0;
    expect(marketFigures(withSales(), free, { today: TODAY }).sales).toMatchObject({ ours: null, priceGap: null });
    // Sales alone are a study.
    expect(hasMarket(normalizeMarket({ sales: SALES }))).toBe(true);
    expect(marketFigures({ sales: SALES }, model55(), { today: TODAY }).sales.psf.avg).toBe(390);
  });

  it('flags a price above the sales by more than the study allows', () => {
    const words = (mk, m = model55(), today = TODAY) => marketFigures(mk, m, { today }).warnings.map((w) => w.text).join(' | ');
    expect(words(withSales())).not.toMatch(/a sq ft/);                    // 7.7% above, under the 10% set
    const tight = withSales(); tight.area.priceOverCompsPct = 5;
    expect(words(tight)).toMatch(/The price here is \$420 a sq ft, 8% above the \$390 the comparable sales average\./);
    const dear = model55(); dear.purchase.price = 9000000;                // $450 a sq ft, 15% above
    expect(words(withSales(), dear)).toMatch(/The price here is \$450 a sq ft, 15% above the \$390/);
    const cheap = model55(); cheap.purchase.price = 7000000;
    expect(words(tight, cheap)).not.toMatch(/The price here/);
  });

  it('flags an exit cap rate more than half a point under the sales\' average', () => {
    const words = (m) => marketFigures(withSales(), m, { today: TODAY }).warnings.map((w) => w.text);
    expect(words(model55())).toContain('We sell at a 5.5% cap; the comparable sales average 6.4%.');
    const near = model(); near.exit.capRatePct = 6;                       // 0.4 under: inside the half point
    expect(words(near).some((t) => /We sell at/.test(t))).toBe(false);
    const over = model(); over.exit.capRatePct = 7;
    expect(words(over).some((t) => /We sell at/.test(t))).toBe(false);
    // One sale with a cap rate is said as one sale, not an average.
    const one = marketFigures(withSales({ sales: [SALES[0]] }), model55(), { today: TODAY }).warnings.map((w) => w.text);
    expect(one).toContain('We sell at a 5.5% cap; the one comparable sale with a cap rate sold at 6.6%.');
  });

  it('flags sales gone old: the newest more than 18 months back', () => {
    const at = (today) => marketFigures(withSales(), model(), { today });
    const old = (today) => at(today).warnings.map((w) => w.text).filter((t) => /newest comparable sale/.test(t));
    expect(old(TODAY)).toEqual([]);
    expect(old('2027-12-01')).toEqual([]);                                 // 18 months to the day
    expect(old('2027-12-02')).toEqual(['The newest comparable sale is 18 months old.']);
    expect(old('2028-03-15')).toEqual(['The newest comparable sale is 21 months old.']);
    expect(at('2028-03-15').sales.ageMonths).toBe(21);
    expect(at('2028-03-15').warnings.every((w) => w.where === 'market')).toBe(true);
    // A sale with no day on file is never called old.
    expect(marketFigures(withSales({ sales: [{ name: 'Depot Lockers', price: 1 }] }), model(), { today: '2030-01-01' }).warnings.some((w) => /newest comparable/.test(w.text))).toBe(false);
  });

  it('moves no dollar, and a rule, a formula and the tables can read both figures', () => {
    const m = model55();
    const opts = { market: withSales(), today: TODAY };
    const plain = analyze(m);
    for (const key of ['levered_irr', 'noi_y1', 'total_cost', 'equity', 'profit', 'price_per_sf']) expect(analyze(m, opts).metrics[key]).toBe(plain.metrics[key]);
    // A price 5% over the sales at most: it misses at $420, and a lower price is what fixes it.
    m.criteria = [{ id: 'r1', metric: 'price_vs_comps', op: '<=', value: 5, must: true }, { id: 'r2', metric: 'comp_cap', op: '>=', value: 6, must: false }];
    const none = analyze(m).verdict.checks;
    expect(none[0]).toMatchObject({ value: null, pass: false, label: 'Our Price vs. Comparable Sales' });
    expect(none[1]).toMatchObject({ value: null, pass: false, label: 'Comparable Sales Cap Rate' });
    const v = analyze(m, opts).verdict;
    expect(v.checks[0].value).toBeCloseTo((420 / 390 - 1) * 100, 6);
    expect(v.checks[0].pass).toBe(false);
    expect(v.checks[1].value).toBeCloseTo(6.4, 6);
    expect(v.checks[1].pass).toBe(true);
    expect(v.verdict).toBe('lower');
    expect(v.targetPrice).toBeGreaterThan(8180000);                       // $409.50 a sq ft is 5% over $390
    expect(v.targetPrice).toBeLessThanOrEqual(8190000);
    // A formula reads them as ratios; with no study they read as zero.
    m.metrics = [{ id: 'x1', label: 'Sales Cap Over Our Exit', fmt: 'pct', formula: 'comp_cap - exit_cap' }];
    expect(runModel(normalizeModel(m), opts).custom[0].value).toBeCloseTo(0.064 - 0.055, 9);
    expect(runModel(normalizeModel(m)).custom[0].value).toBeCloseTo(-0.055, 9);
    // In a table our price against the sales moves with the Purchase Price and with nothing else.
    const g = sensitivityGrid(m, { x: { key: 'price' }, y: { key: 'exit_cap' }, metric: 'price_vs_comps' }, opts);
    const cell = (step) => g.rows[g.ys.indexOf(0)][g.xs.indexOf(step)];
    expect(cell(0)).toBeCloseTo((420 / 390 - 1) * 100, 6);
    expect(cell(-10)).toBeCloseTo((420 * 0.9 / 390 - 1) * 100, 6);
    for (const row of g.rows) expect(row[g.xs.indexOf(5)]).toBeCloseTo(cell(5), 9);
  });

  it('a saved competitor set and a bring-in leave the sales where they are', () => {
    const mk = withSales();
    expect(toCompSet(mk)).not.toHaveProperty('sales');
    expect(JSON.stringify(toCompSet(mk))).not.toMatch(/Cedar Point/);
    const merged = mergeCompetitors(mk, [{ name: 'Canyon Storage', surveys: [] }]).market;
    expect(merged.sales).toEqual(mk.sales);
  });

  it('says the sales in one sentence, and the deal\'s own read carries one', () => {
    const m = model55();
    const result = analyze(m, { market: withSales(), today: TODAY });
    const DEAL = { id: 'd1', name: 'Maple Street Storage', kind: 'acquisition', status: 'screening', city: 'Reno', state: 'NV', rev: 1 };
    expect(salesRead(result.market)).toHaveLength(1);
    expect(readText(salesRead(result.market))).toBe('Three sales since 03/2025 average $390 a sq ft and a 6.4% cap rate on the two that give one; our price is $420 a sq ft, 8% over.');
    expect(readText(salesRead(result.market, { brief: true }))).toBe('Against the three comparable sales on file, the price here is 8% over their average of $390 a sq ft, and they sold at a 6.4% cap rate on average against our 5.5% exit.');
    expect(readText(dealRead({ deal: DEAL, model: m, result }))).toMatch(/Against the three comparable sales on file, the price here is 8% over/);
    // The study's own read at the top of the tab is left as it was: the section says the sales.
    expect(readText(marketRead(result.market))).not.toMatch(/sale/);
    // One sale, a price under theirs, and sales with nothing to work out yet.
    const one = analyze({ ...m, purchase: { ...m.purchase, price: 7000000 } }, { market: withSales({ sales: [SALES[0]] }), today: TODAY }).market;
    expect(readText(salesRead(one))).toBe('One sale from 03/2025 sold at $380 a sq ft and a 6.6% cap rate; our price is $350 a sq ft, 8% under.');
    expect(readText(salesRead(one, { brief: true }))).toBe('Against the one comparable sale on file, the price here is 8% under its $380 a sq ft, and it sold at a 6.6% cap rate against our 5.5% exit.');
    const bare = analyze(m, { market: withSales({ sales: [{ name: 'A' }, { name: 'B' }] }), today: TODAY }).market;
    expect(readText(salesRead(bare))).toBe('Two sales are on file, with no price and size yet to work out a price a sq ft.');
    expect(salesRead(bare, { brief: true })).toEqual([]);
    // No sales, no sentence - on the tab, in the package and in the deal's read.
    const noSales = analyze(m, { market: study(), today: TODAY });
    expect(salesRead(noSales.market)).toEqual([]);
    expect(salesRead(null)).toEqual([]);
    expect(readText(dealRead({ deal: DEAL, model: m, result: noSales }))).not.toMatch(/comparable/);
    for (const text of [readText(salesRead(result.market)), readText(salesRead(result.market, { brief: true })), result.warnings.map((w) => w.text).join(' ')]) expect(text).not.toMatch(/—|\b20\d\d-\d\d-\d\d\b/);
  });

  it('the package carries Comparable Sales in the Market section, and only when there are sales', () => {
    const m = model55();
    const DEAL = { id: 'd1', name: 'Maple Street Storage', kind: 'acquisition', status: 'screening', city: 'Reno', state: 'NV', rev: 1 };
    const scenario = { id: 's1', name: 'Base Case' };
    const pack = (market) => buildPackage({ deal: DEAL, scenario, model: m, result: analyze(m, { market, today: TODAY }), extras: { grid: null, tornado: null } });
    const blocks = pack(withSales()).sections.find((s) => s.key === 'market').blocks;
    const at = blocks.findIndex((b) => b.type === 'h' && b.text === 'Comparable Sales');
    expect(at).toBeGreaterThan(0);
    const [sentence, table, chart] = blocks.slice(at + 1, at + 4);
    expect(sentence).toEqual({ type: 'p', text: 'Three sales since 03/2025 average $390 a sq ft and a 6.4% cap rate on the two that give one; our price is $420 a sq ft, 8% over.' });
    expect(table.head).toEqual(['Property', 'Place', 'Sold', 'Price', 'Sq Ft', '$ / Sq Ft', 'Cap Rate']);
    expect(table.rows.map((r) => r.cells)).toEqual([
      ['Harbor Mini', 'Reno, NV', '06/01/2026', '$4,000,000', '10,000', '$400.00', '6.20%'],
      ['Depot Lockers', '-', '01/10/2026', '$3,000,000', '-', '-', '-'],
      ['Cedar Point Storage', 'Sparks, NV', '03/14/2025', '$7,600,000', '20,000', '$380.00', '6.60%'],
      ['Average', '', '', '', '', '$390.00', '6.40%'],
      ['Ours', '', '', '$8,400,000', '', '$420.00', '5.50% exit'],
    ]);
    expect(table.rows[3].total).toBe(true);
    expect(table.rows[4].quiet).toBe(true);
    expect(table.note).toBe('2 of the 3 sales give a cap rate. Sources: County Record, Broker.');
    expect(chart.type).toBe('chart');
    expect(chart.spec.rows.map((r) => r.label)).toEqual(['Our Price', 'Harbor Mini', 'Cedar Point Storage']);
    expect(JSON.stringify(blocks)).not.toMatch(/—|\b20\d\d-\d\d-\d\d\b/);
    // A study with competitors and no sales says nothing about sales.
    expect(pack(study()).sections.find((s) => s.key === 'market').blocks.some((b) => b.text === 'Comparable Sales')).toBe(false);
    // Sales alone are enough for the section.
    const only = pack(normalizeMarket({ sales: SALES })).sections.find((s) => s.key === 'market');
    const heads = only.blocks.filter((b) => b.type === 'h').map((b) => b.text);
    expect(heads).toContain('Comparable Sales');
    expect(heads).not.toContain('Competitors');
    expect(heads).not.toContain('Rates Against the Market');
  });

  it('the PDF takes the sales, and the workbook gains a Sales sheet in US dates only when there are sales', async () => {
    const m = model55();
    const DEAL = { id: 'd1', name: 'Maple Street Storage', kind: 'acquisition', status: 'screening', city: 'Reno', state: 'NV', rev: 1 };
    const scenario = { id: 's1', name: 'Base Case' };
    const result = analyze(m, { market: withSales(), today: TODAY });
    const bytes = await packagePdf(buildPackage({ deal: DEAL, scenario, model: m, result, extras: { grid: null, tornado: null } }));
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(3);
    const wb = XLSX.read(await packageXlsx({ deal: DEAL, scenario, model: m, result }), { type: 'array' });
    expect(wb.SheetNames).toContain('Sales');
    const rows = XLSX.utils.sheet_to_json(wb.Sheets.Sales, { header: 1 });
    expect(rows[0].slice(0, 9)).toEqual(['Property', 'Place', 'Miles', 'Sold On', 'Price', 'Sq Ft', 'Units', 'Price a Sq Ft', 'Price a Unit']);
    expect(rows[3].slice(0, 12)).toEqual(['Cedar Point Storage', 'Sparks, NV', 4.2, '03/14/2025', 7600000, 20000, 160, 380, 47500, 6.6, 91, 2004]);
    expect(rows.find((r) => r[0] === 'Average Price a Sq Ft')[1]).toBe(390);
    expect(rows.find((r) => r[0] === 'Our Price a Sq Ft')[1]).toBe(420);
    expect(rows.find((r) => r[0] === 'Average Cap Rate, %')[1]).toBe(6.4);
    expect(rows.flat().some((c) => /^20\d\d-\d\d-\d\d/.test(String(c)))).toBe(false);
    const none = XLSX.read(await packageXlsx({ deal: DEAL, scenario, model: m, result: analyze(m, { market: study(), today: TODAY }) }), { type: 'array' });
    expect(none.SheetNames).toContain('Market');
    expect(none.SheetNames).not.toContain('Sales');
    // Sales with no competitors: a Sales sheet, and no empty Market sheet beside it.
    const only = XLSX.read(await packageXlsx({ deal: DEAL, scenario, model: m, result: analyze(m, { market: normalizeMarket({ sales: SALES }), today: TODAY }) }), { type: 'array' });
    expect(only.SheetNames).toContain('Sales');
    expect(only.SheetNames).not.toContain('Market');
  }, 20000);
});
