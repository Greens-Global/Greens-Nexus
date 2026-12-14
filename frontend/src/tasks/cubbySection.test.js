import { describe, it, expect } from 'vitest';
import { EMPTY_FILTER, groupAddDefaults, groupTasks, matchesFilter } from './lib';

// From Cubby (Sagar, 12/09/2026; every task list, Neil, 12/14/2026): the open
// tasks that came in from Cubby are a section of their own, whatever the
// grouping, and only when there are some.
describe('From Cubby section', () => {
  const list = [{ id: 'a', dueOn: '' }, { id: 'c', dueOn: '', cubbyTaskId: 'task_1' }];

  it('puts Cubby tasks in their own last group on My Tasks', () => {
    const g = groupTasks(list, 'date', { cubbySection: true });
    expect(g.map((x) => x.key)).toEqual(['recent', 'today', 'week', 'later', 'cubby']);
    expect(g[0].tasks.map((t) => t.id)).toEqual(['a']);
    expect(g[4]).toMatchObject({ label: 'From Cubby' });
    expect(g[4].tasks.map((t) => t.id)).toEqual(['c']);
  });

  it('adds no group when nothing came from Cubby, and none on a list that does not ask for it', () => {
    expect(groupTasks([list[0]], 'date', { cubbySection: true })).toHaveLength(4);
    const g = groupTasks(list, 'date', {});
    expect(g).toHaveLength(4);
    expect(g[0].tasks).toHaveLength(2);
  });
});

describe('From Cubby section in a project', () => {
  const ctx = { cubbySection: true, statusMeta: { not_started: { label: 'Not Started' }, completed: { label: 'Completed' } }, statusOrder: ['not_started', 'completed'] };
  const list = [
    { id: 'a', status: 'not_started' }, { id: 'c', status: 'not_started', cubbyTaskId: 'task_1' },
    { id: 'd', status: 'completed', completed: true, cubbyTaskId: 'task_2' },
  ];
  const ids = (groups) => Object.fromEntries(groups.filter((g) => g.tasks.length).map((g) => [g.key, g.tasks.map((t) => t.id)]));

  it('stands before Completed by status, and finished Cubby tasks are Completed', () => {
    const g = groupTasks(list, 'status', ctx);
    expect(ids(g)).toEqual({ not_started: ['a'], cubby: ['c'], completed: ['d'] });
    expect(g.at(-1).key).toBe('completed');
  });

  it('leaves a task somebody filed in a Custom section there', () => {
    const filed = [...list, { id: 'f', status: 'not_started', cubbyTaskId: 'task_3', sectionId: 's1' }];
    const g = ids(groupTasks(filed, 'section', { ...ctx, sections: [{ id: 's1', name: 'Today' }] }));
    expect(g.s1).toEqual(['f']);
    expect(g.cubby).toEqual(['c']);
  });

  it('gives a new task nothing from the Cubby section', () => {
    expect(groupAddDefaults('status', 'cubby')).toEqual({});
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
