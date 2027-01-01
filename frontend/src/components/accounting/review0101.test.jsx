import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import JSZip from 'jszip';

// The Accounting code review of 01/01/2027: each fault it found, as a test.

const api = vi.hoisted(() => ({
  getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Escondido' }] })),
  getAccountingBudget: vi.fn(),
  saveAccountingBudget: vi.fn(),
  getAccountingBuckets: vi.fn(),
  getAccountingPackages: vi.fn(),
  getAccountingSavedReports: vi.fn(),
  getAccountingUserPrefs: vi.fn(async () => ({})),
  getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '10100', title: 'First Account' }, { code: '61000', title: 'Repairs' }] })),
  proposeAskReclass: vi.fn(async () => ({})),
}));
vi.mock('../../api', async (real) => ({ ...(await real()), api }));
const confirm = vi.hoisted(() => vi.fn(async () => false));
vi.mock('../../ui/dialog', async (real) => { const m = await real(); return { ...m, dialog: { ...m.dialog, confirm, alert: vi.fn(async () => {}) } }; });
vi.mock('../../contexts/RoleContext', async (real) => ({ ...(await real()), useRole: () => ({ myEmail: 'a@x.com', myLevel: 3 }) }));
vi.mock('../../lib/useNameResolver', () => ({ useNameResolver: () => (e) => e }));

import { adjustmentHolds, defaultConfig, priorPeriod, runReport, stepRange } from './reportModel';
import { buildPayrollEntries, checkBalance } from './payrollConvert';
import { linesWorkbook } from './linesExport';
import { buildStatementWorkbook } from './reportExcel';
import { classifyLines, readTransactions } from './statementImport';
import { periodOf } from './entryEditor/entryModel';
import BudgetTab from './BudgetTab';
import PackagesTab from './PackagesTab';

const sheetOf = async (bytes) => (await JSZip.loadAsync(bytes)).file('xl/worksheets/sheet1.xml').async('string');

describe('figures', () => {
  it('counts calendar days across a clock change', () => {
    expect(priorPeriod('2026-04-01', '2026-04-25')).toEqual(['2026-03-07', '2026-03-31']);
    expect(priorPeriod('2026-03-10', '2026-03-16')).toEqual(['2026-03-03', '2026-03-09']);
    expect(stepRange('custom', '2026-10-26', '2026-11-01', 1)).toEqual(['2026-11-02', '2026-11-08']);
  });

  it('posts a payroll correction the other way round', () => {
    const map = [{ item: 'Pay', kind: 'earning', debit: '60000' }, { item: 'FIT', kind: 'withholding', credit: '23801' }, { item: 'FUTA', kind: 'employer', debit: '62101', credit: '23802' }];
    const set = { netPayAccount: '23700', payDate: '2026-12-31' };
    const lines = (people) => buildPayrollEntries(people, map, set).entries.map((e) => e.lines.map((l) => [l.acct, l.debit, l.credit]));
    const usual = { name: 'A', items: [{ item: 'Pay', amount: 1000 }, { item: 'FIT', amount: -100 }], netPay: 900 };
    const refund = { name: 'B', items: [{ item: 'Pay', amount: 500 }, { item: 'FIT', amount: 20 }, { item: 'FUTA', amount: -42 }], netPay: 520 };
    const [a, b] = lines([usual, refund]);
    expect(a).toEqual([['60000', 1000, 0], ['23801', 0, 100], ['23700', 0, 900]]);
    expect(b).toEqual([['60000', 500, 0], ['23801', 20, 0], ['62101', 0, 42], ['23802', 42, 0], ['23700', 0, 520]]);
    expect(checkBalance(buildPayrollEntries([usual, refund], map, set).entries).balanced).toBe(true);
    // A report that prints withholdings positive is read as it prints them.
    expect(lines([{ name: 'C', items: [{ item: 'Pay', amount: 1000 }, { item: 'FIT', amount: 100 }] }])[0][1]).toEqual(['23801', 0, 100]);
  });

  it('writes the total the screen worked out, and sums only what adds up', async () => {
    const table = (totals) => ({ title: 't', columns: [{ label: 'n' }, { label: 'Balance', num: true }], rows: [['a', 100], ['b', 50]], totals });
    expect(await sheetOf(await linesWorkbook(table(['Total', 150])))).toContain('<f>SUBTOTAL(9,B4:B5)</f><v>150</v>');
    const owed = await sheetOf(await linesWorkbook(table(['Total', 100])));
    expect(owed).not.toContain('SUBTOTAL');
    expect(owed).toContain('<v>100</v></c></row></sheetData>');
    expect(await sheetOf(await linesWorkbook(table(['Total', ''])))).not.toContain('SUBTOTAL');
  });

  it('says what a statement leaves out, so Excel adds up to the screen', async () => {
    const result = (extra) => ({ def: { key: 'pnl', label: 'Income Statement' }, config: { report: 'pnl', from: '2026-01-01', to: '2026-12-31', entities: [], book: 'accrual', dims: {} }, notes: [],
      columns: [{ label: '2026', type: 'amount' }], ...extra,
      rows: [{ kind: 'section', section: 'expense', label: 'Operating Expenses', values: [35000] }, { kind: 'account', section: 'expense', code: '61000', title: 'Repairs', values: [10000] }] });
    const sheet = await sheetOf(await buildStatementWorkbook({ title: 't', result: result({ hiddenInactive: 1 }) }));
    expect(sheet).toContain('Accounts Not Shown');
    expect(sheet).toContain('<v>25000</v>');
    expect(sheet).toContain('<f>SUM(C6:C7)</f><v>35000</v>');
  });

  it('keeps a pick on its own transaction when the columns change', () => {
    const rows = [['01/02/2026', '', '5'], ['01/03/2026', '7', '7']];
    const map = { date: 0, description: -1, memo: -1, reference: -1, mode: 'amount', amount: 1 };
    const first = readTransactions(rows, map).transactions;
    const picks = { [classifyLines(first)[0].row]: { account: '63501' } };
    const after = classifyLines(readTransactions(rows, { ...map, amount: 2 }).transactions, [], picks);
    expect(after.map((l) => [l.amount, l.account])).toEqual([[5, ''], [7, '63501']]);
  });

  it('calls a period open only when Intacct answered for it', () => {
    const at = (opens) => periodOf({ date: '2026-12-15', lines: [{ location: '15000' }], closedThrough: '2026-11-30', opens, parents: { 15000: '' } }).state;
    expect([at({}), at({ 15000: '2026-12-01' }), at({ 15000: '2027-01-01' })]).toEqual(['unknown', 'open', 'closed']);
  });

  it('says a budget could not be read, never that none is saved', async () => {
    const one = { getAccountingReport: vi.fn(async () => ({ sections: [] })), getAccountingBudget: vi.fn(async () => { throw Object.assign(new Error('timed out'), { status: 424 }); }) };
    const all = new Proxy(one, { get: (t, k) => t[k] || (k === 'getAccountingReportBudget' ? undefined : async () => ({ sections: [], rows: [] })) });
    await expect(runReport(all, { ...defaultConfig(), report: 'pnl', preset: 'custom', from: '2026-01-01', to: '2026-01-31', cols: 'budget', entities: ['15000'] })).rejects.toThrow(/budget could not be read/);
  });
});

describe('adjustments keep their period', () => {
  const quarter = { report: 'pnl', from: '2026-10-01', to: '2026-12-31' };
  it('holds for the same start, never for the next quarter', () => {
    expect(adjustmentHolds({ from: '2026-10-01', to: '2026-11-30' }, quarter)).toBe(true);      // the year or quarter to date grew
    expect(adjustmentHolds({ from: '2026-07-01', to: '2026-09-30' }, quarter)).toBe(false);
    expect(adjustmentHolds(undefined, quarter)).toBe(false);
  });
});

describe('work typed is not lost', () => {
  const months = (v) => [v, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const budget = (jan, feb = 0) => ({ source: 'nexus', rows: [{ accountNo: '61000', title: 'Repairs', section: 'expense', months: [jan, feb, ...months(0).slice(2)] }] });

  it('keeps a budget figure typed while the budget saves', async () => {
    api.getAccountingBudget.mockResolvedValue(budget(100));
    let answer;
    api.saveAccountingBudget.mockImplementation(() => new Promise((r) => { answer = r; }));
    render(<BudgetTab canEdit />);
    const type = (label, v) => { const el = screen.getByLabelText(label); fireEvent.focus(el); fireEvent.change(el, { target: { value: v } }); fireEvent.blur(el); };
    await screen.findByLabelText('61000 Jan');
    type('61000 Jan', '200');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    type('61000 Feb', '12000');
    await act(async () => { answer(budget(200)); });
    expect(screen.getByLabelText('61000 Feb').value).toBe('12,000.00');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('asks before another package replaces one being changed', async () => {
    const pack = (id, name) => ({ id, name, description: '', shared: false, items: [], mine: true, owner: 'a@x.com' });
    api.getAccountingPackages.mockResolvedValue([pack('p1', 'Lender'), pack('p2', 'Bank')]);
    api.getAccountingSavedReports.mockResolvedValue([]);
    render(<PackagesTab />);
    const name = await screen.findByLabelText('Package Name');
    fireEvent.change(name, { target: { value: 'Lender Q4' } });
    fireEvent.click(screen.getByText('Bank'));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(screen.getByLabelText('Package Name').value).toBe('Lender Q4');
  });
});
