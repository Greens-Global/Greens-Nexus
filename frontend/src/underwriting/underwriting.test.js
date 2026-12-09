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
});

describe('the address of a deal', () => {
  it('round-trips, and anything else lands on Deals', () => {
    expect(parseSub(dealSub('abc', 'returns'))).toMatchObject({ dealId: 'abc', tab: 'returns' });
    expect(parseSub('uw-library')).toMatchObject({ page: 'uw-library' });
    expect(parseSub('')).toMatchObject({ page: 'uw-deals' });
    expect(parseSub('nonsense')).toMatchObject({ page: 'uw-deals' });
  });
});
