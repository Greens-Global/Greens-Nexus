import { describe, expect, it } from 'vitest';
import { tidyWidths, WIDTHS_TIDY } from './prefs';

describe('tidyWidths (the one-time clean-up of saved widths, 12/16/2026)', () => {
  it('takes out every width over 480 px and keeps the rest', () => {
    const out = tidyWidths({
      density: 'compact',
      colWidths: { 'report:tb': { label: 726, balance: 316 } },
      tableViews: {
        'ama-questions': {
          reset: '2026-12-14',
          draft: { sort: { col: 'date', dir: 'desc' }, widths: { description: 1200, otherSide: 705, vendor: 259 } },
          list: [{ id: 'a', name: 'Mine', state: { widths: { memo: 600, date: 110 } } }],
        },
      },
    });
    expect(out.widthsTidied).toBe(WIDTHS_TIDY);
    expect(out.density).toBe('compact');
    expect(out.colWidths['report:tb']).toEqual({ balance: 316 });
    expect(out.tableViews['ama-questions'].draft.widths).toEqual({ vendor: 259 });
    expect(out.tableViews['ama-questions'].draft.sort).toEqual({ col: 'date', dir: 'desc' });
    expect(out.tableViews['ama-questions'].reset).toBe('2026-12-14');
    expect(out.tableViews['ama-questions'].list[0]).toEqual({ id: 'a', name: 'Mine', state: { widths: { date: 110 } } });
  });

  it('leaves a layout with nothing too wide as it is, only stamped', () => {
    const tv = { t: { draft: { widths: { a: 200 } } } };
    const out = tidyWidths({ tableViews: tv });
    expect(out.tableViews.t.draft).toBe(tv.t.draft);
    expect(tidyWidths({})).toEqual({ widthsTidied: WIDTHS_TIDY });
  });
});
