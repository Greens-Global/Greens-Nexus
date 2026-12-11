import { describe, it, expect } from 'vitest';
import { recentSince, handoffRows, handoffState, movedOn, dayHeading } from './recentlyAssigned';

const BEN = 'ben@greensglobal.com';
const ANA = 'ana@greensglobal.com';
const names = { [BEN]: 'Ben Cho', [ANA]: 'Ana Ruiz' };
const nameOf = (e) => names[e] || e;

describe('recentSince', () => {
  it('reaches back two working days, skipping the weekend', () => {
    const at = (s) => { const d = recentSince(new Date(s)); return [d.getDay(), d.getHours()]; };
    expect(at('2026-12-09T15:00:00')).toEqual([1, 0]);   // Wednesday -> Monday midnight
    expect(at('2026-12-07T09:00:00')).toEqual([4, 0]);   // Monday -> Thursday
    expect(at('2026-12-08T09:00:00')).toEqual([5, 0]);   // Tuesday -> Friday
  });
});

describe('handoffRows', () => {
  it('joins the tasks in hand, newest first, and drops what is not there', () => {
    const tasks = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
    const rows = handoffRows([
      { taskId: 'a', at: '2026-12-09T10:00:00Z', to: [BEN] },
      { taskId: 'gone', at: '2026-12-10T10:00:00Z', to: [BEN] },
      { taskId: 'b', at: '2026-12-10T09:00:00Z', to: [ANA] },
      { taskId: 'a', at: 'not a time', to: [BEN] },
    ], tasks);
    expect(rows.map((r) => r.task.id)).toEqual(['b', 'a']);
  });
});

describe('handoffState', () => {
  const row = (task, extra) => ({ task: { id: 't', status: 'not_started', ...task }, to: [BEN], ...extra });
  const ctx = { nameOf, statusLabel: (s) => ({ in_progress: 'In Progress' }[s] || s) };
  it('says Done, the status, who updated it, or No word yet', () => {
    expect(handoffState(row({ completed: true }), ctx)).toEqual({ text: 'Done', tone: 'done' });
    expect(handoffState(row({ status: 'in_progress' }), ctx)).toEqual({ text: 'In Progress', tone: 'moving' });
    expect(handoffState(row({}, { heardAt: '2026-12-10T10:00:00Z', heardBy: BEN }), ctx)).toEqual({ text: 'Updated by Ben', tone: 'moving' });
    expect(handoffState(row({}), ctx)).toEqual({ text: 'No word yet', tone: 'quiet' });
  });
});

describe('movedOn', () => {
  it('names who has it only when nobody I handed it to is still on it', () => {
    expect(movedOn({ task: { assigneeIds: [BEN] }, to: [BEN] }, nameOf)).toBe('');
    expect(movedOn({ task: { assigneeIds: [ANA, BEN] }, to: [BEN] }, nameOf)).toBe('');
    expect(movedOn({ task: { assigneeIds: [ANA] }, to: [BEN] }, nameOf)).toBe('Now with Ana Ruiz');
    expect(movedOn({ task: { assigneeIds: [] }, to: [BEN] }, nameOf)).toBe('');
  });
});

describe('dayHeading', () => {
  it('is Today, Yesterday or the day', () => {
    const now = new Date('2026-12-10T12:00:00');
    expect(dayHeading('2026-12-10', now)).toBe('Today');
    expect(dayHeading('2026-12-09', now)).toBe('Yesterday');
    expect(dayHeading('2026-12-08', now, () => 'Tuesday, December 8th')).toBe('Tuesday, December 8th');
  });
});
