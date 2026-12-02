import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Accounting > PFS > Net Worth (Neil, 11/28/2026): each statement file as of
// its last kept statement, a locked file with no figure, and the family total
// across the marked files. Every figure is made up for the test.

vi.mock('../../api', () => ({ api: { getPfsNetWorth: vi.fn(), setPfsFamilyTotal: vi.fn(async () => ({ ok: true })) } }));

import { api } from '../../api';
import PfsNetWorth from './PfsNetWorth';
import { byHandWords, changeWords, familyWords, standsWords, usd } from './pfsNetWorthModel';

const LATEST = {
  asOf: '2026-09-30', keptAt: '2026-10-05T10:00:00+00:00', assets: 5700000, liabilities: 2100000, netWorth: 3600000,
  madeOf: [{ label: 'Bank Accounts', amount: 100000 }, { label: 'Real Estate (fair market value)', amount: 5600000 }],
  owed: [{ label: 'Real Estate Loans', amount: 2100000 }], byHand: { lines: 3, stale: 2, oldest: '2024-01-15' },
};
const JOINT = { id: 'p1', name: 'Asha and Ravi Greene', kind: 'joint', locked: false, inFamilyTotal: true, kept: 3, latest: LATEST,
  change: { since: '2026-06-30', netWorth: 600000, assets: 700000, liabilities: 100000 } };
const TRUST = { id: 'p2', name: 'Greene Family Trust', kind: 'trust', locked: true, inFamilyTotal: false, kept: null, latest: null, change: null };
const EMPTY = { id: 'p3', name: 'Ravi Greene', kind: 'individual', locked: false, inFamilyTotal: false, kept: 0, latest: null, change: null };
const FAMILY = { files: 1, ready: true, why: '', assets: 5700000, liabilities: 2100000, netWorth: 3600000, oldestAsOf: '2026-09-30', newestAsOf: '2026-09-30' };
const answer = (over = {}) => ({ files: [JOINT, TRUST, EMPTY], family: FAMILY, staleDays: 365, lockOn: true, ...over });

beforeEach(() => { vi.clearAllMocks(); api.getPfsNetWorth.mockResolvedValue(answer()); });

describe('the net worth words', () => {
  it('say where a file stands, how it moved and what is kept by hand', () => {
    expect(usd(-1250.5)).toBe('-$1,250.50');
    expect(standsWords(LATEST)).toBe('Net worth $3,600,000.00 as of 09/30/2026 - assets $5,700,000.00, owed $2,100,000.00.');
    expect(standsWords(null)).toBe('');
    expect(changeWords(JOINT.change)).toEqual({ text: 'Up $600,000.00 since 06/30/2026.', tone: 'up' });
    expect(changeWords({ since: '2026-06-30', netWorth: -25000 })).toEqual({ text: 'Down $25,000.00 since 06/30/2026.', tone: 'down' });
    expect(changeWords({ since: '2026-06-30', netWorth: 0 })).toEqual({ text: 'No change since 06/30/2026.', tone: 'flat' });
    expect(changeWords(null)).toBeNull();
    expect(byHandWords(LATEST.byHand)).toBe('3 values are kept by hand - 2 were last valued more than a year before the statement, or carry no date.');
    expect(byHandWords({ lines: 1, stale: 0 })).toBe('1 value is kept by hand, all valued within a year of the statement.');
    expect(byHandWords({ lines: 0, stale: 0 })).toBe('');
  });

  it('say the family total, or why there is none', () => {
    expect(familyWords(FAMILY)).toBe('Family net worth $3,600,000.00 - assets $5,700,000.00 less $2,100,000.00 owed, across 1 file as of 09/30/2026.');
    expect(familyWords({ ...FAMILY, files: 2, oldestAsOf: '2026-06-30' })).toMatch(/across 2 files as of 06\/30\/2026 to 09\/30\/2026\.$/);
    expect(familyWords({ files: 2, ready: false, why: 'Open Greene Family Trust to see the family total.' })).toBe('Open Greene Family Trust to see the family total.');
    expect(familyWords({ files: 0, ready: false, why: 'No file is marked for the family total.' })).toBe('');
  });
});

describe('the Net Worth sheet', () => {
  it('shows an open file in full, a locked one by name only, and a file with nothing kept', async () => {
    const onOpenFile = vi.fn();
    render(<PfsNetWorth canEdit onClose={() => {}} onOpenFile={onOpenFile} />);
    const joint = within(await screen.findByRole('region', { name: 'Asha and Ravi Greene' }));
    expect(joint.getByText('Net worth $3,600,000.00 as of 09/30/2026 - assets $5,700,000.00, owed $2,100,000.00.')).toBeTruthy();
    expect(joint.getByText('Up $600,000.00 since 06/30/2026.')).toBeTruthy();
    expect(joint.getByText(/3 values are kept by hand - 2 were last valued more than a year/)).toBeTruthy();
    expect(within(joint.getByRole('list', { name: 'Made Of' })).getAllByRole('listitem').map((r) => r.textContent))
      .toEqual(['Bank Accounts100,000.00', 'Real Estate (fair market value)5,600,000.00']);
    expect(within(joint.getByRole('list', { name: 'Owed' })).getAllByRole('listitem').map((r) => r.textContent)).toEqual(['Real Estate Loans2,100,000.00']);
    // A locked file: its name and a way in - no figure anywhere in it.
    const trust = screen.getByRole('region', { name: 'Greene Family Trust' });
    expect(trust.textContent).toBe('Greene Family TrustTrustIn the Family TotalLocked. Open this file to see its figures.Open');
    fireEvent.click(within(trust).getByRole('button', { name: 'Open Greene Family Trust' }));
    expect(onOpenFile).toHaveBeenCalledWith('p2');
    expect(within(screen.getByRole('region', { name: 'Ravi Greene' })).getByText(/No statement kept yet\./)).toBeTruthy();
    expect(document.querySelector('[data-worth-family]').textContent).toBe('Family net worth $3,600,000.00 - assets $5,700,000.00 less $2,100,000.00 owed, across 1 file as of 09/30/2026.');
  });

  it('an editor marks the files of the family total; a viewer has no box', async () => {
    const editor = render(<PfsNetWorth canEdit onClose={() => {}} />);
    const trust = within(await screen.findByRole('region', { name: 'Greene Family Trust' }));
    fireEvent.click(trust.getByLabelText('In the Family Total'));
    await waitFor(() => expect(api.setPfsFamilyTotal).toHaveBeenCalledWith(['p1', 'p2']));
    await waitFor(() => expect(api.getPfsNetWorth).toHaveBeenCalledTimes(2));          // read again after the save
    editor.unmount();
    render(<PfsNetWorth onClose={() => {}} />);
    await screen.findByRole('region', { name: 'Asha and Ravi Greene' });
    expect(screen.queryByLabelText('In the Family Total')).toBeNull();
  });

  it('says why there is no family total, and says a failed read', async () => {
    api.getPfsNetWorth.mockResolvedValueOnce(answer({ family: { files: 2, ready: false, why: 'Open Greene Family Trust to see the family total.', netWorth: null } }));
    const first = render(<PfsNetWorth canEdit onClose={() => {}} />);
    await screen.findByRole('region', { name: 'Asha and Ravi Greene' });
    expect(document.querySelector('[data-worth-family]').textContent).toBe('Open Greene Family Trust to see the family total.');
    first.unmount();
    api.getPfsNetWorth.mockRejectedValueOnce(new Error('Gateway timeout'));
    render(<PfsNetWorth onClose={() => {}} />);
    expect(await screen.findByText(/Gateway timeout/)).toBeTruthy();
  });
});
