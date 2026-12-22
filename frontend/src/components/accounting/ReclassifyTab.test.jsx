import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Reclassify Transactions (Neil, 12/18/2026): an account's lines, ticked
// together, staged in one batch and pushed through AMA's own preview and push
// a turn at a time; the history keeps every batch.

const line = (id, over = {}) => ({
  id, entryId: `e-${id}`, entryNo: `IA-${id}`, date: '2026-03-04', journal: 'IA', accountNo: '63203', accountTitle: 'Fuel', vendor: 'Circle K',
  vendorId: 'V1', customer: '', description: 'Circle K #2211', memo: '', entity: '56001', entityName: 'MCD Services', department: '4500', departmentName: 'Field',
  amount: 61.2, ...over,
});

const held = vi.hoisted(() => []);
vi.mock('../../ui/dialog', () => ({ dialog: {
  confirm: vi.fn(async (msg, o = {}) => { held.push({ msg, hold: !!o.hold }); if (o.onConfirm) await o.onConfirm(); return true; }),
  alert: vi.fn(async () => {}), undo: vi.fn() } }));
vi.mock('../../api', () => ({
  api: {
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '56001', name: 'MCD Services' }] })),
    getReclassifyAccounts: vi.fn(),
    getReclassifyLines: vi.fn(),
    stageReclassify: vi.fn(),
    getReclassifyHistory: vi.fn(),
    getReclassifyLinesNow: vi.fn(),
    undoReclassify: vi.fn(),
    previewAskPush: vi.fn(),
    pushAskBatch: vi.fn(),
    getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '63203', title: 'Fuel' }, { code: '63301', title: 'Car Rental' }] })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
  },
}));

import { api } from '../../api';
import ReclassifyTab, { changeWords, periodDates } from './ReclassifyTab';

beforeEach(() => {
  vi.clearAllMocks();
  held.length = 0;
  api.getReclassifyAccounts.mockResolvedValue({ accounts: [{ accountNo: '63203', title: 'Fuel', total: 72190.56 }, { accountNo: '63301', title: 'Car Rental', total: 900 }],
    mayPush: true, pushLimit: 2, maxLines: 200, live: true });
  api.getReclassifyLines.mockResolvedValue({ total: 3, lines: [line('L1'), line('L2'), line('L3', { vendor: 'Hertz', description: 'Hertz rental' })] });
});

describe('periodDates', () => {
  const today = new Date(2026, 11, 22);
  it('opens on this year; months and custom', () => {
    expect(periodDates('year', {}, today)).toEqual(['2026-01-01', '2026-12-31']);
    expect(periodDates('current', {}, today)).toEqual(['2026-12-01', '2026-12-31']);
    expect(periodDates('previous', {}, today)).toEqual(['2026-11-01', '2026-11-30']);
    expect(periodDates('custom', { from: '2026-02-01', to: '2026-02-28' }, today)).toEqual(['2026-02-01', '2026-02-28']);
  });
  it('says the change in words', () => {
    expect(changeWords({ account: { id: '63301', name: 'Car Rental' }, department: { id: '4500', name: '' } })).toBe('account 63301 Car Rental, department 4500');
  });
});

describe('ReclassifyTab', () => {
  it('lists the accounts, opens one and ticks lines', async () => {
    render(<ReclassifyTab />);
    fireEvent.click(await screen.findByRole('button', { name: /63203\s*Fuel/ }));
    await screen.findByText('IA-L1');
    expect(api.getReclassifyLines).toHaveBeenCalledWith(expect.objectContaining({ account: '63203', from: expect.stringMatching(/-01-01$/) }));
    fireEvent.click(screen.getByLabelText('Select All Shown'));
    const bar = screen.getByRole('region', { name: 'Change the picked lines' });
    expect(within(bar).getByText(/3 lines picked/)).toBeTruthy();
    // Nothing to change yet: Preview Change waits for a pick.
    expect(within(bar).getByRole('button', { name: 'Preview Change' }).disabled).toBe(true);
  });

  it('stages, previews and pushes in turns of the push limit', async () => {
    api.stageReclassify.mockResolvedValue({ batch: { id: 'b1', ref: 'B-1' }, reviewIds: ['r1', 'r2', 'r3'], pushLimit: 2 });
    api.previewAskPush.mockImplementation(async (ids) => ({ ok: true, previewId: `p-${ids.join('')}`, pushIds: ids, heldIds: [], entries: [], limit: 2 }));
    api.pushAskBatch.mockImplementation(async (pid, ids) => ({ results: ids.map((id) => ({ id, outcome: 'edited' })) }));
    render(<ReclassifyTab />);
    fireEvent.click(await screen.findByRole('button', { name: /63203\s*Fuel/ }));
    await screen.findByText('IA-L1');
    fireEvent.click(screen.getByLabelText('Select All Shown'));
    const bar = screen.getByRole('region', { name: 'Change the picked lines' });
    fireEvent.focus(within(bar).getByLabelText(/account/i, { selector: 'input' }));
    fireEvent.change(within(bar).getByLabelText(/account/i, { selector: 'input' }), { target: { value: '63301' } });
    fireEvent.click(await within(bar).findByRole('option', { name: /Car Rental/ }));
    fireEvent.click(within(bar).getByRole('button', { name: 'Preview Change' }));
    await waitFor(() => expect(api.stageReclassify).toHaveBeenCalled());
    const sent = api.stageReclassify.mock.calls[0][0];
    expect(sent.lines.map((x) => x.id)).toEqual(['L1', 'L2', 'L3']);
    expect(sent.to.account).toBe('63301');
    const sheet = await screen.findByRole('dialog', { name: 'Reclassify Preview' });
    await waitFor(() => expect(api.previewAskPush).toHaveBeenCalledWith(['r1', 'r2']));
    fireEvent.click(await within(sheet).findByRole('button', { name: /Push To Intacct \(2\)/ }));
    await waitFor(() => expect(api.pushAskBatch).toHaveBeenCalledWith('p-r1r2', ['r1', 'r2']));
    expect(held[0].hold).toBe(true);
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Preview the Next 1' }));
    await waitFor(() => expect(api.previewAskPush).toHaveBeenLastCalledWith(['r3']));
  });

  it('opens the history with its batches', async () => {
    api.getReclassifyHistory.mockResolvedValue({ mayPush: true, pushLimit: 2, batches: [{
      id: 'b1', ref: 'B-1', by: 'Urmi P', at: '2026-12-22T18:00:00Z', change: '63203 Fuel: account 63301 Car Rental', count: 2, total: 122.4,
      state: 'Pushed - confirmed in Intacct', counts: { pushed: 2 }, waitingIds: [], undoOf: '', undoneBy: null,
      lines: [{ entryNo: 'IA-L1', vendor: 'Circle K', amount: 61.2 }, { entryNo: 'IA-L2', vendor: 'Circle K', amount: 61.2 }] }] });
    render(<ReclassifyTab />);
    fireEvent.click(screen.getByRole('button', { name: /Reclassify History/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Reclassify History' });
    expect(await within(sheet).findByText('Pushed - confirmed in Intacct')).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: /Edit & Push Again/ })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: /Undo/ })).toBeTruthy();
  });
});
