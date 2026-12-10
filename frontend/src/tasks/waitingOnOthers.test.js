import { describe, it, expect } from 'vitest';
import { waitingOnOthers } from './lib';

const ME = 'me@greensglobal.com';
const t = (id, extra) => ({ id, title: id, createdBy: ME, assigneeIds: ['ben@greensglobal.com'], ...extra });

describe('waitingOnOthers', () => {
  it('lists open work I handed to someone else, late first', () => {
    const rows = waitingOnOthers([
      t('later', { dueOn: '2027-02-01' }),
      t('late', { dueOn: '2026-12-01', modifiedAt: '2026-12-02T10:00:00Z' }),
      t('soon', { dueOn: '2026-12-12' }),
      t('undated', { dueOn: '' }),
    ], ME, '2026-12-10');
    expect(rows.map((r) => [r.task.id, r.waitBucket])).toEqual([
      ['late', 'late'], ['soon', 'soon'], ['later', 'later'], ['undated', 'later'],
    ]);
    expect(rows[0].quietSince).toBe('2026-12-02');
  });

  it('leaves out my own, the unassigned, the done and other people\'s', () => {
    const rows = waitingOnOthers([
      t('mine', { assigneeIds: [ME] }),
      t('shared', { assigneeIds: [ME, 'ben@greensglobal.com'] }),
      t('nobody', { assigneeIds: [] }),
      t('done', { completed: true }),
      t('theirs', { createdBy: 'ana@greensglobal.com' }),
      t('owned', { createdBy: 'ana@greensglobal.com', ownerId: 'ME@greensglobal.com' }),
    ], ME, '2026-12-10');
    expect(rows.map((r) => r.task.id)).toEqual(['owned']);
  });
});
