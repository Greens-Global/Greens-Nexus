import { describe, expect, it } from 'vitest';
import { DEMOS, buildDemo, dayFrom, downside } from './demos';
import { analyze, headline } from './analyze';
import { DEAL_KINDS } from './defaults';
import { starterFor } from './starters';
import { marketFigures } from './market';

const TODAY = '2026-12-10';

describe('demo deals', () => {
  it('has one demo for every kind of deal, each with its own name', () => {
    expect(DEMOS.map((d) => d.kind).sort()).toEqual(DEAL_KINDS.map((k) => k.key).sort());
    expect(new Set(DEMOS.map((d) => d.name)).size).toBe(DEMOS.length);
  });

  it('builds a working model, a market study, dates and a downside for each', () => {
    for (const d of DEMOS) {
      const b = buildDemo(d.kind, TODAY);
      expect(b.deal).toMatchObject({ kind: d.kind, demo: true, name: d.name });
      expect(b.deal.propertyAssetId).toBeUndefined();
      expect(b.deal.facilityId).toBeUndefined();
      expect(b.model.thesis).toBeTruthy();
      expect(b.model.checklist.length).toBeGreaterThan(1);
      const base = headline(analyze(b.model, { market: b.market, today: TODAY }));
      const down = headline(analyze(b.downside, { market: b.market, today: TODAY }));
      expect(base.verdict).not.toBe('none');
      expect(base.leveredIrr).toBeGreaterThan(down.leveredIrr);
      expect(b.market.competitors.length).toBeGreaterThan(2);
      expect(b.market.sales.length).toBeGreaterThan(0);
      expect(marketFigures(b.market, b.model, { today: TODAY }).metrics.rent_vs_market).not.toBeNull();
      for (const r of b.dates) expect(r.done).toBe(r.on < TODAY);
    }
  });

  it('reads as a range of answers, not five that all pass', () => {
    const verdicts = DEMOS.map((d) => { const b = buildDemo(d.kind, TODAY); return headline(analyze(b.model, { market: b.market, today: TODAY })).verdict; });
    expect(new Set(verdicts).size).toBeGreaterThan(1);
  });

  it('counts dates from the day it is added', () => {
    expect(dayFrom('2026-12-30', 5)).toBe('2027-01-04');
    expect(dayFrom('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('downside leaves the model it was given alone', () => {
    const b = buildDemo('acquisition', TODAY);
    const before = JSON.stringify(b.model);
    downside(b.model);
    expect(JSON.stringify(b.model)).toBe(before);
  });

  it('a conversion deal starts from the conversion starter', () => {
    expect(starterFor('conversion').key).toBe('conversion');
  });
});
