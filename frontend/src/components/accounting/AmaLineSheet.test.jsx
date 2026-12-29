import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

// Ask My Accountant's slide-out and the whole journal entry in it (Neil,
// 12/22/2026): every field with its original and its change, the entry
// editable where it stands, ONE set of changes for both, and a push that is
// still AMA's own.

const ME = 'book@example.com';
const E1 = '11111111-1111-4111-8111-111111111111';
const charge = (over = {}) => ({
  id: 'line:L1', kind: 'line', entityCode: '30001', entityName: 'Maple Family', entryId: E1, entryNo: 'IA-1304937', lineId: 'L1', accountNo: '63501', accountTitle: '? Ask My Accountant',
  date: '2026-12-01', debit: 100, credit: 0, amount: 100, description: 'Batch Summary Entry', memo: '', cardMemo: 'SP ACME FITNESS', vendor: 'V08909 Acme Fitness', department: '9500 Personal', departmentId: '9500',
  customer: '', employee: '', project: '', item: '', status: 'Open', askedBy: '', accountant: '', note: '', reclass: null,
  otherSide: { shown: [], all: [{ accountNo: '22201', accountTitle: 'Chase Card', amount: -150 }], error: '' }, ...over,
});
const led = (id, code, name, debit, credit, more = {}) => ({ id, gl_code: code, account_name: name, debit, credit, department: '9500', department_name: 'Personal', location: '30001', location_name: 'Maple Family', description: '', book_tag: 'actual_only', intacct_record_no: `r-${id}`, ...more });
const entry = () => ({
  entry: { id: E1, entry_no: 'IA-1304937', entry_date: '2026-12-01', posted_at: '2026-11-30', narration: 'Batch Summary Entry' },
  lines: [led('L1', '63501', '? Ask My Accountant', 100, 0), led('L2', '71100', 'General', 50, 0), led('L3', '22201', 'Chase Card', 0, 100), led('L4', '22201', 'Chase Card', 0, 50)],
  intacct: [{ record_no: 'r-L1', batch_no: '1304937', journal: 'GJ', vendor_id: 'V08909', vendor_name: 'Acme Fitness' }, { record_no: 'r-L2', vendor_id: 'V08906', vendor_name: 'One Quince' }],
});
const review = (over = {}) => ({ id: 'R1', lineId: 'L1', status: 'Awaiting Bookkeeper', readyToPush: true, toAccount: '', toAccountTitle: '', fields: {}, newMemo: '', proposedBy: ME, proposedByName: 'Bea K', proposedAt: '2026-12-02T15:00:00Z', ...over });

const held = vi.hoisted(() => []);
vi.mock('../PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../../ui/dialog', () => ({ dialog: {
  confirm: vi.fn(async (msg, o = {}) => { held.push({ msg, hold: !!o.hold }); if (o.onConfirm) await o.onConfirm(); return true; }), alert: vi.fn(async () => {}), undo: vi.fn() } }));
vi.mock('../../api', () => ({
  api: {
    getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '63501', title: '? Ask My Accountant' }, { code: '71100', title: 'General' }, { code: '71101', title: 'Activities' }] })),
    getAccountingDimensionValues: vi.fn(async (kind) => ({ values: kind === 'department' ? [{ code: '9500', name: 'Personal' }, { code: '4100', name: 'Real Estate' }] : [] })),
    getAccountingPartners: vi.fn(async () => ({ partners: [] })),
    getAccountingLocations: vi.fn(async () => ({ entities: [] })),
    getAccountingEntry: vi.fn(),
    getAskEntryChanges: vi.fn(),
    getAskSettings: vi.fn(async () => ({})),
    getAskThread: vi.fn(),
    proposeAskReclass: vi.fn(),
    stageReclassify: vi.fn(async () => ({})),
    withdrawAskReclass: vi.fn(),
    previewAskPush: vi.fn(),
    startAskPush: vi.fn(),
    getAskPushJobs: vi.fn(async () => ({ jobs: [] })),
    seenAskPushJob: vi.fn(async () => ({})),
    markAskChecked: vi.fn(),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
  },
}));

import AmaLineSheet, { matchLine } from './AmaLineSheet';
import { EDIT_FIELDS, fieldState, lockedWhy } from './lineEdits';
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

const codes = new Set(['63501']);
const sheet = (props = {}) => render(<AmaLineSheet row={charge()} rows={[charge()]} me={ME} isBookkeeper pushToIntacct amaCodes={codes} onClose={vi.fn()} onReviewSaved={vi.fn()} {...props} />);
const pick = async (scope, field, word, option) => {
  fireEvent.click(scope.getByRole('button', { name: new RegExp(`^Change the ${field}`) }));
  fireEvent.change(await screen.findByRole('combobox', { name: field }), { target: { value: word } });
  fireEvent.click(await screen.findByRole('option', { name: option }));
};
const wholeEntry = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Open Journal Entry' }));
  const dlg = await screen.findByRole('dialog', { name: 'Journal Entry IA-1304937' });
  await within(dlg).findByRole('table');
  return dlg;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getAskPushJobs.mockImplementation(async () => ({ jobs: [] }));
  held.length = 0;
  api.getAccountingEntry.mockImplementation(async () => entry());
  api.getAskEntryChanges.mockImplementation(async () => ({ changes: [], mayStage: true }));
});

describe('the fields (pure)', () => {
  it('reads the original, a pick, a saved change and a pushed one', () => {
    const line = { row: charge() };
    expect(fieldState(line, null, null, 'memo')).toEqual({ original: 'SP ACME FITNESS', next: '', state: '' });       // the card's words, never "None"
    expect(fieldState(line, null, { account: { id: '71100', name: 'General' } }, 'account')).toEqual({ original: '63501 ? Ask My Accountant', next: '71100 General', state: 'draft' });
    const saved = review({ toAccount: '71100', toAccountTitle: 'General' });
    expect(fieldState(line, saved, null, 'account').state).toBe('saved');
    // Pushed: the row says what Intacct holds now, the change keeps what it held.
    const now = { row: charge({ vendor: 'V1 New Co' }) };
    const pushed = review({ status: 'Pushed', toAccount: '71100', accountNo: '63501', accountTitle: '? Ask My Accountant', fields: { vendor: { id: 'V1', name: 'New Co' } }, before: { vendor: { id: 'V08909', name: 'Acme Fitness' } } });
    expect(fieldState(now, pushed, null, 'vendor')).toEqual({ original: 'V08909 Acme Fitness', next: 'V1 New Co', state: 'pushed' });
    expect(fieldState(now, pushed, null, 'account').original).toBe('63501 ? Ask My Accountant');
  });

  it('says why a line is locked', () => {
    expect(lockedWhy({ row: charge(), source: true }, null, { isBookkeeper: true })).toMatch(/bank or card side/);
    expect(lockedWhy({ row: charge() }, null, { isBookkeeper: false })).toMatch(/Only a bookkeeper/);
    expect(lockedWhy({ row: charge(), ama: true }, null, { isBookkeeper: false })).toBe('');
    expect(lockedWhy({ row: charge(), ama: true }, review({ status: 'Pushed', toAccount: '71100' }), { isBookkeeper: true })).toMatch(/Already changed/);
  });

  it('finds a card charge on the ledger line it stands on, and never guesses between two', () => {
    const lines = entry().lines;
    expect(matchLine(lines, charge({ lineId: 'cc:1:1' })).id).toBe('L1');
    expect(matchLine([...lines, led('L9', '63501', 'x', 100, 0)], charge({ lineId: 'cc:1:1' }))).toBeNull();
  });
});

// Charmi, 12/23/2026: every charge of a combined card entry is a row of its own.
describe('one charge of a combined line', () => {
  const part = (over) => charge({ id: 'line:cc:7', lineId: 'cc:7', summaryLineId: 'L1', summaryAmount: 100, amount: 40, debit: 40, charge: true, ...over });
  it('is never taken for the ledger line the charges make up', () => {
    expect(matchLine(entry().lines, part())).toBeNull();
    expect(matchLine(entry().lines, part({ amount: 100, debit: 100 }))).toBeNull();
  });
  it('a part of a bill says it is changed in Intacct', () => {
    const row = part({ lineId: 'gd:7', readOnly: 'Change it in Intacct' });
    expect(lockedWhy({ row, ama: true }, null, { isBookkeeper: true })).toBe('Change it in Intacct');
  });
});

describe('one line', () => {
  it('shows all nine fields, the amount and date to read only, and the original beside the change', async () => {
    sheet();
    const fields = screen.getByRole('group', { name: "The line's fields" });
    EDIT_FIELDS.forEach((f) => expect(within(fields).getByText(f.label)).toBeTruthy());
    expect(EDIT_FIELDS).toHaveLength(9);
    expect(screen.queryByText(/More Fields/)).toBeNull();
    const facts = screen.getByRole('complementary', { name: 'Line Facts' });
    ['Amount', 'Date', 'Entry', 'Source Account', 'Description'].forEach((l) => expect(within(facts).getByText(l)).toBeTruthy());
    expect(within(fields).queryByText('Amount')).toBeNull();
    await pick(within(fields), 'GL Account', '711', /71100/);
    const row = fields.querySelector('[data-field="account"]');
    expect(row.className).toContain('is-changed');
    expect(row.textContent).toContain('63501 ? Ask My Accountant');
    expect(row.textContent).toContain('71100 General');
    expect(screen.getByTestId('ama-sentence').textContent).toContain('1 change, not saved yet');
    // Undo puts it back.
    fireEvent.click(within(fields).getByRole('button', { name: 'Undo the GL Account change' }));
    expect(row.className).not.toContain('is-changed');
    expect(screen.getByTestId('ama-sentence').textContent).toContain('nobody has asked about it yet');
  });

  it('previews what it saves, then pushes exactly that, held to confirm', async () => {
    const saved = review({ toAccount: '71100', toAccountTitle: 'General' });
    api.proposeAskReclass.mockResolvedValue(saved);
    api.previewAskPush.mockResolvedValue({ previewId: 'P1', pushIds: ['R1'], entries: [{ key: E1, entryNo: 'IA-1304937', problems: [], lines: [] }], live: true });
    pushEnds({ results: [{ key: E1, entryNo: 'IA-1304937', outcome: 'ok' }], reviews: [{ ...saved, status: 'Pushed', pushMode: 'edit', approvedAt: '2026-12-22T18:00:00Z' }] });
    const onReviewSaved = vi.fn();
    sheet({ onReviewSaved });
    const body = within(screen.getByTestId('ama-line'));
    await waitFor(() => expect(api.getAskEntryChanges).toHaveBeenCalledWith(E1));
    await pick(body, 'GL Account', '71100', /71100/);
    expect(body.getByRole('button', { name: 'Approve & Push To Intacct' }).disabled).toBe(true);
    await act(async () => { fireEvent.click(body.getByRole('button', { name: 'Preview Change' })); });
    expect(api.proposeAskReclass).toHaveBeenCalledWith(expect.objectContaining({ lineId: 'L1', toAccount: '71100' }));
    expect(api.previewAskPush).toHaveBeenCalledWith(['R1']);
    expect(api.startAskPush).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(body.getByRole('button', { name: 'Approve & Push To Intacct' })); });
    expect(held.at(-1).hold).toBe(true);
    expect(api.startAskPush).toHaveBeenCalledWith({ ids: ['R1'], previewId: 'P1' });
    await waitFor(() => expect(body.getByText('Now in Intacct')).toBeTruthy());
    expect(body.getByText('63501 ? Ask My Accountant')).toBeTruthy();       // the original stays in view
    expect(onReviewSaved).toHaveBeenLastCalledWith('L1', expect.objectContaining({ status: 'Pushed' }));
  });

  // Charmi, 12/23/2026 (IA-1311080): "Did not go through. The change went through ..."
  it('a push Intacct took but renumbered says so once, offers no second push, and is marked checked here', async () => {
    const saved = review({ toAccount: '71100', toAccountTitle: 'General' });
    const pushHelp = { what: 'The change went through, but Intacct renumbered a line.', fix: 'Do not push it again.', raw: '', inIntacct: true };
    const check = { ...saved, status: 'Check In Intacct', readyToPush: false, pushError: 'new record numbers', pushHelp };
    api.getAskEntryChanges.mockImplementation(async () => ({ changes: [saved], mayStage: true }));
    api.previewAskPush.mockResolvedValue({ previewId: 'P1', pushIds: ['R1'], entries: [{ key: '4477', entryNo: '4477', problems: [] }], live: true });
    pushEnds({ results: [{ key: '4477', entryNo: '4477', outcome: 'unconfirmed', error: 'new record numbers', help: pushHelp }], reviews: [check] });
    api.markAskChecked.mockResolvedValue({ ...check, status: 'Pushed', pushMode: 'edit', pushError: '', pushHelp: null });
    sheet();
    const body = within(screen.getByTestId('ama-line'));
    const previewBtn = await body.findByRole('button', { name: 'Preview Change' });
    await act(async () => { fireEvent.click(previewBtn); });
    await act(async () => { fireEvent.click(body.getByRole('button', { name: 'Approve & Push To Intacct' })); });
    expect(await body.findAllByText(/The change went through, but Intacct renumbered a line/)).toHaveLength(1);
    expect(body.queryByText(/did not go through/i)).toBeNull();
    expect(body.queryByRole('button', { name: 'Preview Change' })).toBeNull();
    expect(body.queryByRole('button', { name: /Push To Intacct/ })).toBeNull();
    await act(async () => { fireEvent.click(body.getByRole('button', { name: 'Checked In Intacct' })); });
    expect(api.markAskChecked).toHaveBeenCalledWith('R1');
    expect(body.queryByRole('button', { name: 'Checked In Intacct' })).toBeNull();
    expect(body.getByText('Now in Intacct')).toBeTruthy();
  });

  it('asks before typed changes are lost', async () => {
    const onClose = vi.fn();
    sheet({ onClose });
    await pick(within(screen.getByTestId('ama-line')), 'GL Account', '71100', /71100/);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(held.at(-1).msg).toMatch(/have not been saved/);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});

describe('the whole entry', () => {
  it("opens in the same sheet, in Intacct's order, the card side locked, and shares one set of changes", async () => {
    sheet({ isBookkeeper: false });          // someone who may not push proposes here; a bookkeeper gets the editor (below)
    await waitFor(() => expect(api.getAskEntryChanges).toHaveBeenCalled());
    await pick(within(screen.getByTestId('ama-line')), 'GL Account', '71101', /71101/);
    const dlg = await wholeEntry();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);                 // never a second sheet
    expect(within(dlg).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['', 'Account', 'Debit', 'Credit', 'Department', 'Location', 'Memo', 'Project-Job', 'Customer', 'Vendor', 'Employee', 'Item', '']);
    expect(within(dlg).getByTestId('entry-facts').textContent).toMatch(/^Transaction No\.1304937JournalGJPosting Date12\/01\/2026DescriptionBatch Summary EntryReference No\.IA-1304937/);
    const rows = [...dlg.querySelectorAll('tbody tr')];
    expect(rows[0].textContent).toContain('71101 Activities');              // picked on the line, already here
    expect(rows[0].textContent).toContain('SP ACME FITNESS');               // the card's words, which the ledger line leaves out
    expect(rows[2].className).toContain('is-locked');
    expect(rows[2].querySelectorAll('button.acct-cell-undo, td.acct-cell-edit')).toHaveLength(0);
    // No amount cell is ever a button.
    expect(rows.slice(0, 4).every((r) => !r.cells[2].querySelector('button') && !r.cells[3].querySelector('button'))).toBe(true);
    fireEvent.click(within(dlg).getByRole('button', { name: /Back to SP ACME FITNESS/ }));
    expect(screen.getByRole('group', { name: "The line's fields" }).textContent).toContain('71101 Activities');
  });

  it('is the journal entry editor for a bookkeeper, in the same sheet, with what was picked on the line already in it', async () => {
    const L = (record, account, side, cents) => ({ id: `r${record}`, record, account, side, cents, memo: '', department: '', location: '', project: '', customer: '', vendor: '', employee: '', item: '', removed: false, ok: false });
    const base = { header: { date: '2026-12-01', reference: '', description: 'Batch' }, lines: [L('11', '63501', 1, 5000), L('12', '22204', -1, 5000)] };
    api.openEntryEdit = vi.fn(async () => ({ id: 'd', rev: 1, hold: 'h', state: 'editing', kind: 'gl', entryId: E1, entryNo: 'IA-1304937', mine: true, base, draft: structuredClone(base), reason: '', files: [], locks: { r12: 'Reconciled in Intacct' }, refusals: [],
      amountsHeld: '', dateHeld: '', card: null, closedThrough: '', parents: {}, entities: {}, journal: 'GJ', live: true, booksOn: true, waiting: 0, amaAccounts: ['63501'], names: {}, ledger: { L1: '11' } }));
    api.closeEntryEdit = vi.fn(async () => ({})); api.saveEntryEdit = vi.fn(async (_, b) => ({ rev: b.rev + 1 }));
    sheet();
    await pick(within(screen.getByTestId('ama-line')), 'GL Account', '71101', /71101/);
    fireEvent.click(screen.getByRole('button', { name: /Open Journal Entry/ }));
    const box = await screen.findByLabelText('Account, line 1');
    expect(api.openEntryEdit).toHaveBeenCalledWith({ entryId: E1, entryNo: 'IA-1304937', chargeLine: '', charge: '', fresh: false });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);                 // never a second sheet
    await waitFor(() => expect(box.value).toBe('71101 Activities'));
    expect(screen.getByLabelText('Credit, line 2').disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Back To SP ACME FITNESS/ }));
    expect(screen.getByRole('group', { name: "The line's fields" }).textContent).toContain('71101 Activities');
    await waitFor(() => expect(api.closeEntryEdit).toHaveBeenCalled());
  });

  it("the line's own view never saves or pushes another line", async () => {
    api.proposeAskReclass.mockImplementation(async (b) => review({ toAccount: b.toAccount }));
    api.previewAskPush.mockResolvedValue({ previewId: 'P1', entries: [], live: true });
    api.getAskEntryChanges.mockImplementation(async () => ({ changes: [review({ id: 'R9', lineId: 'L2', fields: { department: { id: '4100', name: 'Real Estate' } } })], mayStage: true }));
    sheet();
    await waitFor(() => expect(api.getAskEntryChanges).toHaveBeenCalled());
    const body = within(screen.getByTestId('ama-line'));
    expect(body.queryByRole('button', { name: 'Preview Change' })).toBeNull();     // nothing of this line's to push
    await pick(body, 'GL Account', '71101', /71101/);
    await act(async () => { fireEvent.click(body.getByRole('button', { name: 'Preview Change' })); });
    expect(api.previewAskPush.mock.calls).toEqual([[['R1']]]);
  });

  it('lets someone who is not a bookkeeper change only the Ask My Accountant line', async () => {
    api.getAskEntryChanges.mockImplementation(async () => ({ changes: [], mayStage: false }));
    sheet({ isBookkeeper: false });
    const dlg = await wholeEntry();
    expect(within(dlg).getByRole('button', { name: /Change the GL Account on line 1/ })).toBeTruthy();
    expect(within(dlg).queryByRole('button', { name: /on line 2/ })).toBeNull();
    expect(within(dlg).queryByRole('button', { name: /Push/ })).toBeNull();
  });
});

it('keeps the 11/17/2026 look: no uppercase labels, no colored bars', () => {
  const css = fs.readFileSync(path.join(__dirname, 'accountingEntry.css'), 'utf8');
  expect(css).not.toMatch(/uppercase|border-left:\s*[2-9]/);
});
