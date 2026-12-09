import { describe, it, expect } from 'vitest';
import { EMPTY_FILTER, groupTasks, matchesFilter } from './lib';

// From Cubby (Sagar, 12/09/2026): on My Tasks the tasks that came in from
// Cubby are a section of their own, after the four date groups, and only
// when there are some. Anywhere else the date groups stay as they were.
describe('From Cubby section', () => {
  const list = [{ id: 'a', dueOn: '' }, { id: 'c', dueOn: '', cubbyTaskId: 'task_1' }];

  it('puts Cubby tasks in their own last group on My Tasks', () => {
    const g = groupTasks(list, 'date', { cubbySection: true });
    expect(g.map((x) => x.key)).toEqual(['recent', 'today', 'week', 'later', 'cubby']);
    expect(g[0].tasks.map((t) => t.id)).toEqual(['a']);
    expect(g[4]).toMatchObject({ label: 'From Cubby' });
    expect(g[4].tasks.map((t) => t.id)).toEqual(['c']);
  });

  it('adds no group when nothing came from Cubby, and none outside My Tasks', () => {
    expect(groupTasks([list[0]], 'date', { cubbySection: true })).toHaveLength(4);
    const g = groupTasks(list, 'date', {});
    expect(g).toHaveLength(4);
    expect(g[0].tasks).toHaveLength(2);
  });
});

describe('From Cubby filter', () => {
  it('keeps only the tasks that came in from Cubby when on', () => {
    const cubby = { id: 'c', status: 'not_started', cubbyTaskId: 'task_1' };
    const own = { id: 'a', status: 'not_started' };
    expect(matchesFilter(cubby, { ...EMPTY_FILTER, fromCubby: true })).toBe(true);
    expect(matchesFilter(own, { ...EMPTY_FILTER, fromCubby: true })).toBe(false);
    expect(matchesFilter(own, EMPTY_FILTER)).toBe(true);
  });
});
