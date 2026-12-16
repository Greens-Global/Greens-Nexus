// "Does this list track time" is worked out in ONE pass over the tasks
// (12/16/2026). A list not tied to one project (Manage > Task List, a
// person's tasks, search results) asked the question per ROW, and each row
// that had no time on it scanned every task in the workspace for each of its
// projects - on every render. With nothing tracked (the usual case) that was
// rows x tasks: about 0.8 s a keystroke at 2,100 rows.
import { describe, it, expect } from 'vitest';
import { anyTaskTracksTime, taskTracksTime } from './lib';

const row = (id, projectId, extra = {}) => ({ id, projectId, projectIds: [], estimateHours: null, actualHours: null, ...extra });

describe('anyTaskTracksTime', () => {
  const projects = [
    { id: 'auto', timeTracking: '' }, { id: 'on', timeTracking: 'on' },
    { id: 'off', timeTracking: 'off' }, { id: 'quiet', timeTracking: '' },
  ];
  const all = [
    row('a1', 'auto', { estimateHours: 2 }), row('a2', 'auto'),
    row('o1', 'on'), row('f1', 'off', { actualHours: 1 }), row('f2', 'off'),
    row('q1', 'quiet'), row('q2', 'quiet'), row('none', ''), row('two', 'quiet', { projectIds: ['on'] }),
  ];
  const by = Object.fromEntries(all.map((t) => [t.id, t]));
  const cases = [['q1', 'q2', 'none'], ['a2'], ['o1'], ['f2'], ['f1'], ['two'], ['q1', 'a1'], []];

  it('answers exactly what asking row by row answered', () => {
    for (const ids of cases) {
      const rows = ids.map((id) => by[id]);
      expect(anyTaskTracksTime(rows, projects, all), ids.join(',')).toBe(rows.some((t) => taskTracksTime(t, projects, all)));
    }
  });

  it('reads the task list once, however many rows ask', () => {
    const tasks = Array.from({ length: 500 }, (_, i) => row(`t${i}`, 'quiet'));
    let reads = 0;
    const counted = new Proxy(tasks, { get: (t, k, r) => { if (k === Symbol.iterator || k === 'some') reads += 1; return Reflect.get(t, k, r); } });
    expect(anyTaskTracksTime(tasks.slice(0, 300), projects, counted)).toBe(false);
    expect(reads).toBe(1);
  });
});
