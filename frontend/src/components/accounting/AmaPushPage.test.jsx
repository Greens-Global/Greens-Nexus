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
    startAskPush: vi.fn(),
    getAskPushJobs: vi.fn(async () => ({ jobs: [] })),
    seenAskPushJob: vi.fn(async () => ({})),
    markAskChecked: vi.fn(),
    getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '61000', title: 'Repairs' }, { code: '40100', title: 'Rental Income' }] })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
  },
}));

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
import AmaPushPage, { entityFamily, heldReasons } from './AmaPushPage';

const historyRow = (over = {}) => ({
  id: 'log-1', at: '2026-12-21T17:30:00Z', day: '2026-12-21', by: 'charmi@x.com', byName: 'Charmi Desai', entryKey: '5001', entryNo: '1294340',
  mode: 'live', outcome: 'edited', group: 'pushed', error: '', reviewIds: ['rv-1'], entity: '15000', description: 'DDA Withdrawal', date: '2026-09-30',
  lines: [{ reviewId: 'rv-1', lineNo: '1', amount: 3000, changes: [{ kind: 'account', label: 'Account', before: '63501', beforeName: 'Ask My Accountant', after: '61000', afterName: 'Repairs' }] }],
  isUndo: false, undo: null, mayUndo: true, whyNotUndo: '', mayEdit: true, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  api.getAskPushJobs.mockImplementation(async () => ({ jobs: [] }));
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
    expect(screen.getByText(/Up to 2 changes a push/)).toBeTruthy();
    expect(screen.getByText(/3 changes waiting/)).toBeTruthy();
  });

  it('Select All ticks no more than one push takes, and ONE press reads, checks and pushes', async () => {
    pushEnds({ results: [{ key: '5001', entryNo: 'IA-rv-1', outcome: 'edited', error: '' },
      { key: '5002', entryNo: 'IA-rv-2', outcome: 'held', error: 'The entry is in a closed period.' }],
    reviews: [{ id: 'rv-1', status: 'Pushed' }, { id: 'rv-2', status: 'Awaiting Bookkeeper' }] });
    render(<AmaPushPage />);
    await screen.findByText('IA-rv-1');
    fireEvent.click(screen.getByLabelText('Select All - up to 2'));
    expect(screen.getByLabelText('Pick entry IA-rv-1').checked).toBe(true);
    expect(screen.getByLabelText('Pick entry IA-rv-2').checked).toBe(true);
    expect(screen.getByLabelText('Pick entry IA-rv-3').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Preview Change' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Push To Intacct \(2\)/ }));
    await waitFor(() => expect(api.startAskPush).toHaveBeenCalledWith({ ids: ['rv-1', 'rv-2'] }));
    expect(held[0].hold).toBe(true);
    expect(await screen.findByText(/Held - nothing was sent\. The entry is in a closed period/)).toBeTruthy();
  });

  it('sends a big push in one press', async () => {
    const rows = Array.from({ length: 23 }, (_, i) => ready(`rv-${i}`));
    api.getAskPushReady.mockResolvedValue({ mayPush: true, limit: 200, live: true, rows });
    pushEnds((ids) => ({ results: ids.map((id) => ({ key: id, entryNo: id, outcome: 'edited', error: '' })), reviews: [] }));
    render(<AmaPushPage />);
    await screen.findByText('IA-rv-1');
    fireEvent.click(screen.getByLabelText('Select All - up to 200'));
    fireEvent.click(screen.getByRole('button', { name: /Push To Intacct \(23\)/ }));
    await waitFor(() => expect(api.startAskPush).toHaveBeenCalledTimes(1));
    expect(api.startAskPush.mock.calls[0][0].ids.length).toBe(23);
    expect(await screen.findByText(/23 of 23 entries went through/)).toBeTruthy();
  });

  it('answers the press at once: the line reads Pushing, the rest can be ticked, and Pushed waits for Intacct', async () => {
    let state = 'queued';
    const job = () => ({ id: 'j1', state, total: 1, done: state === 'done' ? 1 : 0, reviewIds: ['rv-1'], doneIds: state === 'done' ? ['rv-1'] : [], results: state === 'done' ? [{ key: '1', entryNo: 'IA-rv-1', outcome: 'failed', error: 'Department is required' }] : [], reviews: [] });
    api.startAskPush.mockImplementation(async () => ({ job: job() }));
    api.getAskPushJobs.mockImplementation(async () => ({ jobs: api.startAskPush.mock.calls.length ? [job()] : [] }));
    render(<AmaPushPage />);
    fireEvent.click(await screen.findByLabelText('Pick entry IA-rv-1'));
    fireEvent.click(screen.getByRole('button', { name: /Push To Intacct \(1\)/ }));
    expect(await screen.findByText('Pushing to Intacct')).toBeTruthy();
    expect(screen.getByText('Pushing 0 of 1 line.')).toBeTruthy();
    expect(screen.getByLabelText('Pick entry IA-rv-1').disabled).toBe(true);
    expect(screen.queryByText(/Edited in Intacct/)).toBeNull();
    fireEvent.click(screen.getByLabelText('Pick entry IA-rv-2'));
    expect(screen.getByRole('button', { name: /Push To Intacct \(1\)/ }).disabled).toBe(false);
    state = 'done';
    expect(await screen.findByText(/Department is required/, {}, { timeout: 3000 })).toBeTruthy();
    // The line reads Pushing until the list has been read again after the answer.
    await waitFor(() => expect(screen.queryByText('Pushing to Intacct')).toBeNull());
    expect(api.seenAskPushJob).toHaveBeenCalledWith('j1');
  });

  it('picks up a push pressed earlier, and one the server refused says nothing was sent', async () => {
    api.getAskPushJobs.mockImplementation(async () => ({ jobs: [{ id: 'j0', state: 'running', total: 40, done: 12, reviewIds: ['rv-2'], doneIds: [], results: [] }] }));
    api.startAskPush.mockRejectedValue(new Error('This line is being pushed.'));
    render(<AmaPushPage />);
    expect(await screen.findByText('Pushing 12 of 40 lines.')).toBeTruthy();
    fireEvent.click(await screen.findByLabelText('Pick entry IA-rv-1'));
    fireEvent.click(screen.getByRole('button', { name: /Push To Intacct \(1\)/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Nothing was sent. This line is being pushed.');
    expect(screen.getByLabelText('Pick entry IA-rv-1').checked).toBe(true);
  });

  it('a change waiting on a check in Intacct is marked checked', async () => {
    api.getAskPushReady.mockResolvedValue({ mayPush: true, limit: 2, live: true, rows: [ready('rv-1', { status: 'Check In Intacct', pushError: 'new record numbers',
      pushHelp: { what: 'The change went through, but Intacct renumbered a line.', fix: 'Do not push it again.', raw: '', inIntacct: true } })] });
    api.markAskChecked.mockResolvedValue({});
    render(<AmaPushPage />);
    const done = await screen.findByRole('button', { name: 'Checked In Intacct' });
    expect(screen.getByLabelText('Pick entry IA-rv-1').disabled).toBe(true);       // already in Intacct: not for another push
    expect(screen.getByLabelText('Select All - up to 2').disabled).toBe(true);
    fireEvent.click(done);
    await waitFor(() => expect(api.markAskChecked).toHaveBeenCalledWith('rv-1'));
  });

  it('an error says what happened, how to fix it, and keeps Intacct\'s message behind a link', async () => {
    const raw = 'Intacct: Exchange Rate Type is not valid [Support ID: abc]';
    api.getAskPushReady.mockResolvedValue({ mayPush: true, limit: 2, live: true, rows: [ready('rv-1', { pushError: raw,
      pushHelp: { what: 'Intacct refused the exchange rate Nexus sent.', fix: 'Push again.', raw } })] });
    render(<AmaPushPage />);
    expect(await screen.findByText(/Intacct refused the exchange rate Nexus sent\./)).toBeTruthy();
    expect(screen.getByText('How to fix it:').parentElement.textContent).toBe('How to fix it: Push again.');
    expect(screen.queryByText(/Support ID/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "Intacct's Message" }));
    expect(screen.getByText(raw)).toBeTruthy();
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

describe('a parent entity', () => {
  it('takes in every entity under it, however deep, and no other', () => {
    const list = [{ code: '10000' }, { code: '10002', parent_code: '10001' }, { code: '10001', parent_code: '10000' }, { code: '10000-1' }, { code: '56000' }];
    expect([...entityFamily(list, '10000')].sort()).toEqual(['10000', '10000-1', '10001', '10002']);
    expect([...entityFamily(list, '10001')].sort()).toEqual(['10001', '10002']);
  });
});

describe('AmaPushPage - History', () => {
  it('shows the amount in its own column before Entity; several lines show the total and their own', async () => {
    const [ln] = historyRow().lines;
    api.getAskPushHistory.mockResolvedValue({ total: 2, rows: [historyRow(), historyRow({ id: 'log-2', lines: [ln, { ...ln, reviewId: 'rv-2', lineNo: '2', amount: -500 }] })], limitPerPush: 2, live: true, people: [] });
    render(<AmaPushPage initialView="history" />);
    await screen.findAllByText(/Repairs/);
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    const at = heads.indexOf('Amount');
    expect(heads[at + 1]).toBe('Entity');
    const cells = screen.getAllByRole('row').slice(1).map((r) => r.children[at].textContent);
    expect(cells).toEqual(['3,000.00', '2,500.00']);
    expect(screen.getByText('Line 1')).toBeTruthy();
    expect(screen.getByText('Line 2, (500.00)')).toBeTruthy();
  });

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

  it('an entry that was held says so in words', async () => {
    api.getAskPushHistory.mockResolvedValue({ total: 1, rows: [historyRow({ outcome: 'held', group: 'failed', error: 'The entry is in a closed period.', lines: [], mayUndo: false, mayEdit: false })], limitPerPush: 2, live: true, people: [] });
    render(<AmaPushPage initialView="history" />);
    expect(await screen.findByText('Held - Nothing Was Sent')).toBeTruthy();
    expect(screen.getByText('The entry is in a closed period.')).toBeTruthy();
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
    pushEnds({ results: [{ key: '1', entryNo: '1', outcome: 'edited', error: '' }], reviews: [] });
    render(<AmaPushPage initialView="history" />);
    fireEvent.click(await screen.findByRole('button', { name: /Push The Undo/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Push To Intacct' });
    fireEvent.click(within(sheet).getByRole('button', { name: /Push To Intacct \(1\)/ }));
    await waitFor(() => expect(api.startAskPush).toHaveBeenCalledWith({ ids: ['rv-9'] }));
  });

  it('Edit & Push Again stages the picked change, then pushes it', async () => {
    api.editAskPush.mockResolvedValue({ reviewIds: ['rv-7'], pushLimit: 2 });
    pushEnds({ results: [], reviews: [] });
    render(<AmaPushPage initialView="history" />);
    fireEvent.click(await screen.findByRole('button', { name: /Edit & Push Again/ }));
    const sheet = screen.getByRole('dialog', { name: 'Edit & Push Again' });
    const box = within(sheet).getByLabelText('Account');
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: '40100' } });
    fireEvent.click(await within(sheet).findByText('Rental Income'));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue To Push' }));
    await waitFor(() => expect(api.editAskPush).toHaveBeenCalledWith('log-1', { lines: [{ reviewId: 'rv-1', fields: {}, account: { id: '40100', name: 'Rental Income' } }] }));
    const push = await screen.findByRole('dialog', { name: 'Push To Intacct' });
    fireEvent.click(within(push).getByRole('button', { name: /Push To Intacct \(1\)/ }));
    await waitFor(() => expect(api.startAskPush).toHaveBeenCalledWith({ ids: ['rv-7'] }));
  });
});
