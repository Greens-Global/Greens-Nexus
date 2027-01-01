import { describe, it, expect } from 'vitest';
import { placedPositions, drillFilters, EMPTY_FILTER } from './lib';

// Where a dropped task lands in a manually sorted list (01/01/2027): 1,432 of
// 2,241 open tasks share position 0, and a drop between two of them wrote 0
// again - the drag did nothing.
const list = (...pos) => pos.map((position, i) => ({ id: String(i), position }));
const apply = (ordered, at) => {
  const wrote = placedPositions(ordered, 'x', at);
  const pos = Object.fromEntries([...ordered.map((t) => [t.id, t.position ?? 0]), ...wrote.map((p) => [p.id, p.position])]);
  const want = [...ordered.slice(0, at).map((t) => t.id), 'x', ...ordered.slice(at).map((t) => t.id)];
  return { wrote, pos, want };
};
const strictly = ({ pos, want }, at) => pos[want[at - 1]] === undefined || pos[want[at - 1]] < pos.x;

describe('placedPositions', () => {
  it('writes the one row, halfway, when there is room', () => {
    expect(placedPositions(list(1, 2, 3), 'x', 1)).toEqual([{ id: 'x', position: 1.5 }]);
    expect(placedPositions(list(1, 2), 'x', 0)).toEqual([{ id: 'x', position: 0 }]);
    expect(placedPositions(list(1, 2), 'x', 2)).toEqual([{ id: 'x', position: 3 }]);
    expect(placedPositions([], 'x', 0)).toEqual([{ id: 'x', position: 0 }]);
  });

  it('keeps every row in the order shown, whatever is shared', () => {
    const now = 1767225600.123;
    const lists = [list(0, 0, 0, 0, 0), list(0, 0, 5, 5, 5, 9), list(-3, 0, 0, now, now), list(now, now + 1e-7, now + 2e-7), [{ id: '0' }, { id: '1', position: null }]];
    for (const l of lists) {
      for (let at = 0; at <= l.length; at += 1) {
        const r = apply(l, at);
        for (let i = 1; i < r.want.length; i += 1) expect(r.pos[r.want[i]]).toBeGreaterThanOrEqual(r.pos[r.want[i - 1]]);
        expect(strictly(r, at)).toBe(true);
        const next = r.want[at + 1];
        if (next !== undefined) expect(r.pos.x).toBeLessThan(r.pos[next]);
      }
    }
  });

  it('moves the shorter side of a run, never the whole list', () => {
    const many = list(...Array(300).fill(0), 7);
    expect(placedPositions(many, 'x', 10)).toHaveLength(11);
    expect(placedPositions(many, 'x', 295)).toHaveLength(6);
  });
});

describe('drillFilters', () => {
  it('a bar for somebody else on one person\'s tasks is what the two share', () => {
    const ana = { ...EMPTY_FILTER, assigneeIds: ['ana'] };
    expect(drillFilters(ana, { assigneeIds: ['bo'] })).toMatchObject({ assigneeIds: ['ana'], sharedWithIds: ['bo'] });
    expect(drillFilters(ana, { assigneeIds: ['ana'] })).toMatchObject({ assigneeIds: ['ana'], sharedWithIds: [] });
    expect(drillFilters(EMPTY_FILTER, { assigneeIds: ['bo'] })).toMatchObject({ assigneeIds: ['bo'], sharedWithIds: [] });
  });
});
