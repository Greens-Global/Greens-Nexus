import { describe, it, expect } from 'vitest';
import { buildTaskThread } from './threadModel';
import { taskSentence } from './taskSentence';

const c = (id, at, extra = {}) => ({ id, taskId: 't', authorId: 'a@x.com', body: `<p>${id}</p>`, createdAt: at, ...extra });
const ev = (id, at, extra = {}) => ({ id, type: 'priority_changed', actorId: 'a@x.com', detail: 'set the priority', at, ...extra });

describe('buildTaskThread', () => {
  const now = Date.parse('2026-12-10T18:00:00Z');
  it('puts comments and changes in one time order with day lines, pinned first', () => {
    const { pinned, rows } = buildTaskThread({
      comments: [c('c2', '2026-12-09T10:00:00Z'), c('p', '2026-12-01T10:00:00Z', { pinned: true }), c('c1', '2026-12-08T10:00:00Z')],
      activity: [ev('a1', '2026-12-08T11:00:00Z'), ev('said', '2026-12-09T10:00:00Z', { type: 'commented' })],
      now,
    });
    expect(pinned.map((t) => t.root.id)).toEqual(['p']);
    expect(rows.filter((r) => r.kind !== 'day').map((r) => r.id)).toEqual(['c:c1', 'a:a1', 'c:c2']);
    expect(rows.filter((r) => r.kind === 'day')).toHaveLength(2);
  });
  it('Comments shows comments only; Field Changes shows each recorded change', () => {
    const activity = [ev('a1', '2026-12-08T11:00:00Z', { type: 'field_changed', change: { field: 'priority', from: 'low', to: 'high' } })];
    const comments = [c('c1', '2026-12-08T10:00:00Z')];
    expect(buildTaskThread({ comments, activity, view: 'comments' }).rows.some((r) => r.kind === 'event')).toBe(false);
    const changes = buildTaskThread({ comments, activity, view: 'changes' }).rows.filter((r) => r.kind !== 'day');
    expect(changes.map((r) => r.id)).toEqual(['a:a1']);
    expect(changes[0].one).toEqual({ field: 'priority', from: 'low', to: 'high' });
  });
});

describe('taskSentence', () => {
  const base = { id: 't', assigneeIds: ['me@x.com'], status: 'not_started', priority: 'medium', projectId: 'p', completed: false };
  const opts = { myEmail: 'me@x.com', nameOf: (e) => ({ 'pri@x.com': 'Priya Shah' }[e] || e), projectName: () => 'Rocklin Expansion', today: '2026-12-10' };
  it('says who has it, when and how urgent, in words - the project is on the line above', () => {
    expect(taskSentence({ ...base, dueOn: '2026-12-10', priority: 'urgent' }, opts).text).toBe('You have this, due today, Urgent.');
    expect(taskSentence({ ...base, assigneeIds: ['pri@x.com'], dueOn: '2026-12-07', status: 'in_progress' },
      { ...opts, statusMeta: { in_progress: { label: 'In Progress' } }, sight: 'people' }).text)
      .toBe('Priya Shah has this, 3 days late (due 12/07/2026), In Progress, only the people on it and managers can see it.');
    expect(taskSentence({ ...base, assigneeIds: [], projectId: '' }, opts).text).toBe('Nobody has this yet, no due date.');
  });
  it('names the people and counts the days to a date this week', () => {
    expect(taskSentence({ ...base, assigneeIds: ['me@x.com', 'pri@x.com'], dueOn: '2026-12-12' }, opts).text).toBe('You and Priya have this, due in 2 days (12/12/2026).');
    expect(taskSentence({ ...base, assigneeIds: ['me@x.com', 'a@x.com', 'b@x.com'], dueOn: '2026-12-11' }, opts).text).toBe('You and 2 others have this, due tomorrow.');
    // A date that does not read is never "due in 0 days" (code review, 12/11/2026).
    expect(taskSentence({ ...base, dueOn: 'not-a-date' }, opts).text).not.toMatch(/due in 0 days/);
    expect(taskSentence({ ...base, assigneeIds: ['a@x.com', 'b@x.com'], dueOn: '2026-12-30' }, opts).text).toBe('2 people have this, due 12/30/2026.');
  });
  it('marks late words for red', () => {
    const { parts } = taskSentence({ ...base, dueOn: '2026-12-01' }, opts);
    expect(parts[1]).toEqual({ text: '9 days late (due 12/01/2026)', tone: 'late' });
  });
});
