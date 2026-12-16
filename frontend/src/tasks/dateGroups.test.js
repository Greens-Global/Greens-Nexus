import { describe, it, expect, vi, afterEach } from 'vitest';
import { groupTasks, groupAddDefaults, dueWords } from './lib';

// Date groups named for what is in them, and due dates as words (12/10/2026).
describe('date groups', () => {
  afterEach(() => vi.useRealTimers());
  const at = (iso) => { vi.useFakeTimers(); vi.setSystemTime(new Date(`${iso}T12:00:00`)); };
  const t = (id, dueOn, extra = {}) => ({ id, title: id, dueOn, ...extra });

  it('keeps overdue work out of Do Today, leads with Overdue and ends with No Due Date', () => {
    at('2026-12-10');
    const g = groupTasks([t('late', '2026-12-03'), t('now', '2026-12-10'), t('soon', '2026-12-11'), t('far', '2027-01-20'), t('none', '')], 'date');
    expect(g.map((x) => [x.label, x.tasks.map((y) => y.id)])).toEqual([
      ['Overdue', ['late']],
      ['Do Today', ['now']],
      ['Do in the Next 7 Days', ['soon']],
      ['Do Later', ['far']],
      ['No Due Date', ['none']],
    ]);
  });

  it('shows Overdue only when there is some, and a done task is never late', () => {
    at('2026-12-10');
    const g = groupTasks([t('done', '2026-12-01', { completed: true })], 'date');
    expect(g.map((x) => x.key)).toEqual(['today', 'week', 'later', 'recent']);
    expect(g.find((x) => x.key === 'today').tasks.map((x) => x.id)).toEqual(['done']);
  });

  it('dates a task added under Overdue today, never in the past', () => {
    at('2026-12-10');
    expect(groupAddDefaults('date', 'overdue')).toEqual({ dueOn: '2026-12-10' });
  });

  it('reads Today and Tomorrow, otherwise the US date', () => {
    at('2026-12-10');
    expect(dueWords('2026-12-10')).toBe('Today');
    expect(dueWords('2026-12-11')).toBe('Tomorrow');
    expect(dueWords('2026-12-16')).toBe('12/16/2026');
    expect(dueWords('')).toBe('');
  });
});
