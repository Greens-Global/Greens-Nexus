// Underwriting outside the engine: strategies, the Library and the package.
// The engine's own arithmetic is engine/engine.test.js.
import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import * as XLSX from 'xlsx';
import { analyze } from './engine/analyze';
import { runModel } from './engine/run';
import { STARTERS, buildStarter } from './engine/starters';
import { STRATEGIES, applyStrategy, strategiesFor } from './engine/strategies';
import { LIBRARY_KINDS, applyItem, canAdd, defaultPlaybook, describe as describeItem, extract } from './library';
import { buildPackage, packageExtras } from './package/build';
import { cashFlowRows, cellText } from './package/cashflow';
import { cleanText, packageFileName, packagePdf } from './package/pdf';
import { packageXlsx } from './package/xlsx';
import { dealSub, parseSub } from './lib';

const expansion = () => buildStarter('storage_expansion', { price: 5400000 });
const acquisition = () => buildStarter('storage_acquisition', { price: 8400000 });
const DEAL = { id: 'd1', name: 'Maple Street Storage', kind: 'acquisition', status: 'screening', city: 'Reno', state: 'NV', rev: 1 };
const SCENARIO = { id: 's1', name: 'Base Case', isBase: true, isOpen: true };

describe('strategies', () => {
  it('offers only what the deal can use, and never alters the model it is handed', () => {
    const a = acquisition();
    const before = JSON.stringify(a);
    const keys = strategiesFor(a).map((s) => s.key);
    expect(keys).toContain('downside');
    expect(keys).toContain('no_debt');
    expect(keys).not.toContain('no_build');          // nothing is being built
    expect(keys).not.toContain('all_at_once');       // needs more than one phase
    for (const s of strategiesFor(a)) applyStrategy(s.key, a);
    expect(JSON.stringify(a)).toBe(before);
    expect(applyStrategy('nope', a)).toBeNull();
  });

  it('every strategy that applies makes a model the engine can run', () => {
    for (const st of STARTERS) {
      const m = buildStarter(st.key);
      for (const s of strategiesFor(m)) {
        const out = applyStrategy(s.key, m);
        expect(out.name).toBeTruthy();
        const res = analyze(out.model);
        expect(Number.isFinite(res.metrics.total_cost), `${st.key} / ${s.key}`).toBe(true);
      }
    }
    expect(new Set(STRATEGIES.map((s) => s.key)).size).toBe(STRATEGIES.length);
  });

  it('a downside is worse than the deal, an upside better, and no debt borrows nothing', () => {
    const m = expansion();
    const base = analyze(m).metrics;
    expect(analyze(applyStrategy('downside', m).model).metrics.levered_irr).toBeLessThan(base.levered_irr);
    expect(analyze(applyStrategy('upside', m).model).metrics.levered_irr).toBeGreaterThan(base.levered_irr);
    const cash = analyze(applyStrategy('no_debt', m).model);
    expect(cash.metrics.debt).toBe(0);
    expect(cash.metrics.equity).toBeGreaterThan(base.equity);
  });

  it('Start a Year Later moves every phase out 12 months; Do Not Build leaves no construction', () => {
    const m = expansion();
    const later = applyStrategy('delay_12', m).model;
    expect(later.phases[0].start.month).toBe(m.phases[0].start.month + 12);
    const none = applyStrategy('no_build', m).model;
    expect(none.phases).toHaveLength(0);
    expect(none.components.every((c) => c.units.every((u) => !u.phaseId))).toBe(true);
    expect(runModel(none).months.cons.every((v) => v === 0)).toBe(true);
  });
});

describe('the Library', () => {
  it('keeps each kind of thing and puts it back into another deal', () => {
    const from = expansion();
    const to = acquisition();
    for (const k of LIBRARY_KINDS.filter((x) => !x.market)) {
      const data = extract(k.key, from, {});
      expect(data, k.key).toBeTruthy();
      expect(describeItem(k.key, data), k.key).toBeTruthy();
      const out = applyItem(k.key, to, JSON.parse(JSON.stringify(data)), 'replace');
      expect(Number.isFinite(analyze(out).metrics.total_cost), k.key).toBe(true);
    }
  });

  it('a competitor set is the market\'s, never a piece of the model', () => {
    const kinds = LIBRARY_KINDS.filter((k) => k.market).map((k) => k.key);
    expect(kinds).toEqual(['comp_set']);
    expect(extract('comp_set', expansion(), {})).toBeNull();
    const set = { lines: [{ label: '10x10', sf: 100 }], competitors: [{ name: 'Lock Box Storage', surveys: [{ date: '2026-12-01', rates: { '10x10': 130 } }] }] };
    expect(describeItem('comp_set', set)).toMatch(/1 competitor/i);
    const to = acquisition();
    expect(analyze(applyItem('comp_set', to, set, 'replace')).metrics.total_cost).toBe(analyze(to).metrics.total_cost);
  });

  it('a playbook brings the assumptions and leaves what belongs to this deal', () => {
    const book = extract('playbook', expansion());
    const to = acquisition();
    to.thesis = 'Below-market rents and a tired operator.';
    to.general.state = 'NV';
    to.general.startDate = '2027-03-01';
    const out = applyItem('playbook', to, book);
    expect(out.purchase.price).toBe(8400000);
    expect(out.thesis).toBe('Below-market rents and a tired operator.');
    expect(out.general.state).toBe('NV');
    expect(out.general.startDate).toBe('2027-03-01');
    expect(out.phases.length).toBe(expansion().phases.length);
    expect(book.model.thesis).toBe('');
  });

  it('adds to what is there, or replaces it', () => {
    const to = acquisition();
    const data = extract('expenses', expansion());
    expect(canAdd('expenses')).toBe(true);
    expect(canAdd('playbook')).toBe(false);
    const added = applyItem('expenses', to, data, 'add');
    const replaced = applyItem('expenses', to, data, 'replace');
    expect(added.expenses.length).toBe(to.expenses.length + data.expenses.length);
    expect(replaced.expenses.length).toBe(data.expenses.length);
    // Rows brought in are new rows: no id is shared with the deal they came from.
    expect(new Set(added.expenses.map((e) => e.id)).size).toBe(added.expenses.length);
  });

  it('a unit mix saved from a phased deal does not point at a phase the next deal lacks', () => {
    const data = extract('unit_mix', expansion());
    expect(data.component.units.every((u) => !u.phaseId)).toBe(true);
  });

  it('the default playbook: mine for this kind of deal, then shared, then any', () => {
    const b = (over) => ({ kind: 'playbook', isDefault: true, defaultFor: '', mine: false, shared: true, ...over });
    const sharedAny = b({ id: 'a' });
    const sharedKind = b({ id: 'b', defaultFor: 'development' });
    const mineKind = b({ id: 'c', defaultFor: 'development', mine: true, shared: false });
    expect(defaultPlaybook([sharedAny, sharedKind, mineKind], 'development').id).toBe('c');
    expect(defaultPlaybook([sharedAny, sharedKind], 'development').id).toBe('b');
    expect(defaultPlaybook([sharedAny, sharedKind], 'acquisition').id).toBe('a');
    expect(defaultPlaybook([{ ...sharedAny, isDefault: false }], 'acquisition')).toBeNull();
    expect(defaultPlaybook([], 'acquisition')).toBeNull();
  });
});

describe('the package', () => {
  const model = expansion();
  const result = analyze(model);
  const pkg = buildPackage({ deal: DEAL, scenario: SCENARIO, model, result, extras: packageExtras(model), today: '2026-12-09T12:00:00Z' });

  it('the cash flow grid starts at closing, ends on the buyer\'s year and adds up', () => {
    const { cols, rows } = cashFlowRows(result);
    expect(cols[0].closing).toBe(true);
    expect(cols[cols.length - 1].forward).toBe(true);
    expect(cols).toHaveLength(model.general.holdYears + 2);
    const row = (label) => rows.find((r) => r.label === label);
    const noi = row('Net Operating Income');
    const income = row('Income');
    const opex = row('Operating Expenses');
    for (let i = 1; i <= model.general.holdYears; i += 1) expect(Math.abs(income.cells[i] + opex.cells[i] - noi.cells[i])).toBeLessThan(1);
    // What equity puts in and takes out is the levered cash flow, month by month.
    const eq = row('Cash to and From Equity');
    const total = eq.cells.slice(0, model.general.holdYears + 1).reduce((s, v) => s + (v || 0), 0);
    expect(Math.abs(total - result.months.lev.reduce((s, v) => s + v, 0))).toBeLessThan(2);
    expect(cellText('money', -1234.4)).toBe('-$1,234');
    expect(cellText('pct', 0.915)).toBe('91.5%');
  });

  it('has every section, in US dates, with no em dash and no ISO date', () => {
    expect(pkg.title).toBe('Maple Street Storage');
    expect(pkg.stamp).toContain('12/09/2026');
    const keys = pkg.sections.map((s) => s.key);
    for (const k of ['summary', 'property', 'sources_uses', 'build', 'proforma', 'debt', 'returns', 'sensitivity', 'assumptions']) expect(keys).toContain(k);
    const text = JSON.stringify(pkg);
    expect(text).not.toMatch(/—/);
    expect(text).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    expect(pkg.disclaimer).toMatch(/not .*investment advice/);
  });

  it('a ten-year hold is one cash flow table; a longer one is cut evenly', () => {
    const tables = (p) => p.sections.find((s) => s.key === 'proforma').blocks.filter((b) => b.type === 'table');
    expect(tables(pkg)).toHaveLength(1);
    const long = { ...model, general: { ...model.general, holdYears: 20 } };
    const lr = analyze(long);
    const lp = buildPackage({ deal: DEAL, scenario: SCENARIO, model: lr.model, result: lr, extras: null, today: '2026-12-09T12:00:00Z' });
    const widths = tables(lp).map((t) => t.head.length - 1);
    expect(widths.reduce((s, w) => s + w, 0)).toBe(22);
    expect(Math.min(...widths)).toBeGreaterThan(5);      // never a lone last column
  });

  it('a hidden section is left out, and a deal that builds nothing has no build section', () => {
    const hidden = { ...model, package: { ...model.package, hidden: ['sensitivity', 'assumptions'] } };
    const keys = buildPackage({ deal: DEAL, scenario: SCENARIO, model: hidden, result, extras: null }).sections.map((s) => s.key);
    expect(keys).not.toContain('sensitivity');
    expect(keys).not.toContain('assumptions');
    const a = acquisition();
    const plain = buildPackage({ deal: DEAL, scenario: SCENARIO, model: a, result: analyze(a), extras: null }).sections.map((s) => s.key);
    expect(plain).not.toContain('build');
  });

  it('makes a PDF that opens, with a landscape page for the cash flow', async () => {
    const bytes = await packagePdf(pkg);
    const doc = await PDFDocument.load(bytes);
    const pages = doc.getPages();
    expect(pages.length).toBeGreaterThan(3);
    expect(pages.some((p) => p.getWidth() > p.getHeight())).toBe(true);
    expect(pages[0].getWidth()).toBeLessThan(pages[0].getHeight());
    // Helvetica cannot draw every character a person can type: nothing may throw.
    expect(cleanText('5×10 – Café “A” \u{1F600}')).toBe('5×10 - Café "A" ');
    const odd = await packagePdf({ ...pkg, title: 'Café \u{1F600} Storage – 日本' });
    expect((await PDFDocument.load(odd)).getPageCount()).toBe(pages.length);
    expect(packageFileName('Maple / Street: Storage', 'pdf')).toBe('Maple  Street Storage - Underwriting.pdf');
  }, 20000);

  it('makes a workbook with the cash flow month by month', async () => {
    const bytes = await packageXlsx({ deal: DEAL, scenario: SCENARIO, model, result });
    const wb = XLSX.read(bytes, { type: 'array' });
    for (const n of ['Summary', 'Annual Cash Flow', 'Monthly Cash Flow', 'Income', 'Expenses', 'Build', 'Capital', 'Assumptions']) expect(wb.SheetNames).toContain(n);
    const monthly = XLSX.utils.sheet_to_json(wb.Sheets['Monthly Cash Flow'], { header: 1 });
    expect(monthly).toHaveLength(model.general.holdYears * 12 + 4);     // the header, closing, every month, a gap and the note
    expect(monthly[1][1]).toBe('Closing');
    const annual = XLSX.utils.sheet_to_json(wb.Sheets['Annual Cash Flow'], { header: 1 });
    const noi = annual.find((r) => r[0] === 'Net Operating Income');
    expect(Math.abs(noi[2] - result.years[0].noi)).toBeLessThan(1);
    const plain = acquisition();
    const wb2 = XLSX.read(await packageXlsx({ deal: DEAL, scenario: SCENARIO, model: plain, result: analyze(plain) }), { type: 'array' });
    expect(wb2.SheetNames).not.toContain('Build');
  });

  it('When to Sell and the key dates ride the package and the workbook', async () => {
    // When to Sell: the read, the picture and a row a year, in Returns, with the plan's row the run itself.
    const ret = pkg.sections.find((s) => s.key === 'returns').blocks;
    const at = ret.findIndex((b) => b.type === 'h' && b.text === 'When to Sell');
    expect(at).toBeGreaterThan(-1);
    expect(ret[at + 1].type).toBe('p');
    const table = ret.slice(at).find((b) => b.type === 'table');
    expect(table.head[0]).toBe('Sell at the End Of');
    const plan = table.rows.find((r) => r.total);
    expect(plan.cells[0]).toBe(`Year ${model.general.holdYears} - the plan`);
    expect(table.rows.filter((r) => r.total)).toHaveLength(1);
    expect(ret.slice(at).some((b) => b.type === 'chart' && b.spec.kind === 'columns')).toBe(true);
    // Not worked out yet (the screen's first beat): the section is simply without it.
    const bare = buildPackage({ deal: DEAL, scenario: SCENARIO, model, result, extras: null, today: '2026-12-09T12:00:00Z' });
    expect(JSON.stringify(bare.sections.find((s) => s.key === 'returns'))).not.toContain('When to Sell');

    // Key dates: nothing with none on file; with some, the sentences and every dated row, in US dates.
    expect(JSON.stringify(pkg.sections.find((s) => s.key === 'summary'))).not.toContain('Key Dates');
    const dated = { ...DEAL, status: 'contract', dates: [
      { id: 'a', kind: 'psa', label: '', on: '2026-11-20', note: '', done: true },
      { id: 'b', kind: 'dd_end', label: '', on: '2026-12-01', note: 'Phase I still out', done: false },
      { id: 'c', kind: 'closing', label: '', on: '2027-01-15', note: '', done: false },
      { id: 'd', kind: 'other', label: 'Survey Due', on: '', note: '', done: false },
    ] };
    const p = buildPackage({ deal: dated, scenario: SCENARIO, model, result, extras: null, today: '2026-12-09T12:00:00' });
    const sum = p.sections.find((s) => s.key === 'summary').blocks;
    const k = sum.findIndex((b) => b.type === 'h' && b.text === 'Key Dates');
    expect(sum[k + 1].text).toMatch(/^Due Diligence Ends was 8 days ago \(12\/01\/2026\) and is not marked done\. Next: Closing in 37 days, on 01\/15\/2027\./);
    expect(sum[k + 2].rows.map((r) => r.cells)).toEqual([
      ['Contract Signed', '11/20/2026', 'Done', ''],
      ['Due Diligence Ends', '12/01/2026', 'Past, not marked done', 'Phase I still out'],
      ['Closing', '01/15/2027', 'Ahead', ''],
    ]);
    expect(JSON.stringify(sum)).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    // A deal that is over keeps the dates as a record and says nothing is late.
    const over = buildPackage({ deal: { ...dated, status: 'passed' }, scenario: SCENARIO, model, result, extras: null, today: '2026-12-09T12:00:00' }).sections.find((s) => s.key === 'summary').blocks;
    const ko = over.findIndex((b) => b.type === 'h' && b.text === 'Key Dates');
    expect(over[ko + 1].type).toBe('table');
    expect(await packagePdf(p)).toBeInstanceOf(Uint8Array);

    const wb = XLSX.read(await packageXlsx({ deal: dated, scenario: SCENARIO, model, result }), { type: 'array' });
    const sell = XLSX.utils.sheet_to_json(wb.Sheets['When to Sell'], { header: 1 });
    expect(sell[0][0]).toBe('Sell at the End of Year');
    const planRow = sell.find((r) => r[1] === 'Yes');
    expect(planRow[0]).toBe(model.general.holdYears);
    expect(planRow[4]).toBeCloseTo(result.metrics.levered_irr, 9);
    expect(planRow[6]).toBeCloseTo(result.metrics.profit, 2);
    const summary = XLSX.utils.sheet_to_json(wb.Sheets.Summary, { header: 1 });
    const kd = summary.findIndex((r) => r[0] === 'Key Dates');
    expect(summary[kd + 2].slice(0, 3)).toEqual(['Contract Signed', '11/20/2026', 'Yes']);
    expect(summary[kd + 3]).toEqual(['Due Diligence Ends', '12/01/2026', 'No', 'Phase I still out']);
    const none = XLSX.utils.sheet_to_json(XLSX.read(await packageXlsx({ deal: DEAL, scenario: SCENARIO, model, result }), { type: 'array' }).Sheets.Summary, { header: 1 });
    expect(none.some((r) => r[0] === 'Key Dates')).toBe(false);
  }, 30000);

  it('comparable sales ride the Market section and a Sales sheet, and only when the study has some', async () => {
    const sales = [
      { id: 'x1', name: 'Cedar Point Storage', place: 'Sparks, NV', soldOn: '2025-03-14', price: 7600000, nrsf: 20000, capRatePct: 6.6, source: 'Broker' },
      { id: 'x2', name: 'Harbor Mini', place: 'Reno, NV', soldOn: '2026-06-01', price: 4000000, nrsf: 10000 },
    ];
    const withSales = analyze(model, { market: { sales }, today: '2026-12-09' });
    const p = buildPackage({ deal: DEAL, scenario: SCENARIO, model, result: withSales, extras: null, today: '2026-12-09T12:00:00Z' });
    const market = p.sections.find((s) => s.key === 'market');
    const at = market.blocks.findIndex((b) => b.type === 'h' && b.text === 'Comparable Sales');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(market.blocks[at + 1].type).toBe('p');
    expect(market.blocks[at + 1].text).toMatch(/^Two sales since 03\/2025 average \$390 a sq ft/);
    const table = market.blocks[at + 2];
    expect(table.head).toEqual(['Property', 'Place', 'Sold', 'Price', 'Sq Ft', '$ / Sq Ft', 'Cap Rate']);
    expect(table.rows[0].cells.slice(0, 3)).toEqual(['Harbor Mini', 'Reno, NV', '06/01/2026']);       // newest first
    expect(table.rows.map((r) => r.cells[0])).toEqual(['Harbor Mini', 'Cedar Point Storage', 'Average', 'Ours']);
    expect(market.blocks[at + 3]).toMatchObject({ type: 'chart', spec: { kind: 'hbars' } });
    // The figure in the table is the engine's, and the summary's read carries the sentence once.
    expect(table.rows[3].cells[5]).toBe(`$${withSales.metrics.price_per_sf.toFixed(2)}`);
    expect(JSON.stringify(p.sections.find((s) => s.key === 'summary')).match(/comparable sales? on file/g)).toHaveLength(1);
    const text = JSON.stringify(p);
    expect(text).not.toMatch(/—/);
    expect(text).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    expect((await PDFDocument.load(await packagePdf(p))).getPageCount()).toBeGreaterThan(3);
    const wb = XLSX.read(await packageXlsx({ deal: DEAL, scenario: SCENARIO, model, result: withSales }), { type: 'array' });
    expect(wb.SheetNames).toContain('Sales');
    const sheet = XLSX.utils.sheet_to_json(wb.Sheets.Sales, { header: 1 });
    expect(sheet[1].slice(0, 2)).toEqual(['Harbor Mini', 'Reno, NV']);
    expect(sheet[1][3]).toBe('06/01/2026');
    expect(sheet[2][7]).toBe(380);
    // No sales: the package and the workbook are as they were.
    expect(pkg.sections.map((s) => s.key)).not.toContain('market');
    expect(JSON.stringify(pkg)).not.toMatch(/Comparable Sales/);
    const plain = XLSX.read(await packageXlsx({ deal: DEAL, scenario: SCENARIO, model, result }), { type: 'array' });
    expect(plain.SheetNames).not.toContain('Sales');
  }, 20000);
});

describe('the package says what was received', () => {
  const model = acquisition();
  const result = analyze(model);
  const build = (received) => buildPackage({ deal: DEAL, scenario: SCENARIO, model, result, extras: null, received, today: '2026-12-09T12:00:00Z' });
  const section = (received) => build(received).sections.find((s) => s.key === 'received');
  const SELLER = {
    id: 'p1', name: 'Maple - Offering Memorandum', sender: 'Avery Brokerage', createdAt: '2026-12-08T17:00:00', removedAt: '',
    files: [{ name: 'OM.pdf' }, { name: 'T12.xlsx' }],
    readings: [{
      id: 'r1', source: 'rules', status: 'kept', decidedByName: 'Jordan Avery', kept: { facts: ['price', 'physicalOccPct'], units: true },
      data: {
        facts: [
          { key: 'price', value: 7900000, source: 'OM.pdf, page 2' },
          { key: 'physicalOccPct', value: 91.5, source: 'T12.xlsx, Summary B4' },
          { key: 'yearBuilt', value: 2004, source: 'OM.pdf, page 3' },
        ],
        income: [{ label: 'Rental Income', amount: 900000, source: 'T12.xlsx, T12 B6' }, { label: 'Fees', amount: 40000, source: 'T12.xlsx, T12 B7' }],
        expenses: [{ label: 'Property Tax', amount: 84000, source: 'T12.xlsx, T12 B14' }, { label: 'Payroll', amount: 96000, source: 'T12.xlsx, T12 B15' }],
      },
    }],
  };
  const OURS = {
    id: 'p2', name: 'Desert Sky Storage - Operations, 12/08/2026', sender: 'Operations', createdAt: '2026-12-09T09:00:00', removedAt: '', files: [],
    readings: [{ id: 'r2', source: 'operations', status: 'draft', kept: {}, data: { facts: [{ key: 'unitCount', value: 412, source: 'Operations, as of 12/08/2026' }], units: [{ label: '10x10', count: 40 }] } }],
  };

  it('is left out until something is received, and when the read of them failed', () => {
    for (const none of [null, undefined, [], [{ ...SELLER, removedAt: '2026-12-09T10:00:00' }]]) expect(section(none)).toBeUndefined();
    expect(build([SELLER]).sections.map((s) => s.key)).toContain('received');
    const hidden = { ...model, package: { ...model.package, hidden: ['received'] } };
    expect(buildPackage({ deal: DEAL, scenario: SCENARIO, model: hidden, result, extras: null, received: [SELLER] }).sections.map((s) => s.key)).not.toContain('received');
  });

  it('lists each package with what was done with it', () => {
    const [first] = section([OURS, SELLER, { ...SELLER, id: 'p3', name: 'Rent Roll', files: [{ name: 'RR.pdf' }], readings: [] },
      { ...SELLER, id: 'p4', name: 'Old Flyer', sender: '', files: [], readings: [{ ...SELLER.readings[0], status: 'set_aside', kept: {} }] }]).blocks;
    // A sentence each: a long name wraps on the page where a table row would be cut short.
    expect(first.type).toBe('list');
    expect(first.items.map((i) => i.text)).toEqual([
      'Desert Sky Storage - Operations, 12/08/2026, brought in on 12/09/2026 with no file - it is what Operations held. Read, not gone through yet.',
      'Maple - Offering Memorandum, from Avery Brokerage on 12/08/2026, 2 files. Kept 2 figures and the unit mix - Jordan Avery.',
      'Rent Roll, from Avery Brokerage on 12/08/2026, 1 file. Not read.',
      'Old Flyer, received on 12/08/2026, no file stored. Set aside.',
    ]);
  });

  it("prints the seller's lines as printed, with totals that add up, and never ours as the seller's", () => {
    const blocks = section([OURS, SELLER]).blocks;
    const at = blocks.findIndex((b) => b.type === 'h' && b.text === "The Seller's Trailing Twelve Months, as Printed");
    const t = blocks[at + 1];
    expect(t.rows.map((r) => [r.cells[0], r.cells[1], r.total])).toEqual([
      ['Rental Income', '$900,000', false], ['Fees', '$40,000', false], ['Income', '$940,000', true],
      ['Property Tax', '$84,000', false], ['Payroll', '$96,000', false], ['Expenses', '$180,000', true],
      ['Net Operating Income', '$760,000', true],
    ]);
    expect(t.rows[0].cells[2]).toBe('T12.xlsx, T12 B6');
    expect(t.note).toContain('Maple - Offering Memorandum');
    // What Operations holds is ours, and a reading set aside is nobody's: neither is printed as the seller's.
    const mine = { ...OURS, readings: [{ ...OURS.readings[0], data: { ...OURS.readings[0].data, income: [{ label: 'Rent', amount: 5 }] } }] };
    const aside = { ...SELLER, readings: [{ ...SELLER.readings[0], status: 'set_aside', kept: {} }] };
    expect(section([mine, aside]).blocks.filter((b) => b.type === 'h')).toEqual([]);
  });

  it('says where each figure a person kept came from, and only those', () => {
    const blocks = section([OURS, SELLER]).blocks;
    const at = blocks.findIndex((b) => b.type === 'h' && b.text === 'Where the Kept Figures Came From');
    // One package behind them all is named once, under the table.
    expect(blocks[at + 1].head).toEqual(['Figure', 'As Read', 'Where It Says So']);
    expect(blocks[at + 1].rows.map((r) => r.cells)).toEqual([
      ['Asking Price', '$7,900,000', 'OM.pdf, page 2'],
      ['Physical Occupancy', '91.5%', 'T12.xlsx, Summary B4'],
    ]);
    expect(blocks[at + 1].note).toContain('All from Maple - Offering Memorandum.');
    // A draft keeps nothing yet: the Operations figures are not listed until someone ticks them.
    expect(JSON.stringify(blocks[at + 1].rows)).not.toContain('412');
    // Kept from two packages: each row says which.
    const both = section([{ ...OURS, readings: [{ ...OURS.readings[0], status: 'kept', kept: { facts: ['unitCount'] } }] }, SELLER]).blocks;
    const t2 = both[both.findIndex((b) => b.type === 'h' && b.text === 'Where the Kept Figures Came From') + 1];
    expect(t2.head).toEqual(['Figure', 'As Read', 'Where It Says So', 'Package']);
    expect(t2.rows.map((r) => r.cells.at(-1))).toEqual(['Maple - Offering Memorandum', 'Maple - Offering Memorandum', 'Desert Sky Storage - Operations, 12/08/2026']);
    expect(t2.note).not.toContain('All from');
  });

  it('never prints twelve months from our own books as the seller\'s', async () => {
    const BOOKS = {
      id: 'p5', name: 'Greens Austin, LLC - Books, 12/01/2025 to 11/30/2026', sender: 'Intacct', createdAt: '2026-12-09T10:00:00', removedAt: '', files: [],
      readings: [{
        id: 'r5', source: 'books', status: 'kept', decidedByName: 'Jordan Avery', kept: { facts: ['t12Revenue'] },
        data: {
          facts: [{ key: 't12Revenue', value: 912000, source: 'Intacct 67000, 12/01/2025 to 11/30/2026' }],
          income: [{ label: '40000 Rental Income', amount: 912000, source: 'Intacct 67000, 12/01/2025 to 11/30/2026, account 40000' }],
          expenses: [{ label: '60000 Payroll', amount: 318000, source: 'Intacct 67000, 12/01/2025 to 11/30/2026, account 60000' }],
        },
      }],
    };
    const blocks = section([BOOKS]).blocks;
    expect(blocks[0].items[0].text).toBe('Greens Austin, LLC - Books, 12/01/2025 to 11/30/2026, brought in on 12/09/2026 with no file - it is twelve months from our own books. Kept 1 figure - Jordan Avery.');
    // Its ledger lines are ours: no "Seller's Trailing Twelve Months" table, in the PDF's sections or the workbook.
    expect(blocks.filter((b) => b.type === 'h').map((b) => b.text)).toEqual(['Where the Kept Figures Came From']);
    expect(JSON.stringify(blocks)).not.toMatch(/seller|60000 Payroll/i);
    const wb = XLSX.read(await packageXlsx({ deal: DEAL, scenario: SCENARIO, model, result, received: [BOOKS] }), { type: 'array' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets.Received, { header: 1 });
    expect(rows[1].slice(0, 3)).toEqual(['Greens Austin, LLC - Books, 12/01/2025 to 11/30/2026', 'Our Books', '12/09/2026']);
    expect(JSON.stringify(rows)).not.toMatch(/seller|60000 Payroll/i);
  });

  it('goes into the PDF like any other section', async () => {
    const doc = await PDFDocument.load(await packagePdf(build([OURS, SELLER])));
    expect(doc.getPageCount()).toBeGreaterThan(3);
  }, 20000);

  it('goes into the workbook as numbers that add up, on a sheet of its own', async () => {
    const book = async (received) => XLSX.read(await packageXlsx({ deal: DEAL, scenario: SCENARIO, model, result, received }), { type: 'array' });
    // Nothing received (or the read of it failed): no sheet, and the rest of the workbook is as it was.
    for (const none of [null, undefined, []]) expect((await book(none)).SheetNames).not.toContain('Received');
    const wb = await book([OURS, SELLER]);
    const rows = XLSX.utils.sheet_to_json(wb.Sheets.Received, { header: 1 });
    expect(rows[0]).toEqual(['Package', 'From', 'Received On', 'Files', 'What Was Done']);
    expect(rows[1].slice(0, 3)).toEqual(['Desert Sky Storage - Operations, 12/08/2026', 'Operations', '12/09/2026']);
    expect(rows[1][4]).toBe('Read, not gone through yet');
    expect(rows[2]).toEqual(['Maple - Offering Memorandum', 'Avery Brokerage', '12/08/2026', 2, 'Kept 2 figures and the unit mix - Jordan Avery']);
    const at = (label) => rows.find((r) => r[0] === label);
    // The seller's lines are numbers, with the place that says so, and the totals are theirs added up.
    expect(at('Rental Income')).toEqual(['Rental Income', 900000, 'T12.xlsx, T12 B6']);
    expect(at('Income')[1]).toBe(940000);
    expect(at('Expenses')[1]).toBe(180000);
    expect(at('Net Operating Income')[1]).toBe(760000);
    // A kept figure is a number in its own format: a percent typed as 91.5 is 91.5% in the cell.
    expect(at('Asking Price')).toEqual(['Asking Price', 7900000, 'OM.pdf, page 2', 'Maple - Offering Memorandum']);
    expect(at('Physical Occupancy')[1]).toBeCloseTo(0.915, 6);
    const occ = Object.values(wb.Sheets.Received).find((c) => c && typeof c.v === 'number' && Math.abs(c.v - 0.915) < 1e-9);
    expect(occ.w || XLSX.utils.format_cell(occ)).toBe('91.5%');
    // What a draft has not kept is not there, and neither is anything of ours as the seller's.
    expect(at('Units')).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain('412');
  });
});

describe('the address of a deal', () => {
  it('round-trips, and anything else lands on Deals', () => {
    expect(parseSub('uw-deals:new')).toMatchObject({ page: 'uw-deals', fresh: true });
    expect(parseSub(dealSub('abc', 'returns'))).toMatchObject({ dealId: 'abc', tab: 'returns' });
    expect(parseSub('uw-library')).toMatchObject({ page: 'uw-library' });
    expect(parseSub('')).toMatchObject({ page: 'uw-deals' });
    expect(parseSub('nonsense')).toMatchObject({ page: 'uw-deals' });
  });
});

describe('open questions sent to Tasks', () => {
  it('keep their mark through a save, and a question never sent carries none', async () => {
    const { normalizeModel } = await import('./engine/defaults');
    const m = normalizeModel({ checklist: [{ id: 'q1', text: 'Phase I report', done: false, task: true }, { id: 'q2', text: 'Loss runs', done: false }] });
    expect(m.checklist[0].task).toBe(true);
    expect('task' in m.checklist[1]).toBe(false);
    expect(normalizeModel(JSON.parse(JSON.stringify(m))).checklist).toEqual(m.checklist);
  });
});
