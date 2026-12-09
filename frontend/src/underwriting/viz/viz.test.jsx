// The chart kit: what a spec says adds up to the engine's own figures, the
// layout keeps the house rules (thin marks, labels only where they fit, a
// legend when there are several things), and the screen and the PDF paint
// the same list.
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { analyze, tornado } from '../engine/analyze';
import { marketFigures } from '../engine/market';
import { STARTERS, buildStarter } from '../engine/starters';
import { whenToSell } from '../engine/whenToSell';
import { buildPackage } from '../package/build';
import { packagePdf } from '../package/pdf';
import { chartOnPaper, CHART_SCALE } from '../package/pdfCharts';
import Chart from './Chart';
import { hasChart, layoutChart, niceScale, tickText, tw } from './layout';
import * as S from './specs';

const model = buildStarter('storage_acquisition');
const result = analyze(model);
const build = buildStarter('storage_expansion');
const built = analyze(build);
const near = (a, b, eps = 1) => Math.abs(a - b) <= eps;
const of = (list, t) => list.items.filter((it) => it.t === t);

describe('what the specs say', () => {
  it('the capital stack is the sources, and the uses are the uses', () => {
    const stack = S.capitalStackSpec(result);
    const total = stack.bars[0].parts.reduce((s, p) => s + p.value, 0);
    expect(near(total, result.su.sources.reduce((s, r) => s + r.amount, 0))).toBe(true);
    // Borrowed money is the neutral; ours is green.
    expect(stack.bars[0].parts.find((p) => p.label === 'Sponsor Equity').color).toBe('s1');
    expect(stack.bars[0].parts[0].color).toBe('s0');
    const uses = S.usesSpec(result);
    expect(near(uses.rows.reduce((s, r) => s + r.value, 0), result.su.uses.reduce((s, r) => s + r.amount, 0))).toBe(true);
    expect(uses.rows[0].value).toBeGreaterThanOrEqual(uses.rows[1].value);
  });

  it('the bridge walks potential rent down to NOI with nothing left over', () => {
    const y1 = result.years[0];
    const b = S.rentBridgeSpec(result, 1);
    const totals = b.steps.filter((s) => s.kind === 'total');
    expect(totals.map((s) => s.label)).toEqual(['Potential Rent', 'Income', 'Net Operating Income']);
    expect(near(totals[0].value, y1.gpr) && near(totals[1].value, y1.egi) && near(totals[2].value, y1.noi)).toBe(true);
    let run = 0;
    for (const s of b.steps) { if (s.kind === 'total') { if (run) expect(near(run, s.value)).toBe(true); run = s.value; } else run += s.value; }
    // Nothing unexplained: the four lines carry rent to income by themselves.
    expect(b.steps.some((s) => s.label === 'Other Adjustments')).toBe(false);
    expect(S.rentBridgeSpec(result, 99)).toBeNull();
  });

  it('income, expenses and the unit mix add up to the year', () => {
    const y1 = result.years[0];
    const mix = S.incomeMixSpec(result, 1);
    expect(near(mix.bars[0].parts.reduce((s, p) => s + p.value, 0), y1.egi)).toBe(true);
    expect(mix.bars[0].parts.length).toBeLessThanOrEqual(5);
    // Hues go out in the palette's order, neighbors beside neighbors.
    expect(mix.bars[0].parts.map((p) => p.color)).toEqual(['s1', 's2', 's3', 's4', 's5'].slice(0, mix.bars[0].parts.length));
    const exp = S.expensesSpec(result, 1);
    expect(near(exp.rows.reduce((s, r) => s + r.value, 0), y1.opex)).toBe(true);
    const units = S.unitMixSpec(model);
    const rent = model.components.flatMap((c) => c.units).reduce((s, u) => s + u.count * u.streetRate, 0);
    expect(near(units.rows.reduce((s, r) => s + r.value, 0), rent)).toBe(true);
    for (const r of S.occupancyBySizeSpec(model).rows) expect(r.value).toBeGreaterThanOrEqual(0), expect(r.value).toBeLessThanOrEqual(1);
  });

  it('the equity pictures are the levered cash flows', () => {
    const flows = S.equityFlowSpec(result);
    const sum = flows.bars.values.reduce((s, v) => s + v, 0);
    expect(near(sum, result.equity.distributed - result.equity.contributed, 2)).toBe(true);
    expect(flows.bars.colors[0]).toBe('s0');
    const back = S.profitBridgeSpec(result);
    expect(near(back.rows[0].value, result.equity.contributed)).toBe(true);
    expect(near(back.rows[1].value + back.rows[2].value, back.rows[3].value)).toBe(true);
    const cov = S.coverageSpec(result, model);
    expect(cov.threshold.value).toBe(model.criteria.find((c) => c.metric === 'dscr_min').value);
    expect(S.coverageSpec(analyze({ ...model, loans: [] }), model)).toBeNull();
  });

  it('a build has its phases, its budget and its funding; a deal with none has none', () => {
    expect(S.phasesSpec(result, model)).toBeNull();
    expect(S.budgetSpec(result)).toBeNull();
    expect(S.fundingSpec(result, model)).toBeNull();
    const ph = S.phasesSpec(built, build);
    expect(ph.rows.length).toBe(built.phases.length);
    const budget = S.budgetSpec(built);
    expect(near(budget.rows.reduce((s, r) => s + r.value, 0), built.acq.consTotal, 2)).toBe(true);
    const fund = S.fundingSpec(built, build);
    expect(fund.series[1].step).toBe(true);
    expect(fund.series[0].values.every((v, i, a) => i === 0 || v >= a[i - 1] - 1e-6)).toBe(true);
  });

  it('the market is measured against its own average', () => {
    const mkt = {
      lines: [
        { label: '10x10', avg: 100, low: 90, high: 110, n: 3, ours: 108, gap: 0.08 },
        { label: '10x30', avg: 300, low: 300, high: 300, n: 1, ours: null, gap: null },
        { label: 'No rates', avg: null, n: 0 },
      ],
      supply: { ourExisting: 50000, openSf: 100000, comingSf: 30000, ourNew: 0 },
    };
    const r = S.ratesSpec(mkt);
    expect(r.rows.length).toBe(2);
    expect(r.rows[0].ours).toBeCloseTo(0.08, 6);
    expect(r.rows[0].low).toBeCloseTo(-0.1, 6);
    expect(r.rows[1].low).toBeNull();
    expect(r.center).toBe(0);
    const s = S.supplySpec(mkt);
    expect(s.bars[0].parts.map((p) => p.color)).toEqual(['s1', 's2', 's3']);
    expect(S.supplySpec({ supply: { ourExisting: 1, openSf: 0, comingSf: 0, ourNew: 0 } })).toBeNull();
    expect(S.rateHistorySpec([{ date: '2026-09-01', avg: 100, low: 90, high: 110, n: 2 }], 105, '10x10')).toBeNull();
    const h = S.rateHistorySpec([{ date: '2026-09-01', avg: 100, low: 90, high: 110, n: 2 }, { date: '2026-12-01', avg: 104, low: 95, high: 112, n: 2 }], 105, '10x10');
    expect(h.xs).toEqual([0, 1]);
    expect(h.ticks[0].label).toBe('09/01/2026');
  });

  it('the comparable sales are ranked a sq ft, ours the one green bar among them', () => {
    const sales = [
      { id: 'a', name: 'Cedar Point Storage', soldOn: '2025-03-14', price: 7600000, nrsf: 20000, capRatePct: 6.6 },
      { id: 'b', name: 'Harbor Mini', soldOn: '2026-06-01', price: 4000000, nrsf: 10000 },
      { id: 'c', name: '', soldOn: '2026-02-01', price: 900000, nrsf: 9000 },
      { id: 'd', name: 'No Size on File', soldOn: '2026-01-10', price: 3000000 },
    ];
    const mkt = marketFigures({ sales }, model, { today: '2026-12-09' });
    const spec = S.salesSpec(mkt);
    expect(spec.kind).toBe('hbars');
    // Every bar is the study's own figure: nothing is worked out in the picture.
    const ours = spec.rows.find((r) => r.label === 'Our Price');
    expect(ours.value).toBe(mkt.sales.ours);
    expect(ours.value).toBe(result.metrics.price_per_sf);
    for (const r of mkt.sales.rows.filter((x) => x.psf)) expect(spec.rows.some((b) => b.value === r.psf)).toBe(true);
    expect(spec.rows).toHaveLength(4);                                     // three sales with a size, and ours
    expect(spec.rows.map((r) => r.label)).toContain('Unnamed Sale');
    expect(spec.rows.map((r) => r.label)).not.toContain('No Size on File');
    expect(spec.rows.map((r) => r.value)).toEqual(spec.rows.map((r) => r.value).slice().sort((a, b) => b - a));
    expect(spec.rows.filter((r) => r.color === 's1').map((r) => r.label)).toEqual(['Our Price']);
    expect(spec.rows.filter((r) => r.label !== 'Our Price').every((r) => r.color === 's0')).toBe(true);
    expect(spec.legend).toEqual([{ label: 'Comparable Sales', color: 's0' }, { label: 'Ours', color: 's1' }]);
    expect(spec.title && spec.alt).toBeTruthy();
    expect(spec.alt).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    expect(JSON.stringify(spec.rows.map((r) => r.tip))).toContain('03/14/2025');
    for (const width of [320, 560, 900]) {
      const list = layoutChart(spec, width);
      expect(list.height).toBeGreaterThan(20);
      const bars = of(list, 'rect').filter((it) => it.h === 14);           // the legend's two swatches are smaller
      expect(bars.length).toBe(4);
      expect(bars.filter((it) => it.fill === 's1').length).toBe(1);
      expect(of(list, 'rect').length).toBe(6);
      for (const it of list.items) for (const v of Object.values(it)) if (typeof v === 'number') expect(Number.isFinite(v), `sales at ${width}`).toBe(true);
    }
    // Only the newest are drawn, so a long list stays a picture.
    const many = marketFigures({ sales: Array.from({ length: 30 }, (_, i) => ({ name: `Sale ${i}`, soldOn: `2026-01-${String(i + 1).padStart(2, '0')}`, price: 1000000 + i * 1000, nrsf: 10000 })) }, model, { today: '2026-12-09' });
    const drawn = S.salesSpec(many).rows.filter((r) => r.label !== 'Our Price');
    expect(drawn).toHaveLength(S.SALES_DRAWN);
    expect(drawn.map((r) => r.label)).toContain('Sale 29');
    expect(drawn.map((r) => r.label)).not.toContain('Sale 0');
    // No price of ours: the sales alone, all neutral, and no legend to explain one color.
    const bare = buildStarter('blank');
    const alone = S.salesSpec(marketFigures({ sales }, bare, { today: '2026-12-09' }));
    expect(alone.rows.every((r) => r.color === 's0')).toBe(true);
    expect(alone.legend).toBeNull();
    // Nothing to rank is nothing drawn.
    expect(S.salesSpec(null)).toBeNull();
    expect(S.salesSpec(result.market)).toBeNull();
    expect(S.salesSpec(marketFigures({ sales: [] }, model, { today: '2026-12-09' }))).toBeNull();
    expect(S.salesSpec(marketFigures({ sales: [sales[3]] }, model, { today: '2026-12-09' }))).toBeNull();
    expect(S.salesSpec(marketFigures({ sales: [sales[0]] }, bare, { today: '2026-12-09' }))).toBeNull();
  });

  it('When to Sell: a column a year that is the table\'s own figure, the plan the one green column', () => {
    const out = whenToSell(model);
    const spec = S.whenToSellSpec(out);
    expect(spec.kind).toBe('columns');
    expect(spec.bars.values).toEqual(out.rows.map((r) => r.irr));          // nothing worked out in the picture
    expect(spec.x).toEqual(out.rows.map((r) => `Yr ${r.y}`));
    expect(spec.bars.colors.filter((c) => c === 's1')).toHaveLength(1);
    expect(spec.bars.colors[out.rows.findIndex((r) => r.plan)]).toBe('s1');
    expect(spec.bars.colors.filter((c) => c === 's0')).toHaveLength(out.rows.length - 1);
    expect(spec.legend).toEqual([{ label: 'The Plan', color: 's1' }, { label: 'Other Years', color: 's0' }]);
    expect(spec.title && spec.alt).toBeTruthy();
    for (const width of [320, 560, 900]) {
      const list = layoutChart(spec, width);
      expect(list.height).toBeGreaterThan(20);
      for (const it of list.items) for (const v of Object.values(it)) if (typeof v === 'number') expect(Number.isFinite(v), `sell at ${width}`).toBe(true);
    }
    expect(S.whenToSellSpec(null)).toBeNull();
    expect(S.whenToSellSpec(whenToSell(buildStarter('blank')))).toBeNull();
  });

  it('one figure across scenarios or deals: one bar each, and a loss keeps its words with no bar', () => {
    expect(S.compareSpec([{ label: 'Base Case', value: 0.08 }])).toBeNull();
    expect(S.compareSpec([{ label: 'A', value: -0.02 }, { label: 'B', value: null }])).toBeNull();
    const spec = S.compareSpec([{ label: 'Base Case', value: 0.082 }, { label: 'Downside', value: -0.01 }, { label: 'Unsaved', value: undefined }], { fmt: 'pct', color: 's1' });
    expect(spec.rows.map((r) => r.label)).toEqual(['Base Case', 'Downside']);
    expect(spec.rows[1].value).toBe(0);
    expect(spec.rows[1].text).toContain('1.0%');
    const list = layoutChart(spec, 600);
    expect(of(list, 'rect').length).toBe(1);
  });

  it('every starter gives specs the layout can draw, with no stray number', () => {
    for (const st of STARTERS) {
      const m = buildStarter(st.key); const r = analyze(m);
      const specs = [
        S.capitalStackSpec(r), S.usesSpec(r), S.coverageSpec(r, m), S.rentBridgeSpec(r, 1), S.incomeMixSpec(r, 1), S.unitMixSpec(m), S.occupancyBySizeSpec(m),
        S.occupancySpec(r, m), S.expensesSpec(r, 1), S.budgetSpec(r), S.phasesSpec(r, m), S.fundingSpec(r, m), S.cashSpec(r), S.equityFlowSpec(r), S.profitBridgeSpec(r),
      ].filter(Boolean);
      for (const spec of specs) {
        expect(hasChart(spec), `${st.key} ${spec.title}`).toBe(true);
        expect(spec.title && spec.alt, `${st.key} ${spec.kind} says what it is`).toBeTruthy();
        for (const width of [320, 560, 900]) {
          const list = layoutChart(spec, width);
          expect(list.height).toBeGreaterThan(20);
          for (const it of list.items) for (const v of Object.values(it)) if (typeof v === 'number') expect(Number.isFinite(v), `${st.key} ${spec.kind} at ${width}`).toBe(true);
        }
      }
    }
  });
});

describe('the layout keeps the rules', () => {
  it('a tall bar fills the width, parts its fills with a gap and prints a share only where it fits', () => {
    const spec = { kind: 'segments', title: 't', alt: 'a', bars: [{ label: 'Whole', totalText: '$100', parts: [
      { label: 'Big', value: 90, text: '$90', color: 's1' }, { label: 'Small', value: 9, text: '$9', color: 's2' }, { label: 'Sliver', value: 1, text: '$1', color: 's3' },
    ] }] };
    const list = layoutChart(spec, 600);
    const bars = of(list, 'rect').filter((r) => r.h === 28);
    expect(bars.length).toBe(3);
    expect(bars.reduce((s, r) => s + r.w, 0) + 2 * 2).toBeCloseTo(600, 4);
    expect(bars[1].x - (bars[0].x + bars[0].w)).toBeCloseTo(2, 6);
    expect(bars[2].w).toBeGreaterThanOrEqual(3);
    const inside = of(list, 'text').filter((t) => t.color === 'onfill');
    expect(inside.map((t) => t.s)).toEqual(['90%', '9%']);
    // Every part is named with its amount under the bar.
    expect(of(list, 'text').filter((t) => ['Big', 'Small', 'Sliver'].includes(t.s)).length).toBe(3);
    expect(list.hits.length).toBe(3);
  });

  it('bars are thin, rounded at the data end, and never wider than their place', () => {
    const rows = S.expensesSpec(result, 1);
    const list = layoutChart(rows, 420);
    for (const r of of(list, 'rect')) { expect(r.h).toBeLessThanOrEqual(24); expect(r.x + r.w).toBeLessThanOrEqual(420); expect(r.r).toEqual([0, 4, 4, 0]); }
    const cols = layoutChart(S.cashSpec(result), 700);
    for (const r of of(cols, 'rect').filter((x) => x.h > 12 || x.w > 12)) expect(r.w).toBeLessThanOrEqual(24);
    // One line, 2px; its last point carries a dot and its figure.
    expect(of(cols, 'path').map((p) => p.w)).toEqual([2]);
    expect(of(cols, 'dot').length).toBe(1);
    // Two things on one plot: the legend names both.
    expect(of(cols, 'text').some((t) => t.s === 'Net Operating Income') && of(cols, 'text').some((t) => t.s === 'Cash Flow After Debt')).toBe(true);
  });

  it('text never wears a series color', () => {
    for (const spec of [S.rentBridgeSpec(result, 1), S.capitalStackSpec(result), S.cashSpec(result), S.occupancySpec(result, model), S.tornadoSpec(tornado(model, 'levered_irr'))]) {
      for (const t of of(layoutChart(spec, 640), 'text')) expect(['ink', 'muted', 'onfill']).toContain(t.color);
    }
  });

  it('the mark to clear is dashed and named in the legend, never written across the columns', () => {
    const list = layoutChart(S.coverageSpec(result, model), 640);
    const dashed = of(list, 'line').filter((l) => l.dash);
    expect(dashed.length).toBe(2);   // the legend's and the plot's
    const label = of(list, 'text').find((t) => t.s.startsWith('The rule:'));
    expect(label.y).toBeLessThan(20);
  });

  it('the tornado puts the lower answer left and the higher right of one middle line', () => {
    const spec = S.tornadoSpec(tornado(model, 'levered_irr'));
    const list = layoutChart(spec, 700);
    const mid = of(list, 'line').find((l) => l.stroke === 'muted' && l.x1 === l.x2);
    for (const r of of(list, 'rect').filter((x) => x.h === 14)) {
      if (r.fill === 's0') expect(r.x + r.w).toBeLessThanOrEqual(mid.x1); else expect(r.x).toBeGreaterThanOrEqual(mid.x1);
    }
    expect(spec.rows[0].down.size === 1 || spec.rows[0].up.size === 1).toBe(true);
  });

  it('on a phone a name stands over its bar, whole, and nothing leaves the picture', () => {
    const kinds = [S.usesSpec(result), S.rentBridgeSpec(result, 1), S.expensesSpec(result, 1), S.tornadoSpec(tornado(model, 'levered_irr')),
      S.ratesSpec({ lines: [{ label: '10x10 Climate', ours: 149, avg: 138.5, low: 135, high: 142, n: 2 }, { label: '5x10 Climate', ours: 89, avg: 82, low: 82, high: 82, n: 1 }] })];
    for (const spec of kinds) {
      expect(spec).toBeTruthy();
      const list = layoutChart(spec, 366);
      const words = of(list, 'text');
      expect(words.some((t) => t.s.endsWith('...'))).toBe(false);
      for (const t of words) {
        const w = tw(t.s, t.size, t.weight >= 600);
        const x0 = t.anchor === 'end' ? t.x - w : t.anchor === 'middle' ? t.x - w / 2 : t.x;
        expect(x0).toBeGreaterThanOrEqual(-1);
        expect(x0 + w).toBeLessThanOrEqual(366 + 1);
      }
      // No two words on one line run into each other.
      for (const a of words) for (const b of words) {
        if (a === b || Math.abs(a.y - b.y) > 6) continue;
        const box = (t) => { const w = tw(t.s, t.size, t.weight >= 600); const x = t.anchor === 'end' ? t.x - w : t.anchor === 'middle' ? t.x - w / 2 : t.x; return [x, x + w]; };
        const [a0, a1] = box(a); const [b0, b1] = box(b);
        expect(a1 <= b0 + 2 || b1 <= a0 + 2).toBe(true);
      }
    }
  });

  it('period names step evenly back from the last, and cap figures are all or none', () => {
    const spec = S.coverageSpec(result, model);
    const list = layoutChart(spec, 366);
    const names = of(list, 'text').filter((t) => /^Yr \d+$/.test(t.s)).map((t) => Number(t.s.slice(3)));
    expect(names[names.length - 1]).toBe(spec.x.length);
    const steps = names.slice(1).map((v, i) => v - names[i]);
    expect(new Set(steps).size).toBeLessThanOrEqual(1);
    const caps = of(list, 'text').filter((t) => /x$/.test(t.s) && t.weight === 600).length;
    expect([0, spec.x.length]).toContain(caps);
  });

  it('an axis has round steps, and a figure is written short', () => {
    expect(niceScale(0, 718000, 4).ticks).toEqual([0, 200000, 400000, 600000, 800000]);
    expect(niceScale(-5.2e6, 8.5e6, 4).lo).toBeLessThanOrEqual(-5.2e6);
    expect(niceScale(0, 0).hi).toBeGreaterThan(0);
    expect(tickText('money', 1500000)).toBe('$1.5M');
    expect(tickText('money', -250000)).toBe('-$250K');
    expect(tickText('pct', 0.75)).toBe('75%');
    expect(tickText('change', 0.1)).toBe('+10%');
    expect(tickText('x', 1.5)).toBe('1.5x');
    expect(tw('Net Operating Income', 13)).toBeGreaterThan(100);
  });

  it('nothing to draw is nothing drawn', () => {
    expect(hasChart(null)).toBe(false);
    expect(layoutChart(null, 500).height).toBe(0);
    expect(S.cashSpec(analyze(buildStarter('blank')))).toBeNull();
  });
});

describe('the two painters', () => {
  it('the screen draws the list as one picture with words for a screen reader', () => {
    const spec = S.capitalStackSpec(result);
    render(<Chart spec={spec} />);
    const img = screen.getByRole('img');
    expect(img.getAttribute('aria-label')).toContain('Who pays for it');
    expect(img.getAttribute('aria-label')).toContain('Sponsor Equity');
    expect(img.querySelectorAll('path').length).toBeGreaterThanOrEqual(3);
    expect(img.querySelectorAll('text').length).toBeGreaterThan(4);
  });

  it('nothing is drawn for no spec unless there is a line to say why', () => {
    const { container, rerender } = render(<Chart spec={null} />);
    expect(container.firstChild).toBeNull();
    rerender(<Chart spec={null} empty="Add a unit mix to see how it fills." />);
    expect(screen.getByText('Add a unit mix to see how it fills.')).toBeTruthy();
  });

  it('the package carries the same specs and the PDF takes them', async () => {
    const pkg = buildPackage({ deal: { name: 'Maple Street Storage', kind: 'acquisition', status: 'screening', city: 'Reno', state: 'NV' }, scenario: { name: 'Base Case' }, model: built.model, result: built, extras: { tornado: tornado(build, 'levered_irr') }, today: '2026-12-09T12:00:00Z' });
    const charts = pkg.sections.flatMap((s) => s.blocks.filter((b) => b.type === 'chart').map((b) => [s.key, b.spec.kind]));
    const keys = new Set(charts.map((c) => c[0]));
    for (const k of ['summary', 'property', 'year1', 'sources_uses', 'build', 'debt', 'returns', 'sensitivity']) expect(keys.has(k), k).toBe(true);
    for (const s of pkg.sections) for (const b of s.blocks) if (b.type === 'chart') expect(hasChart(b.spec)).toBe(true);
    const onPaper = chartOnPaper(S.cashSpec(built), 504);
    expect(onPaper.list.width).toBe(Math.round(504 / CHART_SCALE));
    expect(onPaper.height).toBeCloseTo(onPaper.list.height * CHART_SCALE, 6);
    const bytes = await packagePdf(pkg);
    expect(String.fromCharCode(...bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(20000);
  });
});
