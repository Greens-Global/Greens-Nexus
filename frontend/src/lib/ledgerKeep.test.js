import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLedgerKeep, dropAhead, heard, keptReport, noteRead, openTab, readAhead, takeAhead } from './ledgerKeep';

const PNL = '/accounting/reports/pnl?from=2026-12-01&to=2026-12-29';
const ROLL = '/leasing/rent-roll?year=2026';

describe('ledgerKeep', () => {
  beforeEach(() => { clearLedgerKeep(); openTab(''); });

  it('shows a report again only while the books are the same', () => {
    heard(PNL, 'A', '{"n":1}', 1000);
    expect(keptReport(PNL, 2000)).toBe('{"n":1}');
    heard('/accounting/mre', 'B', '{}', 3000);
    expect(keptReport(PNL, 3001)).toBeUndefined();
  });

  it('asks again when the server has been silent for a minute, and never keeps without a version', () => {
    heard(PNL, 'A', '{"n":1}', 1000);
    expect(keptReport(PNL, 61_000)).toBeUndefined();
    clearLedgerKeep();
    heard(PNL, null, '{"n":1}', 1000);
    expect(keptReport(PNL, 1001)).toBeUndefined();
  });

  it('keeps ledger reports only, never what the team types', () => {
    heard('/accounting/mre', 'A', '{"n":1}', 1000);
    heard('/accounting/reports/budget?year=2026', 'A', '{"n":1}', 1000);
    expect(keptReport('/accounting/mre', 1001)).toBeUndefined();
    expect(keptReport('/accounting/reports/budget?year=2026', 1001)).toBeUndefined();
  });

  it('sends a tab\'s last reads when somebody points at it, once each', async () => {
    openTab('mri');
    noteRead(ROLL); noteRead('/accounting/search?q=x'); noteRead('/tasks'); noteRead('/accounting/compensation/pay');
    openTab('mre');
    const ask = vi.fn((p) => { noteRead(p); return Promise.resolve({ p }); });
    readAhead('mri', ask, 1000); readAhead('mri', ask, 1500);
    expect(ask.mock.calls).toEqual([[ROLL]]);
    await expect(takeAhead(ROLL, 2000)).resolves.toEqual({ p: ROLL });
    expect(takeAhead(ROLL, 2000)).toBeUndefined();
  });

  it('drops what was read ahead when it is old, failed, or something was saved', async () => {
    openTab('mri'); noteRead(ROLL); openTab('mre');
    const ok = () => Promise.resolve(1);
    readAhead('mri', ok, 1000);
    expect(takeAhead(ROLL, 31_001)).toBeUndefined();
    readAhead('mri', ok, 40_000); dropAhead();
    expect(takeAhead(ROLL, 40_001)).toBeUndefined();
    readAhead('mri', () => Promise.reject(new Error('down')), 50_000);
    await Promise.resolve(); await Promise.resolve();
    expect(takeAhead(ROLL, 50_001)).toBeUndefined();
  });
});
