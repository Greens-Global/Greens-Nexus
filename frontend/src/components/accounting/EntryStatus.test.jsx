import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({}));
vi.mock('../../api', () => ({ api }));
const { default: EntryStatus, useEntryStatus } = await import('./EntryStatus');
const st = (more = {}) => ({ known: true, lines: {}, count: 2, charge: null, period: { state: 'open', text: '' }, ...more });
const says = () => screen.getByTestId('entry-status').textContent;
afterEach(cleanup);

describe('reconciled and closed, in words (Neil, 12/24/2026)', () => {
  it('says each state plainly', () => {
    const { rerender } = render(<EntryStatus st={st()} />);
    expect(says()).toBe('Open PeriodNot Reconciled');
    rerender(<EntryStatus st={st({ period: { state: 'closed', text: 'The books for entity 15000 are closed before 12/01/2026.' }, lines: { 9: { kind: 'reconciled', on: '2026-11-30', text: 'x' } } })} numbers={{ 9: 2 }} />);
    expect(says()).toContain('Closed Period. The books for entity 15000 are closed before 12/01/2026.');
    expect(says()).toContain('Reconciled. Line 2 was reconciled in Intacct on 11/30/2026.');
    rerender(<EntryStatus st={st({ charge: { state: 'Posted', reconciled: true, on: '' } })} />);
    expect(says()).toContain('The card statement was reconciled');
  });
  it('never says open, or not reconciled, when Intacct did not answer', () => {
    render(<EntryStatus st={st({ known: false, period: { state: 'unknown', text: 'Intacct did not say whether this period is closed.' } })} />);
    expect(says()).toContain('Period Not Known.');
    expect(says()).toContain('Reconciled Not Known.');
    expect(says()).not.toMatch(/Open Period|Not Reconciled/);
  });
  it('asks Intacct once for a real entry, and says so when it fails', async () => {
    api.entryStatus = vi.fn(async () => { throw new Error('x'); });
    const Probe = () => <EntryStatus {...useEntryStatus({ entryId: '0b7e7c7e-0000-4000-8000-000000000001', entryNo: 'IA-1' })} />;
    render(<Probe />);
    expect(screen.getByText('Asking Intacct if it is reconciled or closed.')).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/did not say if this entry is reconciled or closed/)).toBeTruthy());
    expect(api.entryStatus).toHaveBeenCalledTimes(1);
  });
});
