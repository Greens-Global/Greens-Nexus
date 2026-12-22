import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Push Reclasses as its own page (Neil, 12/21/2026): the waiting changes with
// filters and Before -> After, AMA's own preview and push, and the history
// with Undo and Edit & Push Again.

const ready = (id, over = {}) => ({
  id, entryNo: `IA-${id}`, date: '2026-03-04', entityCode: '15000', description: `Circle K ${id}`, amount: 61.2, accountNo: '63501', accountTitle: 'Ask My Accountant',
  toAccount: '61000', toAccountTitle: 'Repairs', reclassRef: `R-0000000${id.slice(-1)}`, status: 'Awaiting Bookkeeper', proposedBy: 'priya@x.com', proposedByName: 'Priya Shah',
  proposedAt: '2026-12-21T18:00:00Z', blocked: '', pushError: '',
  changes: [{ label: 'Account', before: '63501 Ask My Accountant', after: '61000 Repairs' }], ...over,
});

const held = vi.hoisted(() => []);
vi.mock('../../ui/dialog', () => ({ dialog: {
  confirm: vi.fn(async (msg, o = {}) => { held.push({ msg, hold: !!o.hold }); if (o.onConfirm) await o.onConfirm(); return true; }),
  alert: vi.fn(async () => {}), undo: vi.fn() } }));
vi.mock('../../api', () => ({
  api: {
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Greens Escondido' }, { code: '56000', name: 'MCD Services' }] })),
    getAskPushReady: vi.fn(),
    getAskPushHistory: vi.fn(),
    undoAskPush: vi.fn(),
    editAskPush: vi.fn(),
    previewAskPush: vi.fn(),
    pushAskBatch: vi.fn(),
    getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '61000', title: 'Repairs' }, { code: '40100', title: 'Rental Income' }] })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
  },
}));

import { api } from '../../api';
import AmaPushPage, { heldReasons } from './AmaPushPage';

const historyRow = (over = {}) => ({
  id: 'log-1', at: '2026-12-21T17:30:00Z', day: '2026-12-21', by: 'charmi@x.com', byName: 'Charmi Desai', entryKey: '5001', entryNo: '1294340',
  mode: 'live', outcome: 'edited', group: 'pushed', error: '', reviewIds: ['rv-1'], entity: '15000', description: 'DDA Withdrawal', date: '2026-09-30',
  lines: [{ reviewId: 'rv-1', lineNo: '1', amount: 3000, changes: [{ kind: 'account', label: 'Account', before: '63501', beforeName: 'Ask My Accountant', after: '61000', afterName: 'Repairs' }] }],
  isUndo: false, undo: null, mayUndo: true, whyNotUndo: '', mayEdit: true, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  held.length = 0;
  window.history.replaceState(null, '', '/accounting/ama-push');
  api.getAskPushReady.mockResolvedValue({ mayPush: true, limit: 2, live: true, mode: 'edit_original', rows: [ready('rv-1'), ready('rv-2', { entityCode: '56000' }), ready('rv-3')] });
  api.getAskPushHistory.mockResolvedValue({ total: 1, offset: 0, limit: 100, rows: [historyRow()], limitPerPush: 2, live: true, people: [{ email: 'charmi@x.com', name: 'Charmi Desai' }] });
});

describe('heldReasons', () => {
  it('reads a held line\'s reasons from its own entry, never another line\'s', () => {
    const preview = { heldIds: ['a', 'b'], entries: [{ ids: ['a', 'b'], changes: [], problems: ['R-00000001: The line is on account 61000 now.', 'R-00000002: not mine', 'The entry is in a closed period.'] }] };
    expect(heldReasons(preview, { id: 'a', reclassRef: 'R-00000001' })).toEqual(['The line is on account 61000 now.', 'The entry is in a closed period.']);
    expect(heldReasons(preview, { id: 'b', reclassRef: 'R-00000009' })).toEqual(['The entry is in a closed period.']);
    expect(heldReasons({ heldIds: [], entries: [] }, { id: 'a' })).toEqual([]);
  });
});

describe('AmaPushPage - Ready', () => {
  it('lists each waiting change with Before -> After and the limit as a quiet line', async () => {
    render(<AmaPushPage />);
    expect(await screen.findByText('IA-rv-1')).toBeTruthy();
    expect(screen.getAllByText(/63501 Ask My Accountant/).length).toBe(3);
    expect(screen.getByText(/Up to 2 changes at a time/)).toBeTruthy();
    expect(screen.getByText(/3 changes waiting/)).toBeTruthy();
  });

  it('Select All ticks no more than one push takes, then previews and pushes through AMA\'s own routes', async () => {
    api.previewAskPush.mockResolvedValue({ previewId: 'pv-1', live: true, source: 'intacct', pushIds: ['rv-1'], heldIds: ['rv-2'],
      entries: [{ key: '5001', entryNo: 'IA-rv-1', ids: ['rv-1'], changes: [], problems: [], lineCount: 2 },
        { key: '5002', entryNo: 'IA-rv-2', ids: ['rv-2'], changes: [], problems: ['The entry is in a closed period.'], lineCount: 2 }] });
    api.pushAskBatch.mockResolvedValue({ results: [{ key: '5001', entryNo: 'IA-rv-1', outcome: 'edited' }], reviews: [] });
    render(<AmaPushPage />);
    await screen.findByText('IA-rv-1');
    fireEvent.click(screen.getByLabelText('Select All - up to 2'));
    expect(screen.getByLabelText('Pick entry IA-rv-1').checked).toBe(true);
    expect(screen.getByLabelText('Pick entry IA-rv-2').checked).toBe(true);
    expect(screen.getByLabelText('Pick entry IA-rv-3').disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Preview Change' }));
    await waitFor(() => expect(api.previewAskPush).toHaveBeenCalledWith(['rv-1', 'rv-2']));
    expect(await screen.findByText(/Held: The entry is in a closed period/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Push To Intacct \(1\)/ }));
    await waitFor(() => expect(api.pushAskBatch).toHaveBeenCalledWith('pv-1', ['rv-1']));
    expect(held[0].hold).toBe(true);
  });

  it('narrows to what the search box names', async () => {
    render(<AmaPushPage />);
    await screen.findByText('IA-rv-1');
    fireEvent.change(screen.getByLabelText('Find changes'), { target: { value: 'rv-3' } });
    await waitFor(() => expect(screen.queryByText('IA-rv-1')).toBeNull());
    expect(screen.getByText('IA-rv-3')).toBeTruthy();
  });

  it('tells someone who may not push', async () => {
    api.getAskPushReady.mockResolvedValue({ mayPush: false, limit: 2, rows: [] });
    render(<AmaPushPage />);
    expect(await screen.findByText(/Only a bookkeeper/)).toBeTruthy();
  });
});

describe('AmaPushPage - History', () => {
  it('shows when, who, what changed and the outcome in words', async () => {
    render(<AmaPushPage initialView="history" />);
    const cell = await screen.findByText('1294340');
    const row = cell.closest('tr');
    expect(within(row).getByText('Charmi Desai')).toBeTruthy();
    expect(within(row).getByText('Pushed')).toBeTruthy();
    expect(within(row).getByText(/12\/21\/2026/)).toBeTruthy();
    expect(within(row).getByText('61000 Repairs')).toBeTruthy();
    expect(within(row).getByRole('button', { name: /Edit & Push Again/ })).toBeTruthy();
  });

  it('switching to History writes it in the address', async () => {
    render(<AmaPushPage />);
    await screen.findByText('IA-rv-1');
    fireEvent.click(screen.getByRole('radio', { name: 'History' }));
    expect(window.location.search).toBe('?view=history');
    await waitFor(() => expect(api.getAskPushHistory).toHaveBeenCalled());
  });

  it('a waiting Undo is pushed from the history', async () => {
    api.getAskPushHistory.mockResolvedValue({ total: 1, rows: [historyRow({ mayUndo: false, undo: { state: 'waiting', ids: ['rv-9'], by: 'charmi@x.com', byName: 'Charmi Desai', at: '2026-12-21T18:00:00Z' } })], limitPerPush: 2, live: true, people: [] });
    api.previewAskPush.mockResolvedValue({ previewId: null, live: true, pushIds: [], heldIds: ['rv-9'], entries: [] });
    render(<AmaPushPage initialView="history" />);
    fireEvent.click(await screen.findByRole('button', { name: /Push The Undo/ }));
    await waitFor(() => expect(api.previewAskPush).toHaveBeenCalledWith(['rv-9']));
    expect(screen.getByText(/Undo waiting to be pushed/)).toBeTruthy();
  });

  it('Edit & Push Again stages the picked change, then previews it', async () => {
    api.editAskPush.mockResolvedValue({ reviewIds: ['rv-7'], pushLimit: 2 });
    api.previewAskPush.mockResolvedValue({ previewId: 'pv-2', live: true, pushIds: ['rv-7'], heldIds: [], entries: [] });
    render(<AmaPushPage initialView="history" />);
    fireEvent.click(await screen.findByRole('button', { name: /Edit & Push Again/ }));
    const sheet = screen.getByRole('dialog', { name: 'Edit & Push Again' });
    const box = within(sheet).getByLabelText('Account');
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: '40100' } });
    fireEvent.click(await within(sheet).findByText('Rental Income'));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Preview Change' }));
    await waitFor(() => expect(api.editAskPush).toHaveBeenCalledWith('log-1', { lines: [{ reviewId: 'rv-1', fields: {}, account: { id: '40100', name: 'Rental Income' } }] }));
    await waitFor(() => expect(api.previewAskPush).toHaveBeenCalledWith(['rv-7']));
  });
});
