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
    startAskPush: vi.fn(),
    getAskPushJobs: vi.fn(async () => ({ jobs: [] })),
    seenAskPushJob: vi.fn(async () => ({})),
    getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '63203', title: 'Fuel' }, { code: '63301', title: 'Car Rental' }] })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
  },
}));

vi.mock('./EntryDetail', () => ({ default: () => <div data-testid="entry-detail" /> }));

import { api } from '../../api';

/** A push as the server answers it: the job at once, the end when it is asked for. */
const pushEnds = (end) => {
  const jobs = [];
  api.startAskPush.mockImplementation(async ({ ids }) => {
    const e = typeof end === 'function' ? end(ids) : end;
    const job = { id: `job-${jobs.length + 1}`, state: 'queued', total: ids.length, done: 0, reviewIds: ids, doneIds: [], results: [], reviews: [] };
    jobs.push({ ...job, state: 'done', done: ids.length, doneIds: ids, reviews: [], ...e });
    return { job };
  });
  api.getAskPushJobs.mockImplementation(async () => ({ jobs }));
};
import ReclassifyTab, { changeWords, periodDates } from './ReclassifyTab';

beforeEach(() => {
  vi.clearAllMocks();
  api.getAskPushJobs.mockImplementation(async () => ({ jobs: [] }));
  held.length = 0;
  api.getReclassifyAccounts.mockResolvedValue({ accounts: [{ accountNo: '63203', title: 'Fuel', total: 72190.56 }, { accountNo: '63301', title: 'Car Rental', total: 900 }],
    mayPush: true, pushLimit: 200, maxLines: 200, live: true });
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
    expect(changeWords({ vendor: { id: 'V1', name: 'Acme' }, memo: 'Moved' })).toBe('vendor V1 Acme, memo "Moved"');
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
    expect(within(bar).getByText('3 selected of 3')).toBeTruthy();
    // Every field and the memo can change; nothing picked yet, so Push waits.
    for (const f of ['Account', 'Vendor', 'Customer', 'Location', 'Department', 'Employee', 'Project-Job', 'Item', 'Memo']) expect(within(bar).getByText(f)).toBeTruthy();
    expect(within(bar).getByRole('button', { name: /Push To Intacct \(3\)/ }).disabled).toBe(true);
    // The entry opens beside the list.
    fireEvent.click(screen.getByRole('button', { name: 'IA-L1' }));
    expect(await screen.findByTestId('entry-detail')).toBeTruthy();
  });

  it("shows a line's own memo, not the entry's title", async () => {
    // Urmi, 12/29/2026: IA-1311867 read "Amortization entry for period 4 ..." after its memo was pushed.
    api.getReclassifyLines.mockResolvedValue({ total: 2, lines: [
      line('L1', { description: 'Amortization entry for period 4', memo: '10/2026' }), line('L2', { description: 'Only a title' })] });
    render(<ReclassifyTab />);
    fireEvent.click(await screen.findByRole('button', { name: /63203\s*Fuel/ }));
    const cell = await screen.findByText('10/2026');
    expect(cell.getAttribute('title')).toBe('10/2026\nEntry: Amortization entry for period 4');
    expect(screen.queryByText('Amortization entry for period 4')).toBeNull();
    expect(screen.getByText('Only a title')).toBeTruthy();
  });

  it('ONE press stages the change with the memo and pushes every line, ten a call', async () => {
    api.stageReclassify.mockResolvedValue({ batch: { id: 'b1', ref: 'B-1' }, reviewIds: ['r1', 'r2', 'r3'] });
    pushEnds((ids) => ({ results: ids.map((id) => ({ key: id, entryNo: id, outcome: 'edited', error: '' })), reviews: [] }));
    render(<ReclassifyTab />);
    fireEvent.click(await screen.findByRole('button', { name: /63203\s*Fuel/ }));
    await screen.findByText('IA-L1');
    fireEvent.click(screen.getByLabelText('Select All Shown'));
    const bar = screen.getByRole('region', { name: 'Change the picked lines' });
    fireEvent.focus(within(bar).getByLabelText(/account/i, { selector: 'input' }));
    fireEvent.change(within(bar).getByLabelText(/account/i, { selector: 'input' }), { target: { value: '63301' } });
    fireEvent.click(await within(bar).findByRole('option', { name: /Car Rental/ }));
    fireEvent.change(within(bar).getByLabelText('Memo'), { target: { value: 'Moved to rentals' } });
    fireEvent.click(within(bar).getByRole('button', { name: /Push To Intacct \(3\)/ }));
    await waitFor(() => expect(api.stageReclassify).toHaveBeenCalled());
    expect(held[0].hold).toBe(true);
    const sent = api.stageReclassify.mock.calls[0][0];
    expect(sent.lines.map((x) => x.id)).toEqual(['L1', 'L2', 'L3']);
    expect(sent.to.account).toBe('63301');
    expect(sent.to.memo).toBe('Moved to rentals');
    await waitFor(() => expect(api.startAskPush).toHaveBeenCalledWith({ ids: ['r1', 'r2', 'r3'] }));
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
