import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// The ledger lines after the readability pass (Neil, 12/09/2026): a column
// with nothing in these lines folds away - and so does Account when every
// line is one account's - with ONE line over the grid that says which and
// brings them back. Nothing is removed: Date, Entry and the amounts always
// stay, a column being filtered or sorted stays, and the Columns menu still
// decides what the view keeps.
//
// jsdom lays nothing out, so pinning Debit / Credit / Balance to the right
// edge (which needs the box's measured width) is not driven here - that is
// checked in a real browser.

const line = {
  line_id: 'l1', entry_id: 'e1', entry_no: 'IA-1293173', entry_date: '2026-08-19', description: 'Amazon Marketplace Pay - Mop stainless steel',
  doc: 'INV-77', journal: 'CCJ', gl_code: '71100', account_name: 'General', location: '12000', location_name: 'Greens Global, Inc.',
  department: '9500', department_name: 'Personal', vendor_id: 'V00225', vendor_name: 'American Express', customer_id: '', customer_name: '',
  employee_id: '', employee_name: '', memo: 'Amazon Marketplace Pay', project_id: 'C-10', project_name: 'Valley Center', item_id: '', item_name: '',
  debit: 22.46, credit: 0,
};
const one = { rows: [line], total: 1, debit: 22.46, credit: 0, facets: {} };

vi.mock('../../api', () => ({
  api: {
    searchAccountingLedger: vi.fn(),
    getAccountingEntry: vi.fn(async () => ({ entry: { id: 'e1', entry_no: 'IA-1293173', entry_date: '2026-08-19', narration: '', posted_at: '2026-08-20' }, lines: [], intacct: [], totals: { debit: 22.46, credit: 0 }, path: '/finance/ledgers/entry/e1' })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async (prefs) => ({ prefs })),
  },
}));

import LedgerSearch, { LINE_COLUMNS, foldLineColumns, foldLineText } from './LedgerSearch';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  localStorage.clear(); resetAccountingPrefs(); vi.clearAllMocks();
  api.searchAccountingLedger.mockImplementation(async () => one);
});
afterEach(() => { vi.restoreAllMocks(); });
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

// The first header row only: the filter row under it holds the amount operators.
const headers = () => within(document.querySelector('.acct-lines thead tr')).getAllByRole('columnheader').map((h) => h.textContent).filter(Boolean);
const foldLine = () => screen.getByTestId('ledger-fold-line');
const col = (key) => LINE_COLUMNS.find((c) => c.key === key);
const cols = (...keys) => keys.map(col);
const labels = (list) => list.map((c) => c.label);
const GRID = cols('date', 'entry', 'doc', 'account', 'description', 'entity', 'vendor', 'customer', 'item', 'employee', 'department', 'journal', 'debit', 'credit');
const props = { entities: [], entityName: 'All Entities', onClose: () => {}, onClearDrill: () => {} };

describe('foldLineColumns', () => {
  it('folds the text columns that are empty on every line', () => {
    const fold = foldLineColumns(GRID, [line, { ...line, line_id: 'l2', doc: '' }]);
    expect(labels(fold.empty)).toEqual(['Customer', 'Item', 'Employee']);
    expect(fold.account).toBeNull();
    expect(fold.accountText).toBe('');
    // One line with something in the column keeps it.
    expect(labels(foldLineColumns(GRID, [line, { ...line, line_id: 'l2', customer_id: 'C1', customer_name: 'Acme' }]).empty)).toEqual(['Item', 'Employee']);
  });

  it('never folds Date, Entry or an amount column, even with nothing in them', () => {
    const bare = { line_id: 'x', gl_code: '', account_name: '', debit: 0, credit: 0 };
    const fold = foldLineColumns([...GRID, col('balance')], [bare]);
    const gone = labels(fold.empty);
    ['Date', 'Entry', 'Account', 'Debit', 'Credit', 'Balance'].forEach((h) => expect(gone).not.toContain(h));
    expect(gone).toEqual(['Doc No', 'Description', 'Entity', 'Vendor', 'Customer', 'Item', 'Employee', 'Department', 'Journal']);
  });

  it('folds Account only for one account whose every line is that account', () => {
    const rows = [line, { ...line, line_id: 'l2' }];
    expect(foldLineColumns(GRID, rows).account).toBeNull();
    const fold = foldLineColumns(GRID, rows, { oneAccount: true });
    expect(fold.account).toBe(col('account'));
    expect(fold.accountText).toBe('71100 General');
    // Two accounts in the lines: the column says something, so it stays.
    const mixed = foldLineColumns(GRID, [line, { ...line, line_id: 'l2', gl_code: '63203', account_name: 'Fuel' }], { oneAccount: true });
    expect(mixed.account).toBeNull();
    expect(mixed.accountText).toBe('');
  });

  it('keeps a column the person is filtering or sorting by', () => {
    const fold = foldLineColumns(GRID, [line], { oneAccount: true, busy: (c) => c.key === 'customer' || c.key === 'account' });
    expect(labels(fold.empty)).toEqual(['Item', 'Employee']);
    expect(fold.account).toBeNull();
  });

  it('folds nothing when there are no lines', () => {
    expect(foldLineColumns(GRID, [], { oneAccount: true })).toEqual({ empty: [], account: null, accountText: '' });
    expect(foldLineColumns(GRID, null)).toEqual({ empty: [], account: null, accountText: '' });
  });
});

describe('foldLineText', () => {
  const none = { empty: [], account: null, accountText: '' };

  it('says nothing when nothing folds', () => {
    expect(foldLineText(none)).toBe('');
  });

  it('counts the empty columns in words, one or several', () => {
    expect(foldLineText({ ...none, empty: cols('item') })).toBe('Folded away: 1 column with nothing in these lines (Item).');
    expect(foldLineText({ ...none, empty: cols('doc', 'customer', 'item', 'employee', 'department') }))
      .toBe('Folded away: 5 columns with nothing in these lines (Doc No, Customer, Item, Employee, Department).');
  });

  it('names the account, alone or joined to the empty columns with "and"', () => {
    const acct = { account: col('account'), accountText: '40106 Propane' };
    expect(foldLineText({ ...none, ...acct })).toBe('Folded away: Account (every line is 40106 Propane).');
    const both = foldLineText({ ...acct, empty: cols('customer', 'item') });
    expect(both).toBe('Folded away: Account (every line is 40106 Propane) and 2 columns with nothing in these lines (Customer, Item).');
    // Plain hyphens only in copy - never an em or en dash.
    expect(both).not.toMatch(/[–—]/);
  });
});

describe('LedgerSearch: the fold line', () => {
  const EMPTY = ['Customer', 'Item', 'Employee'];

  it('folds the columns with nothing in these lines, and one line brings them back', async () => {
    render(<LedgerSearch term="amazon" {...props} />);
    await screen.findByText('Amazon Marketplace Pay - Mop stainless steel');
    expect(headers()).toEqual(['Date', 'Entry', 'Doc No', 'Account', 'Description', 'Entity', 'Vendor', 'Department', 'Journal', 'Debit', 'Credit']);
    expect(foldLine().textContent).toMatch(/^Folded away: 3 columns with nothing in these lines \(Customer, Item, Employee\)\./);
    // The filter row follows the headings: no box for a folded column.
    expect(screen.queryByLabelText('Filter Customer')).toBeNull();

    fireEvent.click(within(foldLine()).getByRole('button', { name: 'Show All Columns' }));
    EMPTY.forEach((h) => expect(headers()).toContain(h));
    expect(headers()).toEqual(labels(GRID));
    expect(foldLine().textContent).toMatch(/^Every column is shown\./);
    expect(screen.getByLabelText('Filter Customer')).toBeTruthy();

    fireEvent.click(within(foldLine()).getByRole('button', { name: 'Fold the Empty Ones' }));
    EMPTY.forEach((h) => expect(headers()).not.toContain(h));
    expect(within(foldLine()).getByRole('button', { name: 'Show All Columns' })).toBeTruthy();
  });

  it('keeps a column drawn while something is typed under it', async () => {
    render(<LedgerSearch term="amazon" {...props} />);
    await screen.findByText('Amazon Marketplace Pay - Mop stainless steel');
    fireEvent.click(within(foldLine()).getByRole('button', { name: 'Show All Columns' }));
    fireEvent.change(screen.getByLabelText('Filter Customer'), { target: { value: 'acme' } });
    await waitFor(() => expect(JSON.parse(api.searchAccountingLedger.mock.calls.at(-1)[0].cols || '{}')).toEqual({ customer: 'acme' }), { timeout: 2000 });
    // Show All Columns is for the search, not for one filter: typing under a
    // heading must not fold the columns just asked for.
    await new Promise((r) => setTimeout(r, 450));
    expect(headers()).toContain('Item');
    expect(headers()).toContain('Employee');
    expect(foldLine().textContent).toMatch(/^Every column is shown\./);
    // Folding again leaves the column being filtered in view.
    fireEvent.click(within(foldLine()).getByRole('button', { name: 'Fold the Empty Ones' }));
    expect(headers()).not.toContain('Item');
    expect(headers()).toContain('Customer');
    expect(headers()).not.toContain('Employee');
    expect(screen.getByLabelText('Filter Customer').value).toBe('acme');
    expect(foldLine().textContent).toMatch(/^Folded away: 2 columns with nothing in these lines \(Item, Employee\)\./);
  });

  it('asks again on a new search: Show All Columns is for the search on screen', async () => {
    const { rerender } = render(<LedgerSearch term="amazon" {...props} />);
    await screen.findByText('Amazon Marketplace Pay - Mop stainless steel');
    fireEvent.click(within(foldLine()).getByRole('button', { name: 'Show All Columns' }));
    expect(headers()).toContain('Customer');
    rerender(<LedgerSearch term="mop" {...props} />);
    await waitFor(() => expect(api.searchAccountingLedger.mock.calls.at(-1)[0]).toMatchObject({ q: 'mop' }), { timeout: 2000 });
    await waitFor(() => expect(headers()).not.toContain('Customer'), { timeout: 2000 });
    expect(within(foldLine()).getByRole('button', { name: 'Show All Columns' })).toBeTruthy();
  });

  it('draws nothing when every column has something to say', async () => {
    api.searchAccountingLedger.mockImplementation(async () => ({ ...one, rows: [{ ...line, customer_id: 'C1', customer_name: 'Acme', item_id: 'IT-1', item_name: 'Supplies', employee_id: 'E-1', employee_name: 'Dana Lee' }] }));
    render(<LedgerSearch term="amazon" {...props} />);
    await screen.findByText('Amazon Marketplace Pay - Mop stainless steel');
    expect(headers()).toEqual(labels(GRID));
    expect(screen.queryByTestId('ledger-fold-line')).toBeNull();
  });

  it('is its own line, never one of the notes', async () => {
    render(<LedgerSearch term="amazon" {...props} />);
    await screen.findByText('Amazon Marketplace Pay - Mop stainless steel');
    expect(foldLine().getAttribute('role')).toBeNull();
    expect(foldLine().className).toBe('acct-fold-line');
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('is not drawn on a phone, where a line is a card', async () => {
    const real = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ ...real(q), matches: q === '(max-width: 640px)' }));
    render(<LedgerSearch term="amazon" {...props} />);
    await screen.findByText('Amazon Marketplace Pay - Mop stainless steel');
    expect(document.querySelector('table.acct-lines')).toBeNull();
    expect(screen.queryByTestId('ledger-fold-line')).toBeNull();
  });
});

describe('LedgerSearch: the grid itself', () => {
  it('carries the ledger classes, and Date is wide enough for a full date', async () => {
    render(<LedgerSearch term="amazon" {...props} />);
    await screen.findByText('Amazon Marketplace Pay - Mop stainless steel');
    const table = document.querySelector('[data-testid="ledger-lines-box"] table');
    ['acct-lines', 'acct-ledger', 'acct-sticky-head'].forEach((c) => expect(table.classList.contains(c)).toBe(true));
    expect(col('date').width).toBe(104);
    expect(headers()[0]).toBe('Date');
    expect(table.querySelector('colgroup col').style.width).toBe('104px');
    // One <col> per heading drawn, plus the Ask cell.
    expect(table.querySelectorAll('colgroup col')).toHaveLength(headers().length + 1);
  });
});

describe('LedgerSearch: one account\'s lines', () => {
  it('folds Account, names the account on the fold line, and keeps the running Balance last', async () => {
    // The ledger hands them back newest first; the balance still runs from the oldest.
    const fuel = [
      { ...line, gl_code: '63203', account_name: 'Fuel', line_id: 'f3', entry_id: 'e3', entry_no: 'GJ-2521', entry_date: '2026-01-26', description: 'Fuel for company vehicle', debit: 80.07 },
      { ...line, gl_code: '63203', account_name: 'Fuel', line_id: 'f2', entry_id: 'e2', entry_no: 'GJ-2268', entry_date: '2026-01-12', description: 'Fuel for vehicle', debit: 62 },
      { ...line, gl_code: '63203', account_name: 'Fuel', line_id: 'f1', entry_id: 'e1', entry_no: 'GJ-2202', entry_date: '2026-01-05', description: 'Pala Vista Gas', debit: 20 },
    ];
    api.searchAccountingLedger.mockImplementation(async () => ({ rows: fuel, total: 3, debit: 162.07, credit: 0, facets: {} }));
    render(<LedgerSearch term="" {...props} drill={{ account: '63203', accountName: 'Fuel', from: '2026-01-01', to: '2026-12-31', book: 'accrual' }} />);
    await screen.findByText('Pala Vista Gas');

    expect(headers()).not.toContain('Account');
    expect(foldLine().textContent).toMatch(/^Folded away: Account \(every line is 63203 Fuel\) and 3 columns with nothing in these lines \(Customer, Item, Employee\)\./);
    // The amounts end the row, Balance last, and the totals row closes on it
    // (the cell after it is the Ask button's).
    expect(headers().slice(-3)).toEqual(['Debit', 'Credit', 'Balance']);
    const at = headers().indexOf('Description');
    expect([...document.querySelectorAll('.acct-lines tbody tr.acct-line-opens')].map((tr) => tr.children[at].textContent)).toEqual(['Pala Vista Gas', 'Fuel for vehicle', 'Fuel for company vehicle']);
    const balanceOf = (text) => screen.getByText(text).closest('tr').querySelector('td:nth-last-child(2)').textContent;
    expect(balanceOf('Pala Vista Gas')).toBe('20.00');
    expect(balanceOf('Fuel for company vehicle')).toBe('162.07');
    expect(document.querySelector('.acct-grand td:nth-last-child(2)').textContent).toBe('162.07');

    // Show All Columns brings Account back where Intacct has it.
    fireEvent.click(within(foldLine()).getByRole('button', { name: 'Show All Columns' }));
    expect(headers().slice(0, 4)).toEqual(['Date', 'Entry', 'Doc No', 'Account']);
    expect(headers().at(-1)).toBe('Balance');
    expect([...document.querySelectorAll('.acct-lines tbody tr.acct-line-opens')].map((tr) => tr.children[3].textContent)).toEqual(['63203Fuel', '63203Fuel', '63203Fuel']);   // code and name are two spans
  });
});
