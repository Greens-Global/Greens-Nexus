import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Accounting -> Reporting -> AMA, Ask My Accountant (Neil, 10/15): the screen
// renders (a render smoke test - a crash here would blank the screen), the
// counts and the status tabs, a row opens the side panel with the thread, a
// reply goes out and the status follows, a reclassed line resolves in one
// click, an unasked AMA line opens the Ask dialog, and the export table.

const ME = 'viewer@greensglobal.com';
const ACCT = 'acct@greensglobal.com';
const thread = (over = {}) => ({
  id: 'T1', kind: 'thread', entityCode: '15000', entryId: 'e1', entryNo: 'GJ-100', lineId: 'L1', accountNo: '99999', accountTitle: 'Ask My Accountant',
  date: '2026-09-15', debit: 125, credit: 0, amount: 125, description: 'Home Depot card', memo: '', party: 'V00412 Home Depot', journal: 'GJ',
  source: 'ama', question: 'Which property is this for?', askedBy: ME, askedByName: 'Val Viewer', askedAt: '2026-10-14T16:00:00Z',
  accountant: ACCT, accountantName: 'Ann Accountant', status: 'Open', movedToAccount: '', reclassed: false, lastReplyAt: '', lastReplyBy: '', replies: 0, ...over,
});
const line = { id: 'line:L2', kind: 'line', entityCode: '56000', entryId: 'e2', entryNo: 'GJ-101', lineId: 'L2', accountNo: '99999', accountTitle: 'Ask My Accountant',
  date: '2026-09-20', debit: 0, credit: 40, amount: -40, description: 'Unknown deposit', memo: '', party: '', journal: 'GJ', source: 'ama', status: 'Open', question: '',
  askedBy: '', accountant: '', reclassed: false, lastReplyAt: '', replies: 0 };
const items = () => ({
  from: '2025-10-15', to: '2026-10-15', entity: '', accounts: [{ code: '99999', title: 'Ask My Accountant' }], autoDetected: true, ledgerError: null, canEdit: false, me: ME,
  rows: [thread(), line, thread({ id: 'T2', lineId: 'L9', entryNo: 'GJ-109', question: 'Capitalize?', status: 'Answered', lastReplyAt: '2026-10-15T15:00:00Z', lastReplyByName: 'Ann Accountant' }),
    thread({ id: 'T3', lineId: 'L8', entryNo: 'GJ-108', question: 'Moved yet?', status: 'Resolved', movedToAccount: '61000' })],
  counts: { Open: 2, Answered: 1, Resolved: 1, All: 4 },
});
const detail = (over = {}) => ({ ...thread(over), messages: [{ id: 'm1', kind: 'question', body: 'Which property is this for?', author: ME, authorName: 'Val Viewer', at: '2026-10-14T16:00:00Z' }] });

// The Tasks people picker's avatars carry a hover card that needs the role context.
vi.mock('../PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../../api', () => ({
  api: {
    getAskItems: vi.fn(),
    getAskThread: vi.fn(),
    replyAskThread: vi.fn(),
    resolveAskThread: vi.fn(),
    reopenAskThread: vi.fn(),
    askAccountant: vi.fn(),
    getAskSettings: vi.fn(async () => ({ accountants: { '': [{ email: ACCT, name: 'Ann Accountant' }] }, lastAccountant: '' })),
    getAskChart: vi.fn(async () => ({ accounts: [] })),
    saveAskSettings: vi.fn(async () => ({})),
    getPeopleDirectory: vi.fn(async () => [{ email: ACCT, name: 'Ann Accountant' }, { email: ME, name: 'Val Viewer' }]),
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Greens Escondido, LLC.' }, { code: '56000', name: 'MCD Services, Inc.' }] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
    getAccountingEntry: vi.fn(async () => ({ entry: {}, lines: [], intacct: [] })),
    getAskOffsets: vi.fn(async () => ({ offsets: {}, errors: {} })),
    saveAskNote: vi.fn(async () => ({})),
    relinkAskThread: vi.fn(),
  },
}));

import AskAccountantTab, { SettingsDialog, columnFilter, columnFiltering, exportTable, lineText, periodRange, visibleRows } from './AskAccountantTab';
import { setPendingOpen, __clearPendingOpen } from '../../lib/pendingOpen';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.clearAllMocks();
  __clearPendingOpen();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private mode */ }
  api.getAskItems.mockImplementation(async () => items());
  api.getAskThread.mockImplementation(async () => detail());
});


// The standard table view's panels load on first use (10/23 item 01): fetched
// once up front, so a busy run never waits on them inside a test.
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

// The status, period and whose pickers are dropdowns on the bar (Neil,
// 12/02/2026: "removing the chips and putting them into a dropdown").
const openStatus = () => fireEvent.click(screen.getByRole('button', { name: 'Status' }));
const counted = (label, n) => {
  if (!screen.queryByRole('listbox', { name: 'Status' })) openStatus();
  const opt = within(screen.getByRole('listbox', { name: 'Status' })).getAllByRole('option').find((o) => o.textContent.startsWith(label));
  expect(opt?.textContent).toBe(`${label}${n}`);
  openStatus();
};
const pickStatus = (label) => {
  openStatus();
  fireEvent.click(within(screen.getByRole('listbox', { name: 'Status' })).getAllByRole('option').find((o) => o.textContent.startsWith(label)));
};
const pickPeriod = (label) => {
  fireEvent.click(screen.getByRole('button', { name: 'Period' }));
  fireEvent.click(within(screen.getByRole('listbox', { name: 'Period' })).getByRole('option', { name: new RegExp(`^${label}`) }));
};
describe('AskAccountantTab', () => {
  it('renders the Open lines with the counts per status', async () => {
    render(<AskAccountantTab />);
    // No heading of its own (picture 1): the Accounting page line names the page.
    expect(screen.queryByRole('heading', { name: 'Ask My Accountant' })).toBeNull();
    const q = await screen.findByText('Which property is this for?');
    const tr = q.closest('tr');
    expect(within(tr).getByText('09/15/2026')).toBeTruthy();
    expect(within(tr).getByText('125.00')).toBeTruthy();
    expect(within(tr).getByText('Val Viewer')).toBeTruthy();
    expect(within(tr).getByText('Ann Accountant')).toBeTruthy();
    expect(within(tr).getByText('Open')).toBeTruthy();
    // The unasked AMA line shows under Open too.
    expect(screen.getByText('Unknown deposit')).toBeTruthy();
    expect(screen.getByText('Not Asked Yet')).toBeTruthy();
    expect(screen.queryByText('Capitalize?')).toBeNull();
    counted('Open', 2);
    counted('Answered', 1);
    expect(screen.getByText('99999 Ask My Accountant')).toBeTruthy();
    expect(screen.getByText('(found by title)')).toBeTruthy();
    // CR-13: Source Account (Other Side until 12/14/2026) in place of the
    // always-AMA Account column, Notes and Pick GL Account. 12/14/2026 (Neil):
    // Memo and Entry start hidden. 12/23/2026 (Neil): Location and every other
    // Intacct dimension show, empty or not.
    for (const h of ['Date', 'Source Account', 'Description', 'Location', 'Vendor', 'Customer', 'Amount', 'Pick GL Account', 'Department', 'Employee', 'Project-Job', 'Item', 'Note', 'Question', 'Asked By', 'Accountant', 'Status', 'Last Reply']) {
      expect(screen.getByRole('columnheader', { name: h })).toBeTruthy();
    }
    for (const h of ['Memo', 'Entity', 'Entry', 'Custom', 'Other Side', 'Proposed Change']) expect(screen.queryByRole('columnheader', { name: h })).toBeNull();
    expect(screen.queryByTestId('ama-fold-line')).toBeNull();
    // A question carries its location's code only: the name is the entity list's.
    expect(await within(tr).findByText('15000 Greens Escondido, LLC.')).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: 'Account' })).toBeNull();
    pickStatus('Answered');
    expect(await screen.findByText('Capitalize?')).toBeTruthy();
    expect(screen.queryByText('Which property is this for?')).toBeNull();
    pickStatus('All Lines');
    expect(screen.getByText('Moved yet?')).toBeTruthy();
    expect(api.getAskItems).toHaveBeenCalledWith(expect.objectContaining({ entity: '' }));
  });

  it('has the standard table view: a rule narrows the lines and the status counts follow it (10/23, item 01)', async () => {
    render(<AskAccountantTab />);
    await screen.findByText('Which property is this for?');
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = await screen.findByRole('dialog', { name: 'Filters' });
    fireEvent.click(within(panel).getByRole('button', { name: /Add Filter/ }));
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 1 field' }), { target: { value: 'amount' } });
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 1 condition' }), { target: { value: 'lt' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Rule 1 value' }), { target: { value: '0' } });
    expect(screen.queryByText('Which property is this for?')).toBeNull();
    expect(screen.getByText('Unknown deposit')).toBeTruthy();
    counted('Open', 1);
    counted('Answered', 0);
    // Newest first by default; the Date heading's menu turns it around.
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete rule 1' }));
    const dates = () => screen.getAllByRole('row').map((r) => r.querySelector('td')?.textContent).filter((t) => /\d{2}\/\d{2}\/\d{4}/.test(t || ''));
    expect(dates()).toEqual(['09/20/2026', '09/15/2026']);
    fireEvent.click(screen.getByRole('button', { name: /^Date, sorted descending - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Date column' })).getByRole('menuitemradio', { name: /Sort (Ascending|A to Z|Smallest to Largest|Oldest to Newest)/ }));
    expect(dates()).toEqual(['09/15/2026', '09/20/2026']);
  });

  it('opens the thread and sends a reply', async () => {
    api.replyAskThread.mockImplementation(async () => ({ ...detail({ status: 'Open' }), messages: [...detail().messages, { id: 'm2', kind: 'reply', body: 'Escondido, please.', author: ME, authorName: 'Val Viewer', at: '2026-10-15T16:00:00Z' }] }));
    render(<AskAccountantTab />);
    fireEvent.click((await screen.findByText('Which property is this for?')).closest('tr'));
    const panel = await screen.findByRole('dialog', { name: 'Ask My Accountant Question' });
    await within(panel).findByRole('list', { name: 'Thread' });
    expect(within(panel).getByRole('button', { name: 'Open Journal Entry' })).toBeTruthy();
    expect(within(panel).queryByText('Open')).toBeNull();      // the status word that read as a dead button (Neil, 12/22/2026)
    expect(within(panel).getByRole('button', { name: 'Resolve' })).toBeTruthy();     // the asker may resolve
    const box = within(panel).getByRole('textbox', { name: 'Reply' });
    fireEvent.change(box, { target: { value: 'Escondido, please.' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(api.replyAskThread).toHaveBeenCalledWith('T1', 'Escondido, please.'));
    expect(await within(panel).findByText('Escondido, please.')).toBeTruthy();
    expect(box.value).toBe('');
    await waitFor(() => expect(api.getAskItems).toHaveBeenCalledTimes(2));            // the list follows
  });

  it('resolves a reclassed line in one click', async () => {
    api.getAskItems.mockImplementation(async () => ({ ...items(), rows: [thread({ reclassed: true })], counts: { Open: 1, Answered: 0, Resolved: 0, All: 1 } }));
    api.getAskThread.mockImplementation(async () => detail({ reclassed: true }));
    api.resolveAskThread.mockImplementation(async () => detail({ status: 'Resolved', reclassed: true }));
    render(<AskAccountantTab />);
    const tr = (await screen.findByText('Which property is this for?')).closest('tr');
    expect(within(tr).getByText('Reclassed')).toBeTruthy();
    fireEvent.click(tr);
    const panel = await screen.findByRole('dialog', { name: 'Ask My Accountant Question' });
    const note = await within(panel).findByRole('note');
    fireEvent.click(within(note).getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(api.resolveAskThread).toHaveBeenCalledWith('T1', { movedToAccount: '' }));
  });

  it('asks about an AMA line nobody asked about yet', async () => {
    api.askAccountant.mockImplementation(async (b) => ({ ...detail(), id: 'T9', lineId: b.lineId }));
    render(<AskAccountantTab />);
    fireEvent.click((await screen.findByText('Unknown deposit')).closest('tr'));
    // Asked in the slide-out itself (Neil, 12/22/2026): no second window.
    const panel = await screen.findByRole('dialog', { name: 'Ask My Accountant Question' });
    expect(within(panel).getByTestId('ama-sentence').textContent).toBe('(40.00) on 09/20/2026, nobody has asked about it yet.');
    fireEvent.change(within(panel).getByLabelText('Question'), { target: { value: 'What is this deposit?' } });
    await waitFor(() => expect(within(panel).getByLabelText('Accountant')).toHaveTextContent('Ann Accountant'));
    fireEvent.click(within(panel).getByRole('button', { name: 'Ask My Accountant' }));
    await waitFor(() => expect(api.askAccountant).toHaveBeenCalledWith(expect.objectContaining({ lineId: 'L2', entityCode: '56000', question: 'What is this deposit?', accountant: ACCT, credit: 40 })));
  });

  it('filters by whose and by text, and builds the export', () => {
    const rows = items().rows;
    expect(visibleRows(rows, { status: 'All', mine: 'asked', me: ME }).map((r) => r.id)).toEqual(['T1', 'T2', 'T3']);
    expect(visibleRows(rows, { status: 'All', mine: 'assigned', me: ACCT }).map((r) => r.id)).toEqual(['T1', 'T2', 'T3']);
    expect(visibleRows(rows, { status: 'All', text: 'deposit' }).map((r) => r.id)).toEqual(['line:L2']);
    const t = exportTable(rows, { from: '2025-10-15', to: '2026-10-15' });
    // 12/14/2026 (Neil): what the line is, then its Amount and Pick GL Account,
    // the other dimensions, the note and the question; the hidden ones last.
    expect(t.columns.map((c) => c.label)).toEqual(['Date', 'Source Account', 'Description', 'Location', 'Vendor', 'Customer', 'Amount', 'Pick GL Account', 'Department', 'Employee',
      'Project-Job', 'Item', 'Note', 'Who Should Answer', 'Question', 'Asked By', 'Accountant', 'Status', 'Last Reply', 'Memo', 'Custom', 'Entry', 'Doc No', 'Journal', 'Debit', 'Credit']);
    const col = (label) => t.columns.findIndex((c) => c.label === label);
    expect(['Date', 'Description', 'Amount', 'Question', 'Asked By', 'Location', 'Entry'].map((l) => t.rows[0][col(l)])).toEqual(['09/15/2026', 'Home Depot card', 125, 'Which property is this for?', 'Val Viewer', '15000', 'GJ-100']);
    const withSide = { ...rows[0], note: 'Laborers', otherSide: { shown: [], all: [{ accountNo: '11000', accountTitle: 'Chase Checking', amount: -125 }] }, reclass: { toAccount: '61000', status: 'Awaiting Bookkeeper' } };
    const out = exportTable([withSide], { from: '2025-10-15', to: '2026-10-15' }).rows[0];
    expect(['Source Account', 'Note', 'Pick GL Account'].map((l) => out[col(l)])).toEqual(['11000 Chase Checking', 'Laborers', '61000 Awaiting Bookkeeper']);
    expect(visibleRows([withSide, rows[1]], { status: 'All', mine: 'awaiting' }).map((r) => r.id)).toEqual(['T1']);
    expect(visibleRows([withSide, rows[1]], { status: 'All', text: 'chase' }).map((r) => r.id)).toEqual(['T1']);
  });

  // Oct 22 (Priyanka): the export and the screen read the ledger LINE memo
  // (what Intacct's AMA report shows), with the Department, Vendor and Custom
  // columns beside it. 12/02/2026: the line memo is its own Memo column and
  // Description is the entry's.
  it('exports the line memo with Department, Vendor and Custom', () => {
    const r = thread({ description: 'Credit card transactions(Bank-AMEX Amazon): Batch Summary Entry', memo: 'Charge Card Transaction - GG - Amex - 1009: NEIL KADAKIA 1058 AMAZON MARKETPLACE',
      department: '200 Operations', vendor: 'V00225 Amazon', custom: 'P7 Escondido' });
    expect(lineText(r)).toMatch(/^Charge Card Transaction/);
    const t = exportTable([r], { from: '2026-09-01', to: '2026-09-30' });
    const col = (label) => t.columns.findIndex((c) => c.label === label);
    // The Description column says what the line says (12/14/2026): a card charge's own words, never the batch title.
    expect(['Memo', 'Description', 'Department', 'Vendor', 'Custom', 'Amount'].map((l) => t.rows[0][col(l)])).toEqual(['Charge Card Transaction - GG - Amex - 1009: NEIL KADAKIA 1058 AMAZON MARKETPLACE',
      'Charge Card Transaction - GG - Amex - 1009: NEIL KADAKIA 1058 AMAZON MARKETPLACE', '200 Operations', 'V00225 Amazon', 'P7 Escondido', 125]);
    expect(lineText({ description: 'Only the entry', memo: '' })).toBe('Only the entry');
    // 12/18/2026 (Priyanka): the summary line has no memo; the card charge's words come beside it.
    const charge = thread({ description: 'Credit card transactions(Bank-AMEX Amazon): Batch Summary Entry', memo: '', cardMemo: 'NEIL KADAKIA 1058 AMAZON MARKETPLACE' });
    const c = exportTable([charge], { from: '2026-04-01', to: '2026-04-30' });
    expect(['Memo', 'Description'].map((l) => c.rows[0][c.columns.findIndex((x) => x.label === l)])).toEqual(['NEIL KADAKIA 1058 AMAZON MARKETPLACE', 'NEIL KADAKIA 1058 AMAZON MARKETPLACE']);
  });

  // Oct 22 (Neil: "critical"): a filter box at the top of every column; they stack.
  it('filters by column, amounts with operators, and stacks the filters', () => {
    const rows = [thread({ id: 'A', amount: 125, vendor: 'V1 Amazon', date: '2025-12-02' }), thread({ id: 'B', amount: -40, vendor: 'V2 Home Depot', date: '2026-09-15' }),
      thread({ id: 'C', amount: 5000, vendor: 'V1 Amazon', status: 'Answered', date: '2026-09-20' })];
    expect(columnFilter(rows, {}).map((r) => r.id)).toEqual(['A', 'B', 'C']);
    expect(columnFilter(rows, { vendor: 'amazon' }).map((r) => r.id)).toEqual(['A', 'C']);
    expect(columnFilter(rows, { amount: { op: '>', a: '100' } }).map((r) => r.id)).toEqual(['A', 'C']);
    expect(columnFilter(rows, { amount: { op: 'between', a: '100', b: '200' } }).map((r) => r.id)).toEqual(['A']);
    expect(columnFilter(rows, { amount: { op: '=', a: '40' } }).map((r) => r.id)).toEqual(['B']);
    expect(columnFilter(rows, { vendor: 'amazon', amount: { op: '<', a: '1000' } }).map((r) => r.id)).toEqual(['A']);
    expect(columnFilter(rows, { date: '09/2026' }).map((r) => r.id)).toEqual([]);
    expect(columnFilter(rows, { date: '/2026' }).map((r) => r.id)).toEqual(['B', 'C']);
    expect(columnFilter(rows, { status: 'answered' }).map((r) => r.id)).toEqual(['C']);
    expect(columnFilter(rows, { askedBy: 'val' }).length).toBe(3);
    expect(columnFiltering({ vendor: '  ' })).toBe(false);
    expect(columnFiltering({ amount: { op: '>', a: '' } })).toBe(false);
    expect(columnFiltering({ amount: { op: '>', a: '1' } })).toBe(true);
  });

  it('filters the grid from the box under a column header, and clears them', async () => {
    render(<AskAccountantTab />);
    await screen.findByText('Which property is this for?');
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Description' }), { target: { value: 'deposit' } });
    expect(screen.queryByText('Which property is this for?')).toBeNull();
    expect(screen.getByText('Unknown deposit')).toBeTruthy();
    counted('Open', 1);       // the counts follow the filters
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Amount' }), { target: { value: '41' } });
    expect(screen.getByText(/Nothing here matches/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear Column Filters' }));
    expect(screen.getByText('Which property is this for?')).toBeTruthy();
  });

  // Oct 22 (Urmi): the period is the line's date; the questions it leaves out
  // are counted, with a way to include them.
  it('says how many questions are outside the period and widens it', async () => {
    api.getAskItems.mockImplementation(async ({ from, to }) => ({ ...items(), from, to, outside: from <= '2025-03-04' ? { count: 0 } : { count: 2, open: 1, earliest: '2025-03-04', latest: '2025-12-01' } }));
    render(<AskAccountantTab />);
    const note = await screen.findByText(/2 questions are on lines dated outside/);
    expect(note.textContent).toMatch(/1 not resolved/);
    fireEvent.click(screen.getByRole('button', { name: 'Include Them' }));
    await waitFor(() => expect(api.getAskItems).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2025-03-04' })));
    await waitFor(() => expect(screen.queryByText(/questions are on lines dated outside/)).toBeNull());
  });

  // The bell's "Open AMA" (Priyanka, 10/15: the page disappeared): the
  // question it names opens on the AMA tab - from the note left for a tab
  // still loading, or the live event for one already up.
  it('opens the question the bell names, mounted or not', async () => {
    setPendingOpen('amaThread', 'T2');
    api.getAskThread.mockImplementation(async (id) => detail({ id, question: id === 'T2' ? 'Capitalize?' : 'Moved yet?' }));
    render(<AskAccountantTab />);
    const panel = await screen.findByRole('dialog', { name: 'Ask My Accountant Question' });
    await waitFor(() => expect(api.getAskThread).toHaveBeenCalledWith('T2'));
    expect(await within(panel).findByRole('list', { name: 'Thread' })).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Ask My Accountant Question' })).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent('nexus:open-ama-thread', { detail: { id: 'T3' } })); });
    expect(await screen.findByRole('dialog', { name: 'Ask My Accountant Question' })).toBeTruthy();
    await waitFor(() => expect(api.getAskThread).toHaveBeenCalledWith('T3'));
  });

  it('shows the editor the settings and a plain error', async () => {
    api.getAskItems.mockImplementationOnce(async () => { throw new Error('Accounting service: timeout'); });
    render(<AskAccountantTab canEdit />);
    expect(await screen.findByText('Accounting service: timeout')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await screen.findByText('Which property is this for?');
    fireEvent.click(screen.getByRole('button', { name: /Settings/ }));
    expect(await screen.findByRole('dialog', { name: 'AMA Settings' })).toBeTruthy();
    expect(screen.getByText(/Find them by title/)).toBeTruthy();
  });

  // Chat triage 10/27, item 04 (Urmi): Current Month / Previous Month / Custom,
  // Previous Month the first time, then the person's last choice.
  it('works out the periods, Previous Month by default', () => {
    const oct = new Date(2026, 9, 27);
    expect(periodRange(undefined, oct)).toEqual({ key: 'previous', from: '2026-09-01', to: '2026-09-30' });
    expect(periodRange({ key: 'current' }, oct)).toEqual({ key: 'current', from: '2026-10-01', to: '2026-10-31' });
    expect(periodRange({ key: 'previous' }, new Date(2026, 0, 5))).toEqual({ key: 'previous', from: '2025-12-01', to: '2025-12-31' });
    expect(periodRange({ key: 'previous' }, new Date(2028, 2, 1))).toEqual({ key: 'previous', from: '2028-02-01', to: '2028-02-29' });
    expect(periodRange({ key: 'custom', from: '2026-01-20', to: '2026-03-31' }, oct)).toEqual({ key: 'custom', from: '2026-01-20', to: '2026-03-31' });
    expect(periodRange({ key: 'custom', from: '2026-03-31', to: '2026-01-20' }, oct)).toEqual({ key: 'custom', from: '2026-01-20', to: '2026-03-31' });
    expect(periodRange({ key: 'custom' }, oct)).toEqual({ key: 'custom', from: '2026-09-01', to: '2026-09-30' });
    expect(periodRange({ key: 'nonsense' }, oct).key).toBe('previous');
  });

  it('opens on Previous Month, follows the pick, and remembers it', async () => {
    const prev = periodRange(undefined);
    const { unmount } = render(<AskAccountantTab />);
    await screen.findByText('Which property is this for?');
    expect(api.getAskItems).toHaveBeenLastCalledWith(expect.objectContaining({ from: prev.from, to: prev.to }));
    expect(screen.getByRole('button', { name: 'Period' }).textContent).toMatch(/Previous Month/);
    pickPeriod('Current Month');
    const cur = periodRange({ key: 'current' });
    await waitFor(() => expect(api.getAskItems).toHaveBeenLastCalledWith(expect.objectContaining({ from: cur.from, to: cur.to })));
    // Custom: MM/DD/YYYY boxes on every computer, starting from the range on screen.
    pickPeriod('Custom');
    expect(screen.getByTitle('Lines dated from').textContent).toContain(`${cur.from.slice(5, 7)}/01/${cur.from.slice(0, 4)}`);
    expect(screen.getByTitle('Lines dated to')).toBeTruthy();
    expect(document.querySelector('input[type="date"]')).toBeNull();
    // The choice is the person's: saved with their layout, back on the next visit.
    await waitFor(() => expect(api.saveAccountingPrefs).toHaveBeenCalledWith(expect.objectContaining({ amaPeriod: expect.objectContaining({ key: 'custom' }) })), { timeout: 3000 });
    unmount();
    resetAccountingPrefs();
    render(<AskAccountantTab />);
    await screen.findByText('Which property is this for?');
    expect(screen.getByRole('button', { name: 'Period' }).textContent).toMatch(/Custom/);
  });

  // Item 05 (Urmi): Amount, Question and Asked By next to Date and
  // Description. Full Width is Accounting's, beside the ledger search
  // (12/14/2026) - never a button of this tab's own.
  it('puts Amount, Question and Asked By first and leaves Full Width to the module', async () => {
    render(<AskAccountantTab />);
    await screen.findByText('Which property is this for?');
    const heads = screen.getAllByRole('columnheader').map((h) => h.getAttribute('aria-label') || h.textContent);
    expect(heads.slice(0, 8)).toEqual(['Date', 'Source Account', 'Description', 'Location', 'Vendor', 'Customer', 'Amount', 'Pick GL Account']);
    expect(screen.queryByRole('button', { name: /Full (Screen|Width)/ })).toBeNull();
  });

  // Item 06 (Urmi, Vinod): one line per card charge; a question asked on the
  // batch summary line stays, flagged, and moves to the right charge.
  it('lists card charges and moves a question from the batch summary line to a charge', async () => {
    const charge = (id, amount, memo) => ({ lineId: id, lineNo: '', date: '2026-01-20', entryNo: 'IA-973886', accountNo: '63501', description: 'Credit card transactions(Bank-AMEX Amazon): 2026/01/20 Batch Summary Entry',
      memo, party: 'American Express', department: '1000 Administration', vendor: 'V00225 American Express', custom: '', debit: amount, credit: 0, amount });
    const c1 = charge('cc:973886:8001', 26.92, 'Charge Card Transaction - American Express: ARCHANA KADAKIA 1006 AMAZON.COM AMZN.COM/BILL WA');
    const c2 = charge('cc:973886:8002', 20.69, 'Charge Card Transaction - American Express: ARCHANA KADAKIA 1006 AMAZON MARKETPLACE NAMZN.COM/BILL WA');
    const summaryQ = thread({ entryNo: 'IA-973886', accountNo: '63501', date: '2026-01-20', debit: 47.61, amount: 47.61, description: c1.description, question: 'Whose card?', needsRelink: true, splitInto: [c1, c2] });
    const chargeLine = { ...line, ...charge('cc:1:1', 12.38, 'Charge Card Transaction - GG - Amex - 1009: NEIL KADAKIA 1058 MARKET AT THE RAINBOW'), id: 'line:cc:1:1', kind: 'line', charge: true };
    api.getAskItems.mockImplementation(async () => ({ ...items(), accounts: [{ code: '63501', title: 'Ask My Accountant' }], rows: [summaryQ, chargeLine], counts: { Open: 2, Answered: 0, Resolved: 0, All: 2 } }));
    api.getAskThread.mockImplementation(async () => detail({ question: 'Whose card?' }));
    api.relinkAskThread.mockImplementation(async () => detail({ question: 'Whose card?', lineId: c1.lineId, debit: 26.92, amount: 26.92 }));
    render(<AskAccountantTab />);
    expect(await screen.findByText(/MARKET AT THE RAINBOW/)).toBeTruthy();
    const tr = screen.getByText('Whose card?').closest('tr');
    expect(within(tr).getByText('Split: 2 Charges')).toBeTruthy();
    fireEvent.click(tr);
    const panel = await screen.findByRole('dialog', { name: 'Ask My Accountant Question' });
    const box = within(panel).getByRole('note', { name: 'Card charges' });
    expect(within(box).getByText(/AMAZON MARKETPLACE/)).toBeTruthy();
    expect(within(box).getByText('20.69')).toBeTruthy();
    fireEvent.click(within(box).getByRole('button', { name: /Move the question to .*AMAZON\.COM/ }));
    await waitFor(() => expect(api.relinkAskThread).toHaveBeenCalledWith('T1', c1));
    await waitFor(() => expect(api.getAskItems).toHaveBeenCalledTimes(2));            // the list follows
  });

  // Neil's review (Oct 20): a person limited to certain entities could not save
  // AMA Settings once an Every Entity accountant existed - the dialog re-sent
  // the '' key, which only unlimited editors may set.
  const OTHER = 'other.acct@greensglobal.com';
  const settingsWith = () => ({ configured: ['99999'], accountants: { '': [{ email: ACCT, name: 'Ann Accountant' }], '15000': [{ email: OTHER, name: 'Otto Other' }] } });
  const ents = [{ code: '15000', name: 'Greens Escondido, LLC.' }];

  it('a limited editor saves only the entities they may edit', async () => {
    render(<SettingsDialog settings={settingsWith()} entities={ents} limited onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByText(/Every Entity: Ann Accountant/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAskSettings).toHaveBeenCalled());
    const body = api.saveAskSettings.mock.calls[0][0];
    expect(body).toEqual({ accountants: { '15000': [OTHER] } });
    expect('' in body.accountants).toBe(false);
  });

  it('an unlimited editor still saves the Every Entity accountants and the accounts', async () => {
    render(<SettingsDialog settings={settingsWith()} entities={ents} limited={false} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.queryByText(/Every Entity: Ann Accountant/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAskSettings).toHaveBeenCalled());
    expect(api.saveAskSettings.mock.calls[0][0]).toEqual({ accounts: ['99999'], accountants: { '': [ACCT], '15000': [OTHER] }, bookkeepers: [], closedThrough: '' });
  });

  // CR-13: the bookkeepers are kept with the settings; the server's own list
  // shows while none is set here and is never re-sent as if picked.
  it('keeps the bookkeepers list', async () => {
    const s = { ...settingsWith(), bookkeepers: [{ email: ACCT, name: 'Ann Accountant' }], bookkeepersFromEnv: false };
    render(<SettingsDialog settings={s} entities={ents} limited={false} onClose={() => {}} onSaved={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText(/^Bookkeeper 1:/)).toHaveTextContent('Ann Accountant'));
    fireEvent.click(screen.getByRole('button', { name: /Add Bookkeeper/ }));
    fireEvent.click(screen.getByLabelText(/^Bookkeeper 2:/));
    fireEvent.change(screen.getByPlaceholderText('Search people…'), { target: { value: 'val' } });
    fireEvent.click(within(screen.getByRole('listbox')).getByText('Val Viewer'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAskSettings).toHaveBeenCalled());
    expect(api.saveAskSettings.mock.calls[0][0].bookkeepers).toEqual([ACCT, ME]);
  });

  it('shows the server list of bookkeepers without sending it back', async () => {
    const s = { ...settingsWith(), bookkeepers: [{ email: ACCT, name: 'Ann Accountant' }], bookkeepersFromEnv: true };
    render(<SettingsDialog settings={s} entities={ents} limited={false} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByText(/From the server's settings: Ann Accountant/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAskSettings).toHaveBeenCalled());
    expect(api.saveAskSettings.mock.calls[0][0].bookkeepers).toEqual([]);
  });
});
