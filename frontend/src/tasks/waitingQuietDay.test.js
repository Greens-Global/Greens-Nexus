import { describe, it, expect } from 'vitest';

// "No update since <day>" on Waiting On Others is the reader's own day, like
// the "today" it is compared with - never the UTC day the stamp was written in.
process.env.TZ = 'Asia/Kolkata';
const { waitingOnOthers } = await import('./lib');

const ME = 'me@greensglobal.com';
const t = (id, extra) => ({ id, title: id, createdBy: ME, assigneeIds: ['ben@greensglobal.com'], ...extra });

describe('waitingOnOthers, the day of the last update', () => {
  it('is the local day of the stamp', () => {
    // 3:00 AM on 12/10 in India is 9:30 PM on 12/09 in UTC.
    const rows = waitingOnOthers([t('a', { modifiedAt: '2026-12-09T21:30:00Z' })], ME, '2026-12-10');
    expect(rows[0].quietSince).toBe('2026-12-10');
  });

  it('falls back to the day the task was made, and to nothing when there is no stamp', () => {
    const rows = waitingOnOthers([
      t('a', { createdAt: '2026-12-01T21:30:00+00:00' }),
      t('b', {}),
      t('c', { modifiedAt: 'not a date' }),
    ], ME, '2026-12-10');
    expect(rows.map((r) => r.quietSince)).toEqual(['2026-12-02', '', '']);
  });
});
