import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _setIdentity, identityKey } from '../../lib/offline/identity';
import { keepReport, keptReport } from './reportKeep';

const keep = (k, r) => keepReport(k, r, identityKey());
beforeEach(() => { _setIdentity({ email: 'ana@example.com' }); });
afterEach(() => { vi.useRealTimers(); _setIdentity(undefined); });

describe('reports kept in this tab', () => {
  it('hands back the report it was given', () => {
    keep('pnl', { rows: [1] });
    expect(keptReport('pnl')).toEqual({ rows: [1] });
    expect(keptReport('other')).toBeNull();
  });
  it('never shows one person or Act As session what another read', () => {
    keep('pnl', { rows: [1] });
    _setIdentity({ email: 'ana@example.com', actAs: 's1' });
    expect(keptReport('pnl')).toBeNull();
    _setIdentity({ email: 'ana@example.com' });
    expect(keptReport('pnl')).toBeNull();
  });
  it('drops an answer that lands after the person changed', () => {
    const who = identityKey();
    _setIdentity({ email: 'bo@example.com' });
    keepReport('pnl', { rows: [1] }, who);
    expect(keptReport('pnl')).toBeNull();
  });
  it('keeps nothing with nobody signed in, nor past 30 minutes', () => {
    vi.useFakeTimers();
    keep('pnl', { rows: [1] });
    vi.advanceTimersByTime(31 * 60 * 1000);
    expect(keptReport('pnl')).toBeNull();
    _setIdentity(null);
    keep('pnl', { rows: [1] });
    expect(keptReport('pnl')).toBeNull();
  });
});
