// A job's budget, line by line (Neil, 11/28/2026 - the development money
// plan): the lines table on the Money tab (what is kept beside what is
// posted, Over in words, cost with no line shown), the line sheet (a new
// amount asks why, Void is held) and a budget pasted from a spreadsheet.
// The rules live on the server (backend/test_construction_budget.py).
// Every figure below is made up for the test.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {
  addBudgetLine: vi.fn(async () => ({ ok: true, id: 'b9' })), addBudgetLines: vi.fn(async () => ({ ok: true, ids: ['a', 'b'] })),
  updateBudgetLine: vi.fn(async () => ({ ok: true })), getJobCostCodes: vi.fn(async () => ({ codes: [{ code: '02-100', name: 'Sitework', onJob: true }] })),
  getAccountingPrefs: vi.fn(async () => ({ prefs: {} })), saveAccountingPrefs: vi.fn(async () => ({})),
} }));
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true), alert: vi.fn() } }));

const { api } = await import('../../api');
const { default: BudgetLines } = await import('./BudgetLines');
const { default: BudgetLineSheet } = await import('./BudgetLineSheet');
const { parseBudgetPaste, overWords, overWhy } = await import('../lib/budget');

const SITE = { id: 'b1', code: '02-100', label: 'Sitework', originalAmount: 40000, amount: 46000, notes: 'See the geotech report', committed: 45000, actual: 30000, left: 16000, over: 0, key: '02-100', accounts: [{ account_no: '17100', title: 'Construction in Progress', amount: 30000 }] };
const CONC = { id: 'b2', code: '03-300', label: 'Concrete', originalAmount: 10000, amount: 10000, notes: '', committed: 0, actual: 12000, left: -2000, over: 2000, key: '03-300', accounts: [{ account_no: '17100', title: 'Construction in Progress', amount: 12000 }] };
const CONT = { id: 'b3', code: '', label: 'Contingency', originalAmount: 5000, amount: 5000, notes: '', committed: 0, actual: 0, left: 5000, over: 0, key: '', accounts: [] };
const BUDGET = {
  rows: [SITE, CONC, CONT], by: 'item',
  notIn: [{ code: '16-000', label: '16-000', actual: 0, committed: 2000, key: '', accounts: [] },
    { code: '', label: 'No Cost Code', actual: 500, committed: 0, key: '-', accounts: [{ account_no: '61000', title: 'Permits', amount: 500 }] }],
  totals: { original: 55000, amount: 61000, committed: 45000, actual: 42000, left: 19000, notInActual: 500, notInCommitted: 2000 },
};
const TOTAL = { amount: 64000, contractValue: 60000, approvedChanges: 3000, source: 'lines', linesTotal: 61000 };
const project = { id: 'j1', name: 'Sample Build' };

beforeEach(() => { vi.clearAllMocks(); });

describe('a pasted budget', () => {
  it('reads Cost Code, Name, Amount or Name, Amount, by tabs or commas', () => {
    const got = parseBudgetPaste('Cost Code\tName\tBudget\n02-100\tSitework\t420,000\n03-300\tConcrete\t$615,000.50\nContingency\t150k\n\nLand, 1200000');
    expect(got.errors).toEqual([]);
    expect(got.rows).toEqual([
      { cost_code: '02-100', label: 'Sitework', amount: 420000 }, { cost_code: '03-300', label: 'Concrete', amount: 615000.5 },
      { cost_code: '', label: 'Contingency', amount: 150000 }, { cost_code: '', label: 'Land', amount: 1200000 },
    ]);
    expect(got.total).toBe(2385000.5);
  });

  it('names the line that is wrong, and adds nothing to guess at', () => {
    const got = parseBudgetPaste('02-100\tSitework\t40000\nJust a name\n02-100\tAgain\t5\nBad code!\tPaint\t10\nRoofing\tsoon\nCredit\t-5');
    expect(got.rows).toEqual([{ cost_code: '02-100', label: 'Sitework', amount: 40000 }]);
    expect(got.errors).toEqual([
      'Line 2: give a name and an amount.', 'Line 3: cost code 02-100 is in the list twice.', 'Line 4: "Bad code!" is not a cost code.',
      'Line 5: "soon" is not an amount.', 'Line 6: the amount cannot be negative.',
    ]);
    expect(parseBudgetPaste('').rows).toEqual([]);
  });

  it('says a line that ran over, and what ran past it', () => {
    expect([overWords(SITE), overWords(CONC)]).toEqual(['', 'Over by $2,000.00']);
    expect(overWhy(CONC)).toBe('Worked out: actual to date runs past this line.');
    expect(overWhy({ over: 5, amount: 10, actual: 3, committed: 15 })).toBe('Worked out: the commitments coded here run past this line.');
    expect(overWhy({ over: 5, amount: 10, actual: 15, committed: 12 })).toBe('Worked out: both actual and the commitments run past this line.');
  });
});

describe('the Budget section on the Money tab', () => {
  it('lists each line with what is kept and what is posted, Over in words, and cost with no line', () => {
    const onDrill = vi.fn();
    const onOpen = vi.fn();
    render(<BudgetLines budget={BUDGET} total={TOTAL} canEdit onOpen={onOpen} onDrill={onDrill} />);
    const table = screen.getByRole('table', { name: 'Budget lines' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Line', 'Original', 'Budget', 'Committed', 'Actual to Date', 'Left']);
    const cellsOf = (key) => [...table.querySelector(`[data-budget-line="${key}"]`).cells].map((c) => c.textContent);
    expect(cellsOf('02-100')).toEqual(['02-100Sitework', '40,000.00', '46,000.00', '45,000.00', '30,000.00', '16,000.00']);
    expect(cellsOf('03-300')).toEqual(['03-300Concrete', '10,000.00', '10,000.00', '-', '12,000.00', 'Over by $2,000.00']);
    expect(cellsOf('Contingency')).toEqual(['Contingency', '5,000.00', '5,000.00', '-', '-', '5,000.00']);
    // The posted figure opens its ledger lines; a line with nothing posted has nothing to open.
    fireEvent.click(within(table).getByRole('button', { name: 'Ledger lines behind Sitework' }));
    expect(onDrill).toHaveBeenCalledWith({ key: '02-100', label: 'Sitework', code: '02-100', amount: 30000, accounts: SITE.accounts });
    expect(within(table).queryByRole('button', { name: 'Ledger lines behind Contingency' })).toBeNull();
    // Cost and commitments with no line are shown under the total.
    expect(within(table).getByText('Not in the Budget')).toBeTruthy();
    expect([...table.querySelector('[data-budget-not-in="16-000"]').cells].map((c) => c.textContent)).toEqual(['16-000', '-', '-', '2,000.00', '-', 'No budget line']);
    expect([...table.querySelector('[data-budget-not-in="-"]').cells].map((c) => c.textContent)).toEqual(['No Cost Code', '-', '-', '-', '500.00', 'No budget line']);
    expect(screen.getByText('2 cost codes have cost or commitments and no budget line - $500.00 posted, $2,000.00 committed.')).toBeTruthy();
    expect(screen.getByText(/The budget is \$64,000\.00: the lines' \$61,000\.00 plus approved changes of \$3,000\.00\./)).toBeTruthy();
    // An editor opens a line, adds one, or pastes several.
    fireEvent.click(within(table).getByRole('button', { name: 'Open the budget line Sitework' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Line' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Several' }));
    expect(onOpen.mock.calls.map((c) => c[0])).toEqual(['b1', 'new', 'several']);
  });

  it('shows no actual when the books were not read, and no buttons to a viewer', () => {
    const unread = { ...BUDGET, notIn: [], rows: [{ ...SITE, actual: null, left: null, accounts: [], key: '' }], totals: { ...BUDGET.totals, actual: null, left: null } };
    render(<BudgetLines budget={unread} total={{ ...TOTAL, approvedChanges: 0 }} canEdit={false} onOpen={() => {}} onDrill={() => {}} />);
    const table = screen.getByRole('table', { name: 'Budget lines' });
    expect([...table.querySelector('[data-budget-line="02-100"]').cells].map((c) => c.textContent).slice(4)).toEqual(['-', '-']);
    expect(screen.queryByRole('button', { name: 'Add Line' })).toBeNull();
    expect(within(table).queryByRole('button')).toBeNull();
    expect(screen.queryByText(/plus approved changes/)).toBeNull();
  });

  it('with no lines: an editor is told what the budget is and how to add them; a viewer sees nothing', () => {
    const { unmount, container } = render(<BudgetLines budget={{ rows: [], notIn: [], totals: {} }} total={{ amount: 60000, source: 'contract' }} canEdit onOpen={() => {}} onDrill={() => {}} />);
    expect(screen.getByText(/No budget lines yet, so the budget is the job's contract value\./)).toBeTruthy();
    expect(container.querySelector('table')).toBeNull();
    unmount();
    const viewer = render(<BudgetLines budget={{ rows: [], notIn: [], totals: {} }} total={{ amount: 60000, source: 'contract' }} canEdit={false} onOpen={() => {}} onDrill={() => {}} />);
    expect(viewer.container.firstChild).toBeNull();
  });
});

describe('the budget line sheet', () => {
  it('adds a line with its cost code, name and amount', async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<BudgetLineSheet project={project} onClose={onClose} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Cost Code'), { target: { value: '02-100' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sitework' } });
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);      // no amount yet
    fireEvent.change(screen.getByLabelText('Budget'), { target: { value: '40000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.addBudgetLine).toHaveBeenCalledWith('j1', { cost_code: '02-100', label: 'Sitework', amount: 40000, notes: '' });
    expect(onClose).toHaveBeenCalled();
  });

  it('asks why when the amount moves, and holds to void', async () => {
    const onSaved = vi.fn();
    render(<BudgetLineSheet project={project} line={SITE} onClose={() => {}} onSaved={onSaved} />);
    expect(screen.getByText('Originally $40,000.00.')).toBeTruthy();
    expect(screen.queryByLabelText('Why Did It Change?')).toBeNull();
    fireEvent.change(screen.getByLabelText('Budget'), { target: { value: '52000' } });
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    expect(screen.getByText('Say why the budget changed.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Why Did It Change?'), { target: { value: 'Rock found at the north pad' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBudgetLine).toHaveBeenCalledWith('b1', { cost_code: '02-100', label: 'Sitework', amount: 52000, notes: 'See the geotech report', reason: 'Rock found at the north pad' });
    // Void cannot be taken back, so it is held (HoldButton), never a plain click.
    expect(screen.getByRole('button', { name: 'Void Sitework, press and hold' })).toBeTruthy();
  });

  it('Add Several saves a pasted budget in one go, and not while a line is wrong', async () => {
    const onSaved = vi.fn();
    render(<BudgetLineSheet project={project} several onClose={() => {}} onSaved={onSaved} />);
    const box = screen.getByLabelText('Pasted budget lines');
    fireEvent.change(box, { target: { value: '02-100\tSitework\t40000\nRoofing\tsoon' } });
    expect(screen.getByRole('alert').textContent).toBe('Line 2: "soon" is not an amount.');
    expect(screen.getByRole('button', { name: 'Add Line' }).disabled).toBe(true);
    fireEvent.change(box, { target: { value: '02-100\tSitework\t40000\nContingency\t5000' } });
    expect(screen.getByText('2 lines, $45,000.00 in all.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 Lines' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.addBudgetLines).toHaveBeenCalledWith('j1', [{ cost_code: '02-100', label: 'Sitework', amount: 40000 }, { cost_code: '', label: 'Contingency', amount: 5000 }]);
  });
});
