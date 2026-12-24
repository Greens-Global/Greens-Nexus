import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The screen over a mocked server: what is typed is kept, nothing is sent
// before the review, and a lost answer is read back, never sent again.
const L = (record, account, side, cents, o = {}) => ({ id: `r${record}`, record, account, side, cents, memo: '', department: '4100', location: '15000', project: '', customer: '', vendor: '', employee: '', item: '', removed: false, ok: false, ...o });
const opened = () => {
  const base = { header: { date: '2026-12-15', reference: 'INS', description: 'Insurance' }, lines: [L('1', '63501', 1, 10000, { vendor: 'V1' }), L('2', '13100', -1, 10000)] };
  return { id: 'd1', rev: 1, hold: 'h', state: 'editing', kind: 'gl', entryId: 'e1', entryNo: 'IA-5', mine: true, base, draft: structuredClone(base), reason: '', files: [], locks: {}, refusals: [], amountsHeld: '', dateHeld: '', card: null,
    closedThrough: '', parents: {}, entities: { 15000: '15000' }, journal: 'GJ', live: true, booksOn: true, waiting: 0, amaAccounts: ['63501'], problem: '', names: { account: { 63501: '? Ask My Accountant', 13100: 'Prepaid' }, vendor: { V1: 'Harbor' } }, ledger: { l1: '1' } };
};
const REVIEW = { key: 'k', problems: [], unusual: {}, live: true, booksOn: true, sourceEntity: '', moves: { account: [], location: [] }, changes: { header: [], lines: [], books: true } };
const api = vi.hoisted(() => ({}));
vi.mock('../../../api', () => ({ api }));
const { default: EntryEditor } = await import('./EntryEditor');

const cell = (name) => screen.getByLabelText(name);
const type = (el, value, key = 'Enter') => { act(() => el.focus()); fireEvent.change(el, { target: { value } }); fireEvent.keyDown(el, { key }); };
const show = async (more = {}, props = {}) => {
  api.openEntryEdit = vi.fn(async () => ({ ...opened(), ...more }));
  const got = render(<EntryEditor entryId="e1" entryNo="IA-5" onClose={props.onClose || vi.fn()} {...props} />);
  await screen.findByText('Journal Entry IA-5');
  // The heading is up while the entry is still being read, so wait for its lines too.
  await waitFor(() => expect(screen.queryByText('Reading the entry from Intacct.')).toBeNull());
  return got;
};

beforeEach(() => {
  Object.assign(api, {
    getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '62420', title: 'Umbrella' }, { code: '63501', title: '? Ask My Accountant' }] })),
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Main' }, { code: '15001', name: 'Building A' }, { code: '15002', name: 'Building B' }] })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })), getAccountingPartners: vi.fn(async () => ({ partners: [] })), getAccountingPrefs: vi.fn(async () => ({ prefs: {} })), saveAccountingPrefs: vi.fn(async () => ({})),
    vendorHabits: vi.fn(async () => ({ here: [], all: [], usual: null })), saveEntryEdit: vi.fn(async (_, b) => ({ rev: b.rev + 1 })), closeEntryEdit: vi.fn(async () => ({})), pingEntryEdit: vi.fn(async () => ({})),
    reviewEntryEdit: vi.fn(async () => REVIEW), postEntryEdit: vi.fn(async () => ({ outcome: 'posted', state: 'posted', rev: 9 })), entryEditHistory: vi.fn(async () => ({ rows: [], questions: [] })), cancelEntryEdit: vi.fn(async () => ({})), checkEntryEdit: vi.fn(),
  });
});
afterEach(cleanup);

describe('the journal entry editor', () => {
  it('keeps what is typed, says when it is out, and offers the balancing line', async () => {
    await show();
    const post = screen.getByRole('button', { name: /Review & Post/ });
    expect(post.disabled).toBe(true);
    type(cell('Debit, line 1'), '=150/2');
    expect(screen.getByText('Out of balance by 25.00')).toBeTruthy();
    expect(post.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Put 25.00 On A New Line' }));
    expect(screen.getByText('In balance, 100.00')).toBeTruthy();
    expect(cell('Memo, line 3').value).toBe(cell('Memo, line 1').value);
    expect(cell('Vendor, line 3').value).toBe(cell('Vendor, line 1').value);
    type(cell('Account, line 3'), '62420');
    await waitFor(() => expect(api.saveEntryEdit).toHaveBeenCalled(), { timeout: 3000 });
    const sent = api.saveEntryEdit.mock.calls.at(-1)[1].draft.lines;
    expect(sent.map((l) => [l.record, l.account, l.side * l.cents])).toEqual([['1', '63501', 7500], ['2', '13100', -10000], ['', '62420', 2500]]);
    expect(api.postEntryEdit).not.toHaveBeenCalled();
  });

  it('Tab takes the exact name typed, not the first that fits', async () => {
    await show();
    await waitFor(() => expect(cell('Location, line 1').value).toBe('15000 Main'));
    type(cell('Location, line 1'), 'Building B', 'Tab');
    expect(cell('Location, line 1').value).toBe('15002 Building B');
  });

  it('leaves the line alone when nothing matches', async () => {
    await show();
    type(cell('Account, line 1'), '99999', 'Tab');
    expect(await screen.findByText('"99999" was not picked')).toBeTruthy();
    expect(cell('Account, line 1').value).toBe('63501 ? Ask My Accountant');
  });

  it('sets a field on every picked line, and Undo puts them all back at once', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Memo' }));
    const box = screen.getByLabelText('Memo on every picked line');
    fireEvent.change(box, { target: { value: 'December' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect([cell('Memo, line 1').value, cell('Memo, line 2').value]).toEqual(['December', 'December']);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect([cell('Memo, line 1').value, cell('Memo, line 2').value]).toEqual(['', '']));
  });

  const review = async () => {
    type(cell('Memo, line 1'), 'x');
    fireEvent.click(screen.getByRole('button', { name: /Review & Post/ }));
    const why = await screen.findByLabelText(/Why are you changing it/);
    const post = screen.getByRole('button', { name: 'Post To Intacct' });
    expect(post.disabled).toBe(true);
    fireEvent.change(why, { target: { value: 'Right memo' } });
    fireEvent.click(post);
  };
  it('needs a reason, posts exactly what was reviewed, once', async () => {
    const onPosted = vi.fn();
    await show({}, { onPosted });
    await review();
    await waitFor(() => expect(onPosted).toHaveBeenCalled(), { timeout: 4000 });
    expect(api.postEntryEdit.mock.calls).toEqual([['d1', expect.any(Number), 'k']]);
    expect(api.saveEntryEdit.mock.calls.at(-1)[1].reason).toBe('Right memo');
  });
  it('a dropped connection is read back, never sent again', async () => {
    await show();
    api.postEntryEdit = vi.fn(async () => { throw new Error('network'); });
    await review();
    expect(await screen.findByText(/Nothing is sent again until you have checked it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Post To Intacct' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close The Review' }));
    await waitFor(() => expect(api.openEntryEdit).toHaveBeenCalledTimes(2));
    expect(api.postEntryEdit).toHaveBeenCalledTimes(1);
  });

  it('a held line and another person\u2019s entry only read', async () => {
    await show({ locks: { r2: 'Reconciled in Intacct' } });
    expect(cell('Credit, line 2').disabled).toBe(true);
    expect(screen.queryByLabelText('Select line 2')).toBeNull();
    cleanup();
    await show({ mine: false, lockedBy: 'Charmi Desai', lockedAt: '2026-12-23T22:00:00Z' });
    expect(screen.getByText('Charmi Desai')).toBeTruthy();
    expect(cell('Debit, line 1').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Review & Post/ })).toBeNull();
  });

  it('lets the entry go when it is closed', async () => {
    const got = await show();
    got.unmount();
    await waitFor(() => expect(api.closeEntryEdit).toHaveBeenCalledWith('d1', 'h'));
  });

  it('has no boxes, pills or capitals dressed up as headings (11/17/2026)', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync('src/components/accounting/entryEditor/entryEditor.css', 'utf8');
    expect(css).not.toMatch(/text-transform:\s*uppercase|border-left:\s*[2-9]|border-top:\s*[2-9]|border-radius:\s*(99|1\d\d)/);
  });
});
