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
  it('shows the lines Intacct added between entities, and lets the entry be changed', async () => {
    const base = { header: { date: '2026-12-15', reference: '', description: 'Rent' }, lines: [L('1', '63501', 1, 10000, { location: '30000' }), L('2', '13100', -1, 10000)] };
    await show({ base, draft: structuredClone(base), transactionNo: '97445', entities: { 15000: '15000', 30000: '30000' }, interEntity: [
      { record: '3', account: '21503', title: 'Due To', location: '30000', side: -1, cents: 10000, memo: 'Inter-entity due to: 15000' }, { record: '4', account: '13517', title: 'Due From', location: '15000', side: 1, cents: 10000, memo: 'Inter-entity due from: 30000' }] });
    expect(screen.getByText('97445')).toBeTruthy();                       // the number people see in Intacct
    expect(screen.getByText(/Intacct added 2 lines to balance the entities/)).toBeTruthy();
    expect(screen.getByText('Inter-entity due to: 15000')).toBeTruthy();
    expect(screen.queryByLabelText('Account, line 3')).toBeNull();        // read, never typed in
    type(cell('Memo, line 1'), 'December rent');
    await waitFor(() => expect(screen.getByRole('button', { name: /Review & Post/ }).disabled).toBe(false));
    expect(screen.getByText(/Moves money between entities: Intacct adds the lines that balance 15000 and 30000/)).toBeTruthy();
    // Always at the top (Neil, 12/31/2026), so nothing moves under a click when the amounts balance.
    expect(screen.getByLabelText('Source Entity').closest('.ee-head')).toBeTruthy();
  });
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

  it('says the source entity of an entry in one entity, keeps a comment, and has + and x on every line', async () => {
    await show();
    expect(screen.getByText('Source Entity').parentElement.textContent).toMatch(/15000/);
    const box = screen.getByLabelText('Comment');
    fireEvent.change(box, { target: { value: 'Per the December invoice' } }); fireEvent.blur(box);
    await waitFor(() => expect(api.saveEntryEdit.mock.calls.at(-1)?.[1].reason).toBe('Per the December invoice'), { timeout: 3000 });
    for (const n of [1, 2]) { expect(screen.getByLabelText(`Add a line under line ${n}`)).toBeTruthy(); expect(screen.getByLabelText(`Remove line ${n}`)).toBeTruthy(); }
  });
  it('an allocation splits the line on screen before anything is posted, and says why one cannot be used', async () => {
    api.entryAllocations = vi.fn(async () => ({ allocations: [
      { id: 'BLDG', name: 'By building', kind: 'percent', why: '', parts: [{ by: 'percent', value: '25', location: '15001' }, { by: 'percent', value: '75', location: '15002' }] },
      { id: 'OLD', name: 'With contracts', kind: 'percent', why: 'It also sets Contract, which a line in Nexus does not have', parts: [] }], error: '' }));
    await show();
    fireEvent.click(cell('Allocation, line 1'));
    fireEvent.click(await screen.findByRole('option', { name: /OLD/ }));
    expect(screen.getByRole('alert').textContent).toContain('OLD cannot be used here. It also sets Contract');
    fireEvent.click(cell('Allocation, line 1'));
    fireEvent.click(await screen.findByRole('option', { name: /BLDG/ }));
    expect(screen.getByText(/100\.00 split by By building into 2 lines/)).toBeTruthy();
    expect(screen.getByText('In balance, 100.00')).toBeTruthy();
    await waitFor(() => expect(api.saveEntryEdit).toHaveBeenCalled(), { timeout: 3000 });
    expect(api.saveEntryEdit.mock.calls.at(-1)[1].draft.lines.map((l) => [l.record, l.location, l.side * l.cents, l.allocation || ''])).toEqual([['1', '15001', 2500, 'BLDG'], ['', '15002', 7500, 'BLDG'], ['2', '15000', -10000, '']]);
    expect(api.entryAllocations).toHaveBeenCalledTimes(1);
  });
  it('keeps each person\'s own columns, and never hides one this entry uses', async () => {
    api.getAccountingPrefs = vi.fn(async () => ({ prefs: { entryGrid: { order: ['account', 'vendor', 'debit', 'credit'], hidden: ['item', 'vendor'] } } }));
    vi.resetModules();
    const { default: Fresh } = await import('./EntryEditor');
    api.openEntryEdit = vi.fn(async () => opened());
    render(<Fresh entryId="e1" entryNo="IA-5" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByRole('columnheader').map((h) => h.textContent).filter(Boolean).slice(0, 4)).toEqual(['#', 'Account', 'Vendor', 'Debit']));   // V1 is on line 1
    expect(screen.queryByRole('columnheader', { name: /Item/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Columns \(1 Hidden\)/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Back to Standard' }));
    await waitFor(() => expect(screen.getByRole('columnheader', { name: /Item/ })).toBeTruthy());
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

  it('nobody waits for Intacct: the review closes, and what came of it is read behind', async () => {
    const onPosted = vi.fn();
    await show({}, { onPosted });
    api.postEntryEdit = vi.fn(async () => ({ outcome: 'posting', state: 'posting', rev: 9 }));
    api.entryPostState = vi.fn(async () => ({ outcome: 'posted', state: 'posted', rev: 9 }));
    await review();
    expect(await screen.findByText(/Posting to Intacct\. You can close this/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Post To Intacct' })).toBeNull();
    expect(cell('Debit, line 1').disabled).toBe(true);
    expect(screen.queryByText(/Posted and matched/)).toBeNull();                      // never said before Intacct has it
    await waitFor(() => expect(onPosted).toHaveBeenCalled(), { timeout: 4000 });
    expect(await screen.findByText(/Posted and matched to Intacct/)).toBeTruthy();
    expect(api.postEntryEdit).toHaveBeenCalledTimes(1);
  });
  it('a post refused behind says why, and the entry is open again', async () => {
    await show();
    api.postEntryEdit = vi.fn(async () => ({ outcome: 'posting', state: 'posting', rev: 9 }));
    api.entryPostState = vi.fn(async () => ({ outcome: 'failed', state: 'editing', rev: 9, error: 'Location 15000 is not allowed', help: null }));
    await review();
    expect(await screen.findByText(/Intacct did not take it, and nothing changed\. Location 15000/, {}, { timeout: 4000 })).toBeTruthy();
    expect(cell('Debit, line 1').disabled).toBe(false);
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

  it('says reconciled and open in words, on the entry and on the line', async () => {
    await show({ locks: { r2: 'Reconciled in Intacct' }, opens: { 15000: '2026-12-01' }, status: { known: true, charge: null, count: 2, lines: { 2: { kind: 'reconciled', on: '2026-12-20', text: 'Reconciled in Intacct' } }, period: { state: 'open', text: '' } } });
    expect(screen.getByTestId('entry-status').textContent).toContain('Line 2 was reconciled in Intacct on 12/20/2026 and stays as it is');
    expect(screen.getByText('Reconciled 12/20/2026')).toBeTruthy();
    expect(screen.getByText('Period open')).toBeTruthy();
  });

  const NEW = () => { const base = { header: { date: '2026-12-24', reference: '', description: '', journal: 'GJCA' }, lines: [] }; return { ...opened(), id: 'n9', kind: 'new', entryId: 'n9', entryNo: '', base, draft: structuredClone(base), ledger: {}, opens: { 15000: '2026-12-01' }, journals: [{ symbol: 'GJCA', title: 'Cash and Accrual' }, { symbol: 'GJ', title: 'Accrual' }] }; };
  it('makes a new entry: typed, reviewed, posted once, then opened as the entry Intacct made', async () => {
    api.newEntryEdit = vi.fn(async () => NEW());
    api.openEntryEdit = vi.fn(async () => ({ ...opened(), entryNo: 'IA-77' }));
    api.postEntryEdit = vi.fn(async () => ({ outcome: 'posted', state: 'posted', rev: 9, entryNo: 'IA-77' }));
    render(<EntryEditor fresh={{ journal: '' }} onClose={vi.fn()} />);
    await screen.findByText(/Nothing is in Intacct until you post it/);
    const name = screen.getByLabelText('Description');
    fireEvent.change(name, { target: { value: 'Test entry' } }); fireEvent.blur(name);
    fireEvent.change(screen.getByLabelText('Journal'), { target: { value: 'GJ' } });
    type(screen.getAllByLabelText('Account, new line')[0], '62420');
    await screen.findByLabelText('Debit, line 1');
    type(cell('Debit, line 1'), '1'); type(cell('Location, line 1'), '15000', 'Tab');
    await screen.findByText('Every line complete');                       // Enter in an empty row makes one line, not two
    fireEvent.click(screen.getByRole('button', { name: 'Put 1.00 On A New Line' }));
    type(cell('Account, line 2'), '63501');
    await screen.findByText('In balance, 1.00');
    await waitFor(() => expect(screen.getByRole('button', { name: /Review & Post/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /Review & Post/ }));
    await screen.findByLabelText(/Comment \(optional\)/);
    const post = screen.getByRole('button', { name: 'Post To Intacct' });
    expect(post.disabled).toBe(false);
    fireEvent.click(post);
    await screen.findByText('Journal Entry IA-77', {}, { timeout: 4000 });
    expect(api.openEntryEdit.mock.calls).toEqual([[expect.objectContaining({ entryId: 'n9', entryNo: 'IA-77' })]]);
    expect(api.postEntryEdit).toHaveBeenCalledTimes(1);
    const sent = api.saveEntryEdit.mock.calls.at(-1)[1].draft;
    expect([sent.header.journal, sent.header.description, sent.lines.map((l) => [l.account, l.side * l.cents, l.location])]).toEqual(['GJ', 'Test entry', [['62420', 100, '15000'], ['63501', -100, '15000']]]);
  });

  const typed = (more = {}) => { const d = NEW(); d.draft = { header: { ...d.draft.header, description: 'Rent', ...more }, lines: [L('', '62420', 1, 10000, { id: 'n1' }), L('', '13100', -1, 10000, { id: 'n2', location: more.far || '15000' })] }; return { ...d, parents: { 30000: '' } }; };
  const start = async (d, fresh = { journal: '' }, props = {}) => {
    api.newEntryEdit = vi.fn(async () => d);
    api.entryBalances = vi.fn(async () => ({ balances: { '62420|15000': 5000, '13100|15000': -2500, '21506|30000': 0 }, bank: [] }));
    api.entryDueAccounts = vi.fn(async () => ({ accounts: { 15000: { from: { account: '13506', title: 'Escondido (AR)' } }, 30000: { to: { account: '21511', title: 'Kadakia (AP)' } } } }));
    render(<EntryEditor fresh={fresh} onClose={vi.fn()} {...props} />);
    await screen.findByLabelText('Account, line 1');
  };
  it('sets the reversal date in one click and keeps it with the draft', async () => {
    await start(typed());
    fireEvent.click(screen.getByRole('button', { name: 'Reverse It On 01/01/2027' }));
    expect(screen.getByText('Intacct posts the opposite entry on 01/01/2027.')).toBeTruthy();
    await waitFor(() => expect(api.saveEntryEdit).toHaveBeenCalled(), { timeout: 3000 });
    expect(api.saveEntryEdit.mock.calls.at(-1)[1].draft.header.reverse).toBe('2027-01-01');
  });
  it('shows what each account holds before and after, while typing', async () => {
    await start(typed());
    const box = await screen.findByRole('region', { name: 'What this does to each account' });
    await waitFor(() => expect(box.textContent).toContain('150.00 Dr'), { timeout: 3000 });      // 50.00 there, 100.00 more
    expect(box.textContent).toContain('125.00 Cr');
    expect(api.entryBalances).toHaveBeenCalledWith({ date: '2026-12-24', pairs: '13100|15000,62420|15000' });
  });
  it('names the due-to and due-from accounts before the post, and offers no reversal across entities', async () => {
    await start(typed({ far: '30000' }));
    expect((await screen.findAllByText('13506 Escondido (AR)')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('21511 Kadakia (AP)').length).toBeGreaterThan(0);
    expect(api.entryDueAccounts).toHaveBeenCalledWith(['15000', '30000']);
    expect(screen.queryByRole('button', { name: /Reverse It On/ })).toBeNull();
  });
  it('a reversal is asked for once, never offers to reverse itself, and says a word from the server', async () => {
    await start({ ...typed(), origin: { kind: 'reverse' }, said: 'Entry 97478 is on IA.' }, { reverseOf: 'e9', entryNo: 'IA-9' });
    expect(api.newEntryEdit).toHaveBeenCalledWith({ draftId: '', journal: '', reverseOf: 'e9', entryNo: 'IA-9' });
    expect(screen.queryByRole('button', { name: /Reverse It On/ })).toBeNull();
    expect(screen.getByText('Entry 97478 is on IA.')).toBeTruthy();
  });
  it('posts and starts another, without waiting for Intacct', async () => {
    const onNext = vi.fn();
    await start(typed(), { journal: '' }, { onNext });
    api.postEntryEdit = vi.fn(async () => ({ outcome: 'posting', state: 'posting', rev: 2 }));
    fireEvent.change(screen.getByLabelText('Reference No.'), { target: { value: 'R' } }); fireEvent.blur(screen.getByLabelText('Reference No.'));
    fireEvent.click(screen.getByRole('button', { name: /Review & Post/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post & Start Another' }));
    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1));
    expect(api.postEntryEdit).toHaveBeenCalledTimes(1);
  });
  it('keeps the entry as a template under its name without the month', async () => {
    await start(typed({ description: 'Accrued Electricity - December 2026' }));
    api.saveEntryTemplate = vi.fn(async () => ({}));
    fireEvent.click(screen.getByRole('button', { name: 'Save As Template' }));
    expect(screen.getByLabelText('Name').value).toBe('Accrued Electricity');
    fireEvent.click(screen.getByLabelText(/Every month/));
    expect(screen.getByText(/Nothing posts by itself/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save Template' }));
    await waitFor(() => expect(api.saveEntryTemplate).toHaveBeenCalledWith('n9', { name: 'Accrued Electricity', amounts: true, repeats: 'month' }));
  });
  it('sends the files to Intacct unless told to keep them here', async () => {
    await start(typed());
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    const box = await screen.findByLabelText(/Attach In Intacct Too/);
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(api.saveEntryEdit.mock.calls.at(-1)?.[1].draft.header.attach).toBe(false), { timeout: 3000 });
  });

  it('offers + New to a bookkeeper alone, with what they have not posted', async () => {
    const { default: NewEntryButton } = await import('./NewEntryButton');
    api.entryDrafts = vi.fn(async () => ({ may: false, journals: ['GJCA'], drafts: [] }));
    const { rerender } = render(<NewEntryButton key="a" />);
    await waitFor(() => expect(api.entryDrafts).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'New' })).toBeNull();
    api.entryDrafts = vi.fn(async () => ({ may: true, journals: ['GJCA'], drafts: [{ id: 'n9', description: 'Rent', date: '2026-12-24', state: 'editing', cents: 100 }] }));
    rerender(<NewEntryButton key="b" journal="APJ" />);
    await waitFor(() => expect(api.entryDrafts).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'New' })).toBeNull();                 // a journal the bills write by themselves
    rerender(<NewEntryButton key="c" journal="GJCA" />);
    fireEvent.click(await screen.findByRole('button', { name: 'New' }));
    api.newEntryEdit = vi.fn(async () => NEW());
    fireEvent.click(screen.getByRole('menuitem', { name: /Rent/ }));
    await waitFor(() => expect(api.newEntryEdit).toHaveBeenCalledWith({ draftId: 'n9', journal: '' }));
  });
});
