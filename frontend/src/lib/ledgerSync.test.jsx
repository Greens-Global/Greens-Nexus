import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

// Refresh waits for Intacct (Neil, 12/29/2026).
vi.mock('../api', () => ({ api: { startLedgerSync: vi.fn(), getLedgerSync: vi.fn() }, withFreshReads: (fn) => fn() }));

import { api } from '../api';
import { clearLedgerSync, syncLedger } from './ledgerSync';
import { clearLedgerKeep, wantsNewer } from './ledgerKeep';
import LedgerSyncNote from '../components/accounting/LedgerSyncNote';
import { SyncButton } from '../components/accounting/reportControls';
import { isLedgerBehind } from '../components/accounting/dashboard/DashContext';

const says = (at, more = {}) => ({ lastSuccessAt: `2026-12-29T${at}:00Z`, lastSyncAt: `2026-12-29T${at}:00Z`, ok: true, running: false, auto: true, ...more });
const pass = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); clearLedgerKeep(); });
afterEach(async () => { await pass(300_000); clearLedgerSync(); vi.useRealTimers(); });

function Screen({ onSync, ...rest }) { return <><LedgerSyncNote /><SyncButton onSync={onSync} {...rest} /></>; }

describe('Refresh and Intacct', () => {
  it('one press reads the table, waits for the sync, and reads it again', async () => {
    api.startLedgerSync.mockResolvedValue(says('10:00', { started: true }));
    api.getLedgerSync.mockResolvedValue(says('10:00', { running: true }));
    const onSync = vi.fn();
    render(<Screen onSync={onSync} />);
    const btn = screen.getByRole('button', { name: 'Refresh' });
    fireEvent.click(btn);
    await pass(10_000);
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').textContent).toMatch(/^Syncing from Intacct/);
    fireEvent.click(btn);
    expect(api.startLedgerSync).toHaveBeenCalledTimes(1);
    api.getLedgerSync.mockResolvedValue(says('10:01'));
    await pass(3000);
    expect(onSync).toHaveBeenCalledTimes(2);
    expect(btn.getAttribute('aria-busy')).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/^Up to date with Intacct as of/);
    // The next report opened asks for the new figures too, not the server's last ones.
    expect(wantsNewer('/accounting/reports/pnl?from=2026-01-01')).toBe(true);
    expect(wantsNewer('/accounting/mre')).toBe(false);
  });

  it('a sync already under way may have read past the change: one more is asked for', async () => {
    api.startLedgerSync.mockResolvedValueOnce(says('10:00', { started: false, running: true })).mockResolvedValueOnce(says('10:01', { started: true }));
    api.getLedgerSync.mockResolvedValueOnce(says('10:01')).mockResolvedValueOnce(says('10:01', { running: true })).mockResolvedValue(says('10:02'));
    const done = vi.fn();
    syncLedger().then(done);
    await pass(6000);
    expect(done).not.toHaveBeenCalled();
    await pass(3000);
    expect(done).toHaveBeenCalledWith(true);
    expect(api.startLedgerSync).toHaveBeenCalledTimes(2);
  });

  it('a failure is said, with the time the figures are from, and nothing is read again', async () => {
    api.startLedgerSync.mockResolvedValue(says('10:00', { started: true }));
    api.getLedgerSync.mockRejectedValueOnce(new Error('blip')).mockResolvedValue({ ...says('10:00'), lastSyncAt: 'later', ok: false });
    const onSync = vi.fn();
    render(<Screen onSync={onSync} />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await pass(6000);
    expect(screen.getByRole('status').textContent).toMatch(/^Could not sync from Intacct\. These figures are from .+Try again/);
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('gives up waiting out loud, and says when syncing is off', async () => {
    api.startLedgerSync.mockResolvedValue(says('10:00', { started: true }));
    api.getLedgerSync.mockResolvedValue(says('10:00', { running: true }));
    render(<Screen onSync={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await pass(245_000);
    expect(screen.getByRole('status').textContent).toMatch(/taking longer than usual/);
    await pass(16_000);
    api.startLedgerSync.mockResolvedValue(says('10:00', { auto: false, started: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await pass(10);
    expect(screen.getByRole('status').textContent).toMatch(/switched off/);
  });

  it('a table with nothing from Intacct never starts a sync', async () => {
    const onSync = vi.fn();
    render(<Screen onSync={onSync} ledger={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await pass(10);
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(api.startLedgerSync).not.toHaveBeenCalled();
  });

  it('knows when the ledger is behind', () => {
    const now = Date.parse('2026-12-29T12:00:00Z');
    expect(isLedgerBehind({ last_success_at: '2026-12-29T11:30:00Z', last_sync_ok: true }, now)).toBe(false);
    expect(isLedgerBehind({ last_success_at: '2026-12-29T11:30:00Z', last_sync_ok: false }, now)).toBe(true);
    expect(isLedgerBehind({ last_success_at: '2026-12-29T10:00:00Z', last_sync_ok: true }, now)).toBe(true);
    expect(isLedgerBehind(undefined, now)).toBe(false);
  });
});
