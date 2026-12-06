import { describe, it, expect } from 'vitest';
import { settleEach, refusalText, pickedAmong, togglePick, toggleAll } from './bulkRows';

describe('bulkRows', () => {
  it('keeps going past a refusal and names the refused row', async () => {
    const rows = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }];
    const { done, failed } = await settleEach(rows, (r) => (r.id === 'b' ? Promise.reject(new Error('In use')) : Promise.resolve()));
    expect(done.map((r) => r.id)).toEqual(['a', 'c']);
    expect(refusalText(failed, (r) => r.name)).toBe('B: In use');
  });

  it('acts only on picked rows still on screen', () => {
    expect(pickedAmong([{ id: 'a' }, { id: 'b' }], new Set(['b', 'gone']))).toEqual([{ id: 'b' }]);
  });

  it('toggles one row, and the header box picks or clears every row on screen', () => {
    expect([...togglePick(new Set(['a']), 'a')]).toEqual([]);
    const rows = [{ id: 'a' }, { id: 'b' }];
    expect([...toggleAll(new Set(['x']), rows)].sort()).toEqual(['a', 'b', 'x']);
    expect([...toggleAll(new Set(['a', 'b', 'x']), rows)]).toEqual(['x']);
  });
});
