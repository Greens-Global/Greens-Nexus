import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { SHEET_Z } from './LoanSheet';

// Render-smoke for Accounting -> Loans & Financing (Neil and Charmi, 10/02;
// Oct 6 feedback): the loans for the period with the filters on top
// (Entities, period, Internal / External, text), closed loans hidden until
// Customize > Show Closed Loans, the columns as asked (Lender, Loan #, Entity,
// Monthly Payment right after Entity, Original Principal with its "edited"
// mark; no Debit Balance chip, no Month Ago / Year Ago), the per-loan detail
// with the payments in the period and the payment history, + Add > From the
// Ledger (polling scan) and Manual, Edit Loan, the Export menu, skeleton
// rows while loading, and the "not available" state.

// The Files picker: one button that picks a fixed folder.
// DateField as a plain box (the house date picker, 11/11/2026 picture 11), so a test can type a date.
vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../../egnyte/EgnyteFolderPick', () => ({
  default: ({ title, onPick }) => <button type="button" onClick={() => onPick('/Shared/Loans/F&M/Statements')}>{`Pick in ${title}`}</button>,
}));

const loan = (over = {}) => ({
  id: 'FL1', loanNo: '6870', lender: 'F&M Bank', kind: 'external', internal: false, internalTyped: false, entityCode: '15000', entityName: 'Greens Escondido, LLC.', glAccount: '27100', glTitle: 'F&M Loan #6870',
  balanceSource: 'ledger', wiring: 'ok', closed: false, isActive: true, balance: 1252000, owed: 1252000, debitBalance: false,
  originalPrincipal: 1400000, originalPrincipalLedger: 1400000, originalPrincipalDate: '2020-01-15', originalPrincipalEdited: false,
  principalPaid: 4000, draws: 0, interestPaid: 6000, debtService: 10000, principalPaidT12: 48000, interestPaidT12: 72000, debtServiceT12: 120000,
  interestAccount: '71100', interestAccounts: [{ code: '71100', title: 'Interest - F&M 6870' }], interestSource: 'matched', interestSharedWith: 0, sharedWith: 0,
  entityDebtServiceT12: 120000, noiT12: 264000, incomeT12: 300000, operatingExpensesT12: 36000, dscr: 2.2, covenantMin: 1.35, covenantTyped: false, belowCovenant: false,
  ratePct: 6.1, rateType: 'fixed', maturity: '2027-06-30', monthlyPayment: 10000, monthlyPi: 10000, notes: '', docsPath: '/Shared/Loans/F&M', statementsPath: '', docsUrl: 'https://greensglobal.egnyte.com/app/index.do#storage/files/1/Shared/Loans/F&M', statementsUrl: null, ...over,
});
const review = {
  from: '2026-10-01', to: '2026-10-06', asOf: '2026-10-06', month: '2026-10', trailingFrom: '2025-10-07', defaultCovenant: 1.35,
  loans: [
    loan(),
    loan({ id: 'FL2', loanNo: '9001', lender: 'Chase', entityCode: '56000', entityName: 'MCD Services, Inc.', glAccount: '27200', balance: 400000, owed: 400000, principalPaid: 1000, interestPaid: 2000, debtService: 3000, dscr: 1.0, belowCovenant: true, maturity: '2026-12-31', monthlyPayment: 3000, originalPrincipal: 500000, originalPrincipalEdited: true, originalPrincipalLedger: null, docsUrl: null }),
    loan({ id: 'FL3', loanNo: 'IC-1', lender: 'Greens Global, Inc.', kind: 'intercompany', internal: true, entityCode: '15000', glAccount: '27500', balance: 20000, owed: 20000, principalPaid: 0, interestPaid: null, debtService: 0, dscr: null, monthlyPayment: null, originalPrincipal: 20000, docsUrl: null }),
    loan({ id: 'FL4', loanNo: 'OLD', lender: 'Old Wells Fargo', glAccount: '27900', balance: 0, owed: 0, closed: true, principalPaid: 0, interestPaid: 0, debtService: 0, docsUrl: null }),
    loan({ id: 'FL5', loanNo: 'G1', lender: 'Golden 1 Credit Union', glAccount: '26023', balance: 14500000, owed: -14500000, debitBalance: true, docsUrl: null }),
  ],
  byLender: [], byEntity: [], maturities: [],
  summary: { loans: 4, closed: 1, balance: 16172000, debtServiceT12: 0, belowCovenant: 1, entities: 2 },
  lookedFor: ['Loan', 'Mortgage', 'Note Payable / Notes'],
};
const history = (from) => ({
  loanId: 'FL1', entityCode: '15000', glAccount: '27100', from, to: '2026-10-06',
  principal: { account: '27100', total: from ? 1 : 2, debit: from ? 4000 : 4000, credit: from ? 0 : 1400000, truncated: false, lines: [
    { date: '2026-10-01', entryId: 'e-pmt', entryNo: 'GJ-1001', description: 'October payment', debit: 4000, credit: 0 },
    ...(from ? [] : [{ date: '2020-01-15', entryId: 'e-fund', entryNo: 'GJ-1', description: 'Loan funding', debit: 0, credit: 1400000 }]),
  ] },
  interest: [{ account: '71100', total: 1, debit: 6000, credit: 0, truncated: false, lines: [{ date: '2026-10-01', entryId: 'e-pmt', entryNo: 'GJ-1001', description: 'October payment', debit: 6000, credit: 0 }] }],
  notes: [],
});
const proposals = {
  asOf: '2026-10-06', entitiesScanned: 253, parentsSkipped: 64, historicalSkipped: 26, paidOff: 9, liabilityAccounts: 14, lookedFor: review.lookedFor, setUp: 1, missing: 3,
  proposals: [
    { entityCode: '15000', entityName: 'Greens Escondido, LLC.', glAccount: '27100', title: 'F&M Loan #6870', balance: 1252000, debitBalance: false, lender: 'F&M Bank', kind: 'external', status: 'set_up', loanId: 'FL1' },
    { entityCode: '12000', entityName: 'Greens Global, Inc.', glAccount: '27300', title: 'SBA EIDL Loan', balance: 150000, debitBalance: false, lender: 'SBA', kind: 'external', status: 'new', loanId: null },
    { entityCode: '15000', entityName: 'Greens Escondido, LLC.', glAccount: '27500', title: 'Due to Greens Global', balance: 20000, debitBalance: false, lender: 'Greens Global, Inc.', kind: 'intercompany', status: 'new', loanId: null },
    { entityCode: '15001', entityName: '(G) Greens Escondido, LLC.', glAccount: '26023', title: 'GE - Golden 1 Credit Union - 5860 - (Mortgage)', balance: 14500000, debitBalance: true, lender: 'Golden 1 Credit Union', kind: 'external', status: 'new', loanId: null },
  ],
};
const scanning = (done, total) => ({ scanning: true, done, total, startedAt: '2026-10-02T18:00:00Z' });
const ENTITIES = [{ code: '15000', name: 'Greens Escondido, LLC.' }, { code: '56000', name: 'MCD Services, Inc.' }, { code: '12000', name: 'Greens Global, Inc.' }, { code: 'H13000', name: '(H) Old Holdings LLC' }];

// The last answer kept on this device (the accounting audit, 12/22/2026, item 8).
const kept = vi.hoisted(() => ({ hit: null, saved: [] }));
vi.mock('../../lib/offline/store', () => ({
  getCached: vi.fn(async () => kept.hit),
  putCached: vi.fn(async (name, data) => { kept.saved.push({ name, data }); return true; }),
}));

vi.mock('../../api', () => ({
  api: {
    getLoansReview: vi.fn(async () => review),
    getLoanProposalsAsOf: vi.fn(async () => proposals),
    createLoansFromLedger: vi.fn(async ({ items }) => ({ created: items.map((i) => ({ ...proposals.proposals.find((p) => p.glAccount === i.glAccount), loanNo: i.glAccount })), skipped: [] })),
    createManualLoan: vi.fn(async () => ({ ok: true, loanId: 'NEW' })),
    updateLoan: vi.fn(async () => ({ ok: true })),
    getLoanAccounts: vi.fn(async () => ({ principal: [{ code: '27100', title: 'F&M Loan #6870', section: 'liability', balance: 1252000 }], interest: [{ code: '71100', title: 'Interest - F&M 6870', interest: true }, { code: '71200', title: 'Interest Expense - Other', interest: true }] })),
    getLoanHistory: vi.fn(async (_id, { from }) => history(from)),
    getAccountingLocations: vi.fn(async () => ({ entities: ENTITIES, limited: false })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({ ok: true })),
    getAccountingEntry: vi.fn(async () => ({ entry: { entry_no: 'GJ-1001', date: '2026-10-01' }, lines: [], totals: { debit: 0, credit: 0 } })),
    deleteLoan: vi.fn(async () => ({ ok: true, dismissed: true })),
    getLoanStressSettings: vi.fn(async () => ({ entities: {}, excluded: [] })),
    saveLoanStressEntity: vi.fn(async (code, body) => ({ entity: { entityCode: code, ...body } })),
    setLoanStressExcluded: vi.fn(async () => ({ ok: true })),
    getLoanEntityNoi: vi.fn(async () => ({ entities: { 15000: { noi: 200000, annualized: 266000 } } })),
    getPlannedLoans: vi.fn(async () => ({ planned: [] })),
    egnyteStatus: vi.fn(async () => ({ configured: true, oauth: { enabled: false, mustConnect: false } })),
    getLoanCollateralChoices: vi.fn(async () => ({ assets: [] })),
    getLoanVendors: vi.fn(async () => ({ vendors: [{ code: 'V-FM', name: 'F&M Bank', lines: 24 }] })),
    getLoanSchedule: vi.fn(async () => ({ schedule: null })),
  },
}));

import LoansTab, { SetupDialog, _test, dscrCovenantText, missingTerms } from './LoansTab';
import { rateHint } from './LoanDialogs';
import { resetAccountingPrefs } from './prefs';
import { api } from '../../api';

/** The open loan's window: named by its borrower and its lender. */
const openedLoan = () => screen.findByRole('dialog', { name: /LLC\. - F&M Bank$/ });

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private */ }
  kept.hit = null;
  kept.saved = [];
  api.getLoansReview.mockImplementation(async () => review);
  api.getLoanProposalsAsOf.mockImplementation(async () => proposals);
  api.getLoanHistory.mockImplementation(async (_id, { from }) => history(from));
});

// The export: the columns on screen in their order, then the always-exported details (round 3, Charmi 10/06).
const EXPORT_HEAD_VENDOR = 'Entity,Lender,Balance,Rate,Paid in Period,Maturity,DSCR,Vendor,Monthly Payment,Loan #,GL Code,Original Principal,Principal Paid,Interest Paid,Type,Principal Account,Interest Account,Loan Type,Draws,Minimum DSCR,Collateral,Credit Limit,Prepayment Penalty,Loan Officer,Documents Folder,Statements Folder';
const EXPORT_HEAD_NO_RATE = 'Entity,Lender,Balance,Paid in Period,Maturity,DSCR,Monthly Payment,Loan #,GL Code,Original Principal,Principal Paid,Interest Paid,Type,Principal Account,Interest Account,Loan Type,Vendor,Draws,Minimum DSCR,Collateral,Credit Limit,Prepayment Penalty,Loan Officer,Documents Folder,Statements Folder';
const rowOf = async (text) => (await screen.findAllByText(text))[0].closest('tr');
// 12/02/2026 (Neil): a row's actions are under its "..." - Amortization, Stress Test, Remove.
// 12/31/2026 (Neil): a loan is edited from its own sheet only - open it, then Edit.
const openActions = (name) => fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` }));
const editLoan = async (name) => { fireEvent.click(await rowOf(name)); fireEvent.click(await screen.findByRole('button', { name: 'Edit' })); };
// "+ New" is the one create button (Neil, 11/13/2026).
const newLoan = async (what) => { fireEvent.click(screen.getByRole('button', { name: 'New' })); fireEvent.click(await screen.findByRole('menuitem', { name: what })); };
// The boxes under the headings come with Column Filters (12/02/2026).


// The standard table view's panels load on first use (10/23 item 01): fetched
// once up front, so a busy run never waits on them inside a test.
beforeAll(async () => { await import('./tableView/panels'); }, 30000);
describe('LoansTab - the first open', () => {
  // The accounting audit, 12/22/2026 (item 8): about 40 seconds before any loan
  // showed. The last answer is shown at once, said in a quiet line, and the
  // fresh one replaces it when the ledger answers.
  it('shows the kept copy while the ledger is read, then the fresh answer', async () => {
    kept.hit = { data: { ...review, loans: [loan({ lender: 'Kept Lender' })] }, savedAt: '2026-12-22T16:00:00Z' };
    let answer;
    api.getLoansReview.mockImplementation(() => new Promise((r) => { answer = r; }));
    render(<LoansTab canEdit />);
    expect((await screen.findAllByText('Kept Lender')).length).toBeGreaterThan(0);
    expect(screen.getByText(/Showing the copy from .* - reading the ledger again/)).toBeTruthy();
    await act(async () => { answer(review); });
    await waitFor(() => expect(screen.queryByText('Kept Lender')).toBeNull());
    expect(screen.queryByText(/reading the ledger again/)).toBeNull();
    expect(kept.saved.at(-1).data).toBe(review);
  });
});

describe('LoansTab', () => {
  it('lists the open loans with the columns asked for, closed ones hidden', async () => {
    render(<LoansTab canEdit />);
    const fm = await rowOf('F&M Bank');
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent).filter(Boolean);
    // 12/02/2026 (Neil): the rest are under Columns and always in the export. 12/11/2026: seven -
    // Monthly Payment joined them (one payment column, "expected" under it when they part).
    // 12/31/2026: the borrower's entity comes first.
    expect(heads).toEqual(['Entity', 'Lender', 'Balance', 'Rate', 'Paid in Period', 'Maturity', 'DSCR']);
    expect(document.querySelector('table.acct-loans th') && getComputedStyle(document.querySelector('table.acct-loans th')).textTransform).not.toBe('uppercase');
    expect(heads).not.toContain('Month Ago');
    expect(heads).not.toContain('Year Ago');
    expect(heads).not.toContain('Lender / Loan');
    // Two lines a cell: the loan # and GL under the lender, the principal under
    // Paid in Period, the rate type under the rate, how far off under Maturity.
    expect(within(fm).getByText('#6870 · GL 27100')).toBeTruthy();
    expect(within(fm).getByText('1,252,000.00')).toBeTruthy();
    expect(within(fm).getAllByText('10,000.00')).toHaveLength(1);   // paid in the period
    expect(within(fm).getByText('4,000.00')).toBeTruthy();       // its principal, on the line under
    expect(within(fm).getByText('6.10%')).toBeTruthy();
    expect(within(fm).getByText('fixed')).toBeTruthy();
    expect(within(fm).getByText('06/30/2027')).toBeTruthy();     // US date
    // Below the covenant: the figure in red and the words under it.
    const chase = await rowOf('Chase');
    expect(within(chase).getByText('below 1.35x assumed')).toBeTruthy();
    expect(within(fm).getByText('1.35x assumed')).toBeTruthy();       // and where it passes, what it is judged against
    // A debit balance is a positive figure with a hover note - no chip.
    const golden = await rowOf('Golden 1 Credit Union');
    expect(within(golden).getByText('14,500,000.00')).toBeTruthy();
    expect(screen.queryByText('Debit Balance')).toBeNull();
    // Closed loans are hidden until the sentence's "closed not shown" is pressed (12/11/2026: it replaced the Status filter).
    expect(screen.queryByText('Old Wells Fargo')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '1 closed not shown' }));
    expect(document.querySelector('.acct-loan-summary').textContent).toContain('Showing Open and Closed');
    expect((await screen.findAllByText('Old Wells Fargo')).length).toBeGreaterThan(0);
    // 12/02/2026 (Neil): no By Lender / By Entity boxes - the bar's Lender and Entities filters instead.
    expect(screen.queryByText('By Lender')).toBeNull();
    expect(screen.queryByText('By Entity')).toBeNull();
    // 12/11/2026 (Neil): no Needs, Matures or Status dropdowns - the summary sentence picks them.
    expect(screen.queryByText('Maturities - Next 24 Months')).toBeNull();
    for (const name of ['Matures', 'Needs', 'Status']) expect(screen.queryByRole('combobox', { name })).toBeNull();
    expect(api.getLoansReview).toHaveBeenCalledTimes(1);
    expect(api.getLoansReview.mock.calls[0][0]).toMatchObject({ from: expect.stringMatching(/^\d{4}-\d{2}-01$/), to: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });

  it('filters by lender from the top bar; the totals and the export follow (Neil, 12/02/2026)', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('button', { name: 'Lenders' }));
    const list = await screen.findByRole('listbox', { name: 'Lenders' });
    // The open loans' lenders; the closed one is not offered while closed loans are hidden.
    expect(within(list).queryByRole('option', { name: /Old Wells Fargo/ })).toBeNull();
    fireEvent.click(within(list).getByRole('option', { name: /^Chase/ }));
    fireEvent.click(within(list).getByRole('option', { name: /^F&M Bank/ }));
    fireEvent.click(within(list).getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: 'Lenders' }).textContent).toContain('2 lenders');
    expect(screen.queryAllByText('Golden 1 Credit Union').filter((el) => el.closest('tbody.loan')).length).toBe(0);
    const total = screen.getByText('Total').closest('tr');
    // F&M 1,252,000 + Chase 400,000.
    expect(within(total).getByText('1,652,000.00')).toBeTruthy();
    expect(_test.visibleLoans(review.loans, { lenders: ['Chase'] }).map((r) => r.id)).toEqual(['FL2']);
  });

  it('has the standard table view: a value list narrows the loans, the totals follow, a hidden detail column can be shown, the export follows the view (10/23, item 01)', async () => {
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:x');
    globalThis.URL.revokeObjectURL = vi.fn();
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('button', { name: 'Lender sort and filter' }));
    const list = await screen.findByRole('dialog', { name: 'Lender column' });
    fireEvent.click(within(list).getByRole('checkbox', { name: /Golden 1 Credit Union/ }));
    fireEvent.click(within(list).getByRole('button', { name: 'OK' }));
    expect(screen.queryAllByText('Golden 1 Credit Union').filter((el) => el.closest('tbody.loan')).length).toBe(0);
    const total = screen.getByText('Total').closest('tr');
    // F&M 1,252,000 + Chase 400,000 + intercompany 20,000.
    expect(within(total).getByText('1,672,000.00')).toBeTruthy();
    // The export's detail columns are hidden columns now: Vendor shows from Columns.
    expect(screen.queryByRole('columnheader', { name: 'Vendor' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show or Hide Columns' }));
    fireEvent.click(await screen.findByLabelText('Vendor'));
    expect(screen.getByRole('columnheader', { name: 'Vendor' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Export/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    const file = URL.createObjectURL.mock.calls[0][0];
    const text = await new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(String(fr.result)); fr.readAsText(file); });
    const lines = text.replace(/^\s+/, '').split('\r\n');
    // Vendor, shown, sits where the screen has it; the other 10/06 details follow (round 3).
    expect(lines[0]).toBe(EXPORT_HEAD_VENDOR);
    expect(text).not.toContain('Golden 1');
  });

  // Round 3 (Charmi, 10/06): the 7 detail columns are always in the file,
  // shown or hidden; every other column follows Columns, and the rows follow
  // the filters and the sort.
  it('always exports the 7 detail columns, hidden or not, with the filters and sort applied', async () => {
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:x');
    globalThis.URL.revokeObjectURL = vi.fn();
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    // Filter out Golden 1, sort by Balance (largest first), hide Rate.
    fireEvent.click(screen.getByRole('button', { name: 'Lender sort and filter' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Lender column' })).getByRole('checkbox', { name: /Golden 1 Credit Union/ }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Lender column' })).getByRole('button', { name: 'OK' }));
    fireEvent.click(screen.getByRole('button', { name: /^Balance - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Balance column' })).getByRole('menuitemradio', { name: /Sort (Descending|Z to A|Largest to Smallest|Newest to Oldest)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Show or Hide Columns' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Columns' })).getByLabelText('Rate'));
    expect(screen.queryByRole('columnheader', { name: 'Rate' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Principal Account' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Export/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    const file = URL.createObjectURL.mock.calls[0][0];
    const text = await new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(String(fr.result)); fr.readAsText(file); });
    const lines = text.replace(/^\s+/, '').split('\r\n');
    expect(lines[0]).toBe(EXPORT_HEAD_NO_RATE);
    // Largest balance first: F&M 1,252,000, Chase 400,000, the intercompany loan 20,000; Golden 1 filtered out.
    expect(lines[1]).toContain('LLC.",F&M Bank,');
    expect(lines[2]).toContain('Inc.",Chase,');
    expect(lines[3]).toContain('LLC.","Greens Global, Inc.",');
    expect(text).not.toContain('Golden 1');
    // F&M's details are in the file though no detail column is on screen.
    expect(lines[1]).toContain('27100,71100');
    expect(lines[1]).toContain('/Shared/Loans/F&M');
  });

  it('a box under each heading narrows the loans with the filter box, the totals and the export follow (chat triage 10/27)', async () => {
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:x');
    globalThis.URL.revokeObjectURL = vi.fn();
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    // 12/31/2026 (Neil): a search box under every heading, always - no button to press, no second search box on the bar.
    expect(screen.queryByRole('button', { name: 'Column Filters' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Search loans' })).toBeNull();
    const table = document.querySelector('table.acct-loans');
    // One pinned heading block: the boxes sit in the same <thead> as the headings.
    expect(table.className).toContain('acct-sticky-head');
    const head = table.querySelector('thead');
    for (const l of ['Lender', 'Entity']) expect(head.contains(screen.getByRole('textbox', { name: `Filter ${l}` }))).toBe(true);
    for (const l of ['Balance', 'Rate', 'DSCR']) expect(screen.getByRole('combobox', { name: `Operator for ${l}` })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Filter Maturity' }).getAttribute('placeholder')).toBe('MM/DD/YYYY');
    const shown = () => [...document.querySelectorAll('tbody.loan tr.loan-row')].map((tr) => tr.textContent);
    // Words: every word must appear, any case.
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Entity' }), { target: { value: 'escondido' } });
    expect(shown().some((t) => t.includes('Chase'))).toBe(false);
    expect(shown().some((t) => t.includes('F&M Bank'))).toBe(true);
    // An amount box stacks on it: Balance > 1,000,000 leaves F&M and Golden 1.
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for Balance' }), { target: { value: '>' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Balance' }), { target: { value: '1,000,000' } });
    expect(shown()).toHaveLength(2);
    expect(within(screen.getByText('Total').closest('tr')).getByText('1,252,000.00', { selector: 'td *' })).toBeTruthy();
    // Nothing left: the boxes stay so they can be cleared.
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Lender' }), { target: { value: 'chase' } });
    expect(screen.getByText(/No loan matches these column filters/)).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Filter Entity' }).value).toBe('escondido');
    // The Lender box reads its second line too: the loan number.
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Lender' }), { target: { value: 'G1' } });
    expect(shown()).toHaveLength(1);
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Lender' }), { target: { value: 'golden' } });
    expect(shown()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Export/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    const file = URL.createObjectURL.mock.calls[0][0];
    const text = await new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(String(fr.result)); fr.readAsText(file); });
    expect(text).toContain('Golden 1 Credit Union');
    expect(text).not.toContain('F&M Bank');
    expect(text).not.toContain('Chase');
    // Clear Column Filters brings every open loan back.
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Lender' }), { target: { value: 'nobody' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear Column Filters' }));
    expect(shown()).toHaveLength(4);
  });

  it('filters by Internal / External, and narrows to the entities picked without reading again', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.change(screen.getByLabelText('Internal or External'), { target: { value: 'internal' } });
    expect(screen.queryByText('F&M Bank')).toBeNull();
    expect(screen.getAllByText('Greens Global, Inc.').length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('Internal or External'), { target: { value: 'all' } });
    // Entities: the Reports picker; the historical (H) entity is not offered.
    fireEvent.click(screen.getByRole('button', { name: 'Entities' }));
    const list = await screen.findByRole('listbox', { name: 'Entities' });
    expect(within(list).queryByText('(H) Old Holdings LLC')).toBeNull();
    fireEvent.click(within(list).getByText('MCD Services, Inc.'));
    expect(screen.queryByText('F&M Bank')).toBeNull();
    expect(screen.getAllByText('Chase').length).toBeGreaterThan(0);
    // What is ticked stands over the list, and one click there unticks it (Neil, 12/31/2026).
    fireEvent.click(within(within(list).getByRole('group', { name: 'Selected' })).getByRole('button', { name: 'Remove MCD Services, Inc.' }));
    expect(within(list).queryByRole('group', { name: 'Selected' })).toBeNull();
    expect((await screen.findAllByText('F&M Bank')).length).toBeGreaterThan(0);
    expect(api.getLoansReview).toHaveBeenCalledTimes(1);
  });

  it('another period shows loading rows, never the last period\'s figures', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    let answer;
    api.getLoansReview.mockImplementation(() => new Promise((r) => { answer = r; }));
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'last-year' } });
    expect(screen.queryByText('F&M Bank')).toBeNull();
    expect(document.querySelectorAll('.acct-loans .nx-skel').length).toBeGreaterThan(0);
    await act(async () => { answer(review); });
    await rowOf('F&M Bank');
  });

  it('a vehicle loan offers its vehicle, and says whose it is', async () => {
    api.getLoansReview.mockImplementation(async () => ({ ...review, loans: [loan({ collateralRecorded: false, collateral: [], collateralSuggested: [{ id: 'v1', name: 'Kia', kind: 'vehicle', detail: '2025 Sorento, VIN ending 123456', owner: 'A Person' }] })] }));
    api.getLoanCollateralChoices.mockImplementation(async () => ({ assets: [{ id: 'p1', name: 'Oak Street Storage', kind: 'property' }, { id: 'v1', name: 'Kia', kind: 'vehicle', detail: '2025 Sorento, VIN ending 123456', owner: 'A Person' }] }));
    render(<LoansTab canEdit />);
    fireEvent.click(await rowOf('F&M Bank'));
    const sheet = await openedLoan();
    expect(sheet.textContent).toContain('The loan names Kia (2025 Sorento, VIN ending 123456, owned by A Person).');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Choose Assets' }));
    const group = await screen.findByRole('group', { name: 'Collateral' });
    await within(group).findByText('Suggested');
    fireEvent.change(within(group).getByLabelText('Kind of Asset'), { target: { value: 'vehicle' } });
    expect(within(group).queryByText(/Oak Street/)).toBeNull();
    fireEvent.click(within(group).getByRole('checkbox', { name: /Kia/ }));
    expect(within(group).getByText('Selected')).toBeTruthy();
  });

  it('+ New is the last thing on the bar, after Export (Neil, 12/31/2026)', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    const bar = [...document.querySelector('.acct-controlbar').querySelectorAll('button, select')].filter((b) => !b.closest('.acct-bar-more-panel'));
    expect(bar.at(-1).textContent).toContain('New');
    expect(bar.at(-2).textContent).toContain('Export');
  });

  it('the assets stand under the borrower, and its box finds them', async () => {
    api.getLoansReview.mockImplementation(async () => ({ ...review, loans: [loan({ entityName: '(G) Greens Escondido, LLC.', collateralRecorded: true, collateral: [{ id: 'p1', name: 'Oak Street Storage', open: true }] }), review.loans[1]] }));
    render(<LoansTab canEdit />);
    const fm = await rowOf('F&M Bank');
    expect(within(fm).getByRole('button', { name: 'Open Greens Escondido, LLC. - F&M Bank' })).toBeTruthy();     // without the books' own tag
    expect(within(fm).getByText('Oak Street Storage').title).toBe('Secures the loan');
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Entity' }), { target: { value: 'oak street' } });
    expect(document.querySelectorAll('tbody.loan tr.loan-row')).toHaveLength(1);
  });

  it('Confirm as Collateral shows at once, while the ledger is still being read again', async () => {
    const offered = { ...review, loans: [loan({ collateralRecorded: false, collateral: [], collateralSuggested: [{ id: 'p1', name: 'Oak Street Storage' }] }), review.loans[1]] };
    api.getLoansReview.mockImplementationOnce(async () => offered).mockImplementation(() => new Promise(() => {}));
    api.updateLoan.mockImplementationOnce(async () => ({ ok: true, collateral: { collateral: [{ id: 'p1', name: 'Oak Street Storage', open: true }], collateralRecorded: true, collateralHidden: 0, collateralSuggested: [] } }));
    render(<LoansTab canEdit />);
    fireEvent.click(await rowOf('F&M Bank'));
    const detail = await openedLoan();
    fireEvent.click(within(detail).getByRole('button', { name: 'Confirm as Collateral' }));
    expect(await within(detail).findByText(/Secured by/)).toBeTruthy();
    expect(within(detail).queryByRole('button', { name: 'Confirm as Collateral' })).toBeNull();
    expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { collateral: ['p1'] });
    await waitFor(() => expect(api.getLoansReview).toHaveBeenCalledTimes(2));
    expect(kept.saved.at(-1).data.loans[0].collateralRecorded).toBe(true);      // a refresh keeps it too
  });

  it('opens a loan: the last payments, then the whole history, each entry opening', async () => {
    render(<LoansTab canEdit />);
    const fm = await rowOf('F&M Bank');
    fireEvent.click(fm);
    const detail = await openedLoan();
    await within(detail).findByText('October payment');
    expect(api.getLoanHistory).toHaveBeenCalledWith('FL1', expect.objectContaining({ from: expect.stringMatching(/-01$/), interest: '71100' }));
    // Two years back, whatever period the list is on (Neil, 12/31/2026: "the last 12 payments by default not just 1").
    expect(within(detail).getByRole('table', { name: 'Last 12 Payments' })).toBeTruthy();
    const pay = within(detail).getByText('October payment').closest('tr');
    expect(within(pay).getByText('4,000.00')).toBeTruthy();
    expect(within(pay).getByText('6,000.00')).toBeTruthy();
    expect(within(pay).getByText('10,000.00')).toBeTruthy();
    // The payment history opens and closes.
    expect(within(detail).queryByText('Loan funding')).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: /Payment History/ }));
    await within(detail).findByText('Loan funding');
    expect(api.getLoanHistory).toHaveBeenLastCalledWith('FL1', expect.objectContaining({ from: '' }));
    // The history is what is NOT in the last twelve: the October payment is listed once.
    expect(within(detail).getAllByText('October payment')).toHaveLength(1);
    // The balance after each entry, back from today's balance. The funding is money added, never a payment.
    const funding = within(detail).getByText('Loan funding').closest('tr');
    // A term loan has no Draws (Oct 7: only for a Line of Credit).
    expect(within(detail).queryByRole('columnheader', { name: 'Draws' })).toBeNull();
    expect(within(detail).queryByText('Draws in Period')).toBeNull();
    expect(within(within(detail).getByRole('table', { name: 'Payment History' })).getByRole('columnheader', { name: 'Added' })).toBeTruthy();
    expect(within(funding).getByText('1,400,000.00')).toBeTruthy();
    expect(within(funding).getByText('1,256,000.00')).toBeTruthy();        // the balance after it: today's 1,252,000 plus the 4,000 paid since
    const october = within(detail).getByText('October payment').closest('tr');
    expect(within(october).getByText('1,252,000.00')).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: /Payment History/ }));
    expect(within(detail).queryByText('Loan funding')).toBeNull();
    // An entry number opens the entry.
    fireEvent.click(within(detail).getAllByRole('button', { name: 'GJ-1001' })[0]);
    await waitFor(() => expect(api.getAccountingEntry).toHaveBeenCalledWith('e-pmt'));
  });

  it('+ Add > From the Ledger proposes active-entity loans and creates the ticked ones once', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    expect(screen.queryByRole('button', { name: /Set Up From the Ledger/ })).toBeNull();
    await newLoan(/From the Ledger/);
    const dialog = await screen.findByRole('dialog', { name: /Add loans from the ledger/ });
    await within(dialog).findByText('SBA EIDL Loan');
    expect(api.getLoanProposalsAsOf).toHaveBeenCalledWith({ asof: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), entities: [], historical: false });
    const table = within(dialog).getByRole('table');
    expect(within(table).getByText('Set Up')).toBeTruthy();
    expect(within(table).getAllByRole('checkbox', { name: /^Create / })).toHaveLength(3);
    expect(within(table).getAllByText('Intercompany').length).toBeGreaterThan(0);
    expect(within(dialog).getByText(/26 historical \(H\) entities not read/)).toBeTruthy();
    const golden = within(dialog).getByText(/Golden 1 Credit Union - 5860/).closest('tr');
    expect(within(golden).getByText('14,500,000.00')).toBeTruthy();
    expect(within(dialog).queryByText('Debit Balance')).toBeNull();
    // Only External loans start ticked (Oct 7): the intercompany one does not.
    expect(within(dialog).getByRole('checkbox', { name: /Due to Greens Global/ }).checked).toBe(false);
    expect(within(dialog).getByRole('button', { name: 'Create 2 Loans' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Golden 1/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create 1 Loan' }));
    await within(dialog).findByText('1 loan set up.');
    expect(api.createLoansFromLedger).toHaveBeenCalledWith(expect.objectContaining({ entities: '', historical: false, items: [{ entityCode: '12000', glAccount: '27300' }] }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(api.getLoansReview).toHaveBeenCalledTimes(2));
  });

  it('+ Add > From the Ledger: select all on the rows shown, quick filters, search, live count', async () => {
    render(<SetupDialog month="2026-09" pollMs={20} onClose={() => {}} onCreated={() => {}} />);
    const dialog = await screen.findByRole('dialog', { name: /Add loans from the ledger/ });
    await within(dialog).findByText('SBA EIDL Loan');
    const headerBox = () => within(dialog).getByRole('checkbox', { name: /Select (all|none) of the loans shown|Select all the loans shown/ });
    // Two of the three new rows ticked: the header is part-ticked. The default
    // ticks land a render after the rows show, so wait for them (slow CI).
    await waitFor(() => expect(headerBox().indeterminate).toBe(true));
    const header = headerBox();
    fireEvent.click(header);                                  // all
    expect(within(dialog).getByRole('button', { name: 'Create 3 Loans' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Select none of the loans shown' }));
    const none = within(dialog).getByRole('button', { name: 'Create 0 Loans' });
    expect(none.disabled).toBe(true);
    // Kind: Intercompany, then the header ticks only what is shown.
    fireEvent.click(within(within(dialog).getByRole('group', { name: 'Kind' })).getByRole('button', { name: 'Intercompany' }));
    expect(within(dialog).queryByText('SBA EIDL Loan')).toBeNull();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Select all the loans shown' }));
    expect(within(dialog).getByRole('button', { name: 'Create 1 Loan' })).toBeTruthy();
    fireEvent.click(within(within(dialog).getByRole('group', { name: 'Kind' })).getByRole('button', { name: 'All' }));
    // Search.
    fireEvent.change(within(dialog).getByLabelText('Search the proposed loans'), { target: { value: 'golden' } });
    expect(within(dialog).queryByText('SBA EIDL Loan')).toBeNull();
    expect(within(dialog).getByText(/Golden 1 Credit Union - 5860/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Search the proposed loans'), { target: { value: '' } });
    // Status: Set Up shows the loan already there, nothing to tick.
    fireEvent.click(within(within(dialog).getByRole('group', { name: 'Status' })).getByRole('button', { name: 'Set Up' }));
    expect(within(dialog).getByText('F&M Loan #6870')).toBeTruthy();
    expect(within(dialog).getByRole('checkbox', { name: 'Select all the loans shown' }).disabled).toBe(true);
  });

  it('+ Add > From the Ledger: a removed loan is offered again only under Show Removed', async () => {
    api.getLoanProposalsAsOf.mockImplementation(async () => ({ ...proposals, removed: 1, proposals: [...proposals.proposals, { entityCode: '15000', entityName: 'Greens Escondido, LLC.', glAccount: '27027', title: 'Calle Boveda Loan 27027', balance: 5000, lender: 'Calle Boveda', kind: 'external', status: 'dismissed', loanId: null, removedBy: 'charmi@greensglobal.com' }] }));
    render(<SetupDialog month="2026-09" pollMs={20} onClose={() => {}} onCreated={() => {}} />);
    const dialog = await screen.findByRole('dialog', { name: /Add loans from the ledger/ });
    await within(dialog).findByText('SBA EIDL Loan');
    expect(within(dialog).queryByText('Calle Boveda Loan 27027')).toBeNull();
    fireEvent.click(within(dialog).getByLabelText(/Show Removed/));
    expect(within(dialog).getByText('Calle Boveda Loan 27027')).toBeTruthy();
    expect(within(dialog).getByRole('checkbox', { name: /Calle Boveda/ }).checked).toBe(false);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Calle Boveda/ }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Golden 1/ }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /SBA EIDL/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create 1 Loan' }));
    await waitFor(() => expect(api.createLoansFromLedger).toHaveBeenCalled());
    expect(api.createLoansFromLedger.mock.calls[0][0].items).toEqual([{ entityCode: '15000', glAccount: '27027' }]);
  });

  it('polls the scan every few seconds, showing the progress until the table', async () => {
    let n = 0;
    api.getLoanProposalsAsOf.mockImplementation(async () => { n += 1; return n === 1 ? scanning(0, 317) : n === 2 ? scanning(120, 317) : proposals; });
    render(<SetupDialog month="2026-09" pollMs={20} onClose={() => {}} onCreated={() => {}} />);
    const dialog = await screen.findByRole('dialog', { name: /Add loans from the ledger/ });
    await within(dialog).findByText('Reading the ledger... 0 of 317 entities');
    await within(dialog).findByText('Reading the ledger... 120 of 317 entities');
    await within(dialog).findByText('SBA EIDL Loan');
    expect(within(dialog).queryByRole('progressbar')).toBeNull();
    expect(api.getLoanProposalsAsOf).toHaveBeenCalledTimes(3);
    expect(api.getLoanProposalsAsOf).toHaveBeenCalledWith({ asof: '2026-09-30', entities: [], historical: false });
  });

  it('shows why a scan failed and starts it over on Try Again', async () => {
    let n = 0;
    api.getLoanProposalsAsOf.mockImplementation(async () => { n += 1; if (n === 1) { const e = new Error('Accounting service error: the ledger is closed for maintenance'); e.status = 424; throw e; } return proposals; });
    render(<SetupDialog month="2026-09" pollMs={20} onClose={() => {}} onCreated={() => {}} />);
    const dialog = await screen.findByRole('dialog', { name: /Add loans from the ledger/ });
    await within(dialog).findByText(/closed for maintenance/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try Again' }));
    await within(dialog).findByText('SBA EIDL Loan');
  });

  it('+ Add > Manual adds a loan that is not in Intacct', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await newLoan(/Manual/);
    const dialog = await screen.findByRole('dialog', { name: 'Add a Loan by Hand' });
    fireEvent.change(within(dialog).getByLabelText('Lender'), { target: { value: 'Rajesh Family Trust' } });
    // The module's entity picker: found by its number, code on the left, (H) hidden.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Entity' }));
    expect(screen.queryByRole('option', { name: /Old Holdings/ })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Search entity by name or code'), { target: { value: '12000' } });
    const opt = screen.getByRole('option', { name: /Greens Global, Inc\./ });
    expect(opt.textContent.indexOf('12000')).toBeLessThan(opt.textContent.indexOf('Greens Global'));
    fireEvent.click(opt);
    expect(within(dialog).getByRole('button', { name: 'Entity' }).textContent).toContain('Greens Global, Inc. (12000)');
    fireEvent.change(within(dialog).getByLabelText('Loan #'), { target: { value: 'RFT-1' } });
    const bal = within(dialog).getByLabelText('Balance');
    fireEvent.change(bal, { target: { value: '250k' } });
    fireEvent.blur(bal);
    fireEvent.change(within(dialog).getByLabelText('Internal or External'), { target: { value: 'internal' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Loan' }));
    await waitFor(() => expect(api.createManualLoan).toHaveBeenCalled());
    expect(api.createManualLoan.mock.calls[0][0]).toMatchObject({ lender: 'Rajesh Family Trust', entityCode: '12000', loanNo: 'RFT-1', balance: 250000, internal: true });
    await waitFor(() => expect(api.getLoansReview).toHaveBeenCalledTimes(2));
  });

  it('Edit Loan edits the name, number, wiring and terms of the same row', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await editLoan('F&M Bank');
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    await waitFor(() => expect(api.getLoanAccounts).toHaveBeenCalledWith('15000', expect.any(String)));
    await within(dialog).findByText(/71200 Interest Expense - Other/);
    fireEvent.change(within(dialog).getByLabelText('Loan Name (Lender)'), { target: { value: 'F&M Bank - Escondido' } });
    fireEvent.change(within(dialog).getByLabelText('Loan #'), { target: { value: '6870-A' } });
    fireEvent.change(within(dialog).getByLabelText('Interest Account'), { target: { value: '71200' } });
    fireEvent.change(within(dialog).getByLabelText('Rate %'), { target: { value: '6.25' } });
    fireEvent.change(within(dialog).getByLabelText('Minimum DSCR'), { target: { value: '1.25' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateLoan).toHaveBeenCalled());
    const [id, , body] = api.updateLoan.mock.calls[0];
    expect(id).toBe('FL1');
    // Oct 22: only what changed - a field left alone is not re-saved; Loan # is the loan's own number now.
    expect(body).toEqual({ lender: 'F&M Bank - Escondido', loanNumber: '6870-A', interestAccount: '71200', ratePct: 6.25, covenantMin: 1.25 });
    expect(body).not.toHaveProperty('glAccount');      // the GL wiring is kept
    expect(body).not.toHaveProperty('internal');
  });

  // Charmi 10/07: "Browse" by "No statements folder" in the open loan - the
  // folder is picked in Egnyte and saved right there, no dialog.
  it('an open loan wires a missing Egnyte folder with Browse, in place', async () => {
    render(<LoansTab canEdit />);
    fireEvent.click(await rowOf('F&M Bank'));
    // 12/11/2026 (Neil): the folders lead the loan's sheet, right under its sentence.
    const detail = await screen.findByRole('group', { name: 'Egnyte Folders' });
    expect(within(detail).getByRole('link', { name: 'Documents' }).getAttribute('title')).toBe('Open F&M in Egnyte');   // a button-like link, 12/30/2026
    expect(within(detail).queryByRole('button', { name: 'Add Documents Folder' })).toBeNull();   // already wired
    fireEvent.click(within(detail).getByRole('button', { name: 'Add Statements Folder' }));
    fireEvent.click(await screen.findByRole('button', { name: /Pick in Statements Folder/ }));
    await waitFor(() => expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { statementsPath: '/Shared/Loans/F&M/Statements' }));
    await waitFor(() => expect(api.getLoansReview).toHaveBeenCalledTimes(2));
  });

  it('a viewer sees no Browse in an open loan', async () => {
    render(<LoansTab />);
    fireEvent.click(await rowOf('F&M Bank'));
    const detail = await screen.findByRole('group', { name: 'Egnyte Folders' });
    expect(within(detail).getByText(/No statements folder/)).toBeTruthy();
    expect(within(detail).queryByRole('button', { name: /Add .* Folder/ })).toBeNull();
  });

  // Item 47 (BLOCKER, Charmi 23:21): the pencil opened Change Loan and it closed by itself.
  it('Edit opens Edit Loan and it stays open: a double-click, a drag out of a field, fields editable, Save', async () => {
    const user = userEvent.setup();
    render(<LoansTab canEdit />);
    fireEvent.click(await rowOf('F&M Bank'));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    const backdrop = dialog.parentElement;
    expect(backdrop.className).toContain('modal-overlay');
    // The second click of a double-click lands on the backdrop that just appeared.
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop, { detail: 2 });
    expect(screen.getByRole('dialog', { name: 'Edit Loan' })).toBeTruthy();
    // Selecting a field's text and letting go outside the window: the press was in the field.
    const rate = within(dialog).getByLabelText('Rate %');
    fireEvent.mouseDown(rate);
    fireEvent.click(backdrop);
    expect(screen.getByRole('dialog', { name: 'Edit Loan' })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 450));
    expect(screen.getByRole('dialog', { name: 'Edit Loan' })).toBeTruthy();
    // Fields editable.
    await user.clear(rate);
    await user.type(rate, '7.25');
    await user.clear(within(dialog).getByLabelText('Maturity'));
    fireEvent.change(within(dialog).getByLabelText('Maturity'), { target: { value: '2030-01-31' } });
    const pay = within(dialog).getByLabelText('Monthly Payment');
    await user.clear(pay);
    await user.type(pay, '12,500');
    fireEvent.blur(pay);
    fireEvent.change(within(dialog).getByLabelText('Loan Type'), { target: { value: 'line_of_credit' } });
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateLoan).toHaveBeenCalled());
    const [id, , body] = api.updateLoan.mock.calls[0];
    expect(id).toBe('FL1');
    expect(body).toMatchObject({ ratePct: 7.25, maturity: '2030-01-31', monthlyPayment: 12500, loanType: 'line_of_credit' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Loan' })).toBeNull());
  });

  // Neil, 12/30/2026: the form opens on what people change, the wiring last.
  it('Edit Loan reads terms first, the ledger wiring last', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await editLoan('F&M Bank');
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    const at = (text) => dialog.textContent.indexOf(text);
    const order = ['Terms', 'Original Principal', 'Prepayment Penalty', 'Recourse', 'Loan Officer', 'Egnyte Folders', 'Ledger Wiring'].map(at);
    expect(order.every((x) => x > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('a deliberate click on the backdrop still closes Edit Loan', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await editLoan('F&M Bank');
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    await new Promise((r) => setTimeout(r, 450));
    fireEvent.mouseDown(dialog.parentElement);
    fireEvent.click(dialog.parentElement, { detail: 1 });
    expect(screen.queryByRole('dialog', { name: 'Edit Loan' })).toBeNull();
  });

  it('removes a loan with a press and hold in its "..." menu; a tap does nothing', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    openActions('F&M Bank');
    const hold = await screen.findByRole('button', { name: 'Remove F&M Bank, press and hold' });
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(hold, { button: 0, pointerId: 1 });
    expect(api.deleteLoan).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
      await act(async () => { vi.advanceTimersByTime(1200); });
    } finally { vi.useRealTimers(); }
    await waitFor(() => expect(api.deleteLoan).toHaveBeenCalledWith('FL1'));
    await screen.findByText(/Removed F&M Bank \(Greens Escondido, LLC\.\)\. \+ New > From the Ledger will not offer it again/);
    await waitFor(() => expect(api.getLoansReview).toHaveBeenCalledTimes(2));
  });

  it('adds a line of credit from + New: its limit, never an original principal (Neil, 12/28/2026)', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await newLoan(/^Line of Credit/);
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a Line of Credit' }));
    expect(dialog.getByLabelText('Loan Type').value).toBe('line_of_credit');
    expect(dialog.queryByLabelText('Original Principal')).toBeNull();
    const limit = dialog.getByLabelText('Credit Limit');
    fireEvent.change(limit, { target: { value: '1,800,000' } });
    fireEvent.blur(limit);
    // The same form is a term loan again when the type says so.
    fireEvent.change(dialog.getByLabelText('Loan Type'), { target: { value: 'term' } });
    expect(dialog.getByLabelText('Original Principal')).toBeTruthy();
    expect(dialog.queryByLabelText('Credit Limit')).toBeNull();
    fireEvent.change(dialog.getByLabelText('Loan Type'), { target: { value: 'line_of_credit' } });
    fireEvent.change(dialog.getByLabelText('Lender'), { target: { value: 'City National Bank' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Entity' }));
    fireEvent.click(await screen.findByRole('option', { name: /Greens Global, Inc\./ }));
    fireEvent.click(dialog.getByRole('button', { name: 'Add Line of Credit' }));
    await waitFor(() => expect(api.createManualLoan).toHaveBeenCalled());
    expect(api.createManualLoan.mock.calls[0][0]).toMatchObject({ lender: 'City National Bank', loanType: 'line_of_credit', creditLimit: 1800000, originalPrincipal: null, balance: 0 });
  });

  it('shows Draws only for a Line of Credit', async () => {
    api.getLoansReview.mockImplementation(async () => ({ ...review, loans: [loan({ lineOfCredit: true, loanType: 'line_of_credit', draws: 25000 })] }));
    render(<LoansTab canEdit />);
    const fm = await rowOf('F&M Bank');
    expect(within(fm).getByText('Line of Credit')).toBeTruthy();
    fireEvent.click(fm);
    const detail = await openedLoan();
    await within(detail).findByText('October payment');
    expect(within(detail).getByRole('columnheader', { name: 'Draws' })).toBeTruthy();
  });

  it('says so when nothing was posted in the period, and opens on the last closed month', async () => {
    api.getLoansReview.mockImplementation(async () => ({ ...review, loans: review.loans.map((l) => ({ ...l, principalPaid: 0, interestPaid: null, debtService: 0 })) }));
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    const { from, to } = api.getLoansReview.mock.calls[0][0];
    const now = new Date();
    const last = new Date(now.getFullYear(), now.getMonth(), 0);
    expect(to).toBe(`${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`);
    expect(from).toBe(`${to.slice(0, 8)}01`);
    // 12/11/2026 (Neil): a phrase of the summary sentence, not a notice of its own.
    expect(document.querySelector('.acct-loan-summary').textContent).toContain('nothing posted 10/01/2026 - 10/06/2026');
    expect(screen.queryByText(/No payments posted/)).toBeNull();
  });

  it('Loan Planning is the third tab: the mortgage calculator and the planned loans (Charmi, item 25)', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('tab', { name: 'Loan Planning' }));
    expect(await screen.findByText('Loan Calculator')).toBeTruthy();
    await waitFor(() => expect(api.getPlannedLoans).toHaveBeenCalled());
    expect(await screen.findByText(/No planned loans yet/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Save Planned Loan/ })).toBeTruthy();
  });

  it('Stress Test is its own tab: addback saved per entity, a loan left out and restored, a loan opened to edit', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('tab', { name: 'Stress Test' }));
    await waitFor(() => expect(api.getLoanStressSettings).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).toBeNull();                    // not a pop-up
    expect(screen.getByRole('columnheader', { name: 'Addback' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Adjusted NOI' })).toBeTruthy();
    const add = screen.getByLabelText('Addback of Greens Escondido, LLC.');
    fireEvent.change(add, { target: { value: '25k' } });
    fireEvent.blur(add);
    await waitFor(() => expect(api.saveLoanStressEntity).toHaveBeenCalledWith('15000', { addback: 25000 }));
    const note = screen.getByLabelText('Addback note of Greens Escondido, LLC.');
    fireEvent.change(note, { target: { value: 'Depreciation' } });
    fireEvent.blur(note);
    await waitFor(() => expect(api.saveLoanStressEntity).toHaveBeenCalledWith('15000', { addbackNote: 'Depreciation' }));
    // NOI basis per entity.
    fireEvent.change(screen.getByLabelText('NOI basis of Greens Escondido, LLC.'), { target: { value: 'ytd' } });
    await waitFor(() => expect(api.getLoanEntityNoi).toHaveBeenCalledWith(expect.objectContaining({ entities: ['15000'] })));
    // Filters: Below Covenant Only leaves MCD (DSCR 1.0x).
    fireEvent.click(screen.getByLabelText('Below Covenant Only'));
    // Trash leaves the loan out of the run; Show Excluded restores it.
    fireEvent.click(screen.getByLabelText('Below Covenant Only'));
    fireEvent.click(screen.getByRole('button', { name: 'Leave Chase out of the stress test' }));
    await waitFor(() => expect(api.setLoanStressExcluded).toHaveBeenCalledWith('FL2', true));
    fireEvent.click(screen.getByLabelText(/Show Excluded/));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(api.setLoanStressExcluded).toHaveBeenCalledWith('FL2', false));
    // The eye opens that loan; Edit is there, not here (Neil, 12/31/2026).
    expect(screen.queryByRole('button', { name: 'Edit Chase' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open Chase' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /- Chase$/ })).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    expect(within(dialog).getByLabelText('Loan Name (Lender)').value).toBe('Chase');
  });

  it('shows skeleton rows while the ledger is read, and a failed read is not "no loans"', async () => {
    let fail;
    api.getLoansReview.mockImplementation(() => new Promise((_r, rej) => { fail = rej; }));
    const { container } = render(<LoansTab canEdit />);
    await waitFor(() => expect(container.querySelectorAll('.nx-skel').length).toBeGreaterThan(10));
    // No fake zeros in the bar while nothing is read (11/11/2026, picture 6).
    expect(container.textContent).not.toMatch(/Loans\s*0\s*·\s*Balance/);
    expect(screen.getByRole('status', { name: 'Loading' })).toBeTruthy();
    const e = new Error('Accounting service error: timeout');
    e.status = 424;
    fail(e);
    await screen.findByText(/timeout/);
    expect(screen.queryByText(/No loans set up/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
  });

  it('says what it looked for when nothing is set up', async () => {
    api.getLoansReview.mockImplementation(async () => ({ ...review, loans: [] }));
    render(<LoansTab canEdit />);
    await screen.findByText('No loans set up for the entities you may read.');
    expect(screen.getByText(/whose title says Loan, Mortgage, Note Payable/)).toBeTruthy();
  });

  it('says so when the accounting service is not connected, and hides + Add', async () => {
    api.getLoansReview.mockImplementation(async () => { const e = new Error('Accounting service is not configured (ACCOUNTING_BASE_URL / ACCOUNTING_INTERNAL_KEY)'); e.status = 503; throw e; });
    render(<LoansTab canEdit />);
    await screen.findByText('Loans & Financing is not available here.');
    expect(screen.queryByRole('button', { name: /Add/ })).toBeNull();
  });

  it('exports the loans shown as a table', () => {
    const t = _test.loansTable(_test.visibleLoans(review.loans), { from: '2026-10-01', to: '2026-10-06', entityLabel: 'All Entities' });
    expect(t.rows).toHaveLength(4);
    expect(t.columns.map((c) => c.label).slice(0, 5)).toEqual(['Lender', 'Loan #', 'GL Code', 'Entity', 'Monthly Payment']);
    expect(t.totals[6]).toBe(1252000 + 400000 + 20000);   // Golden 1's debit balance is not owed (12/02/2026)
    expect(t.subtitle).toContain('10/06/2026');
  });
});

// Oct 7 (items 9, 21, 32, 33): the module's shared controls on Loans.
describe('LoansTab shared controls', () => {
  it('has the standard Customize: Row Density, Rows per Page, Show Historical Entities; closed loans are the Status filter', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    const btn = screen.getByRole('button', { name: /Customize/ });
    expect(btn.querySelector('.lucide-sliders-horizontal')).toBeTruthy();
    expect(btn.querySelector('.lucide-settings-2')).toBeNull();
    fireEvent.click(btn);
    const panel = screen.getByRole('dialog', { name: 'Customize' });
    expect(within(panel).getByRole('group', { name: 'Row Density' })).toBeTruthy();
    expect(within(panel).getByRole('group', { name: 'Rows per Page' })).toBeTruthy();
    expect(within(panel).getByLabelText(/Show Historical Entities/)).toBeTruthy();
    expect(within(panel).queryByLabelText(/Show Closed Loans/)).toBeNull();
    expect(screen.getByRole('button', { name: '1 closed not shown' })).toBeTruthy();
  });

  it('pages the loans from Customize > Rows per Page; totals and exports cover every loan', async () => {
    const { container } = render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Rows per Page' })).getByRole('button', { name: 'Other' }));
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '2' } });
    await screen.findByText(/Page 1 of 2/);
    expect(container.querySelectorAll('tbody.loan')).toHaveLength(2);
    // The footer totals all four open loans, not the page.
    expect(within(container.querySelector('tfoot')).getByText('1,672,000.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText(/Page 2 of 2/);
    expect(container.querySelectorAll('tbody.loan')).toHaveLength(2);
    // The export table is built from every loan shown by the filters.
    expect(_test.loansTable(_test.visibleLoans(review.loans), { from: '2026-10-01', to: '2026-10-06', entityLabel: 'All Entities' }).rows).toHaveLength(4);
  });

  it('has a resize handle on every column, and + New is the one create button', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    for (const name of ['Lender', 'Entity', 'Balance', 'Rate', 'Paid in Period', 'Maturity', 'DSCR']) {
      expect(screen.getByRole('separator', { name: `Resize the ${name} column` })).toBeTruthy();
    }
    expect(screen.getAllByRole('columnheader', { name: 'Balance' }).length).toBeGreaterThan(0);
    const add = screen.getByRole('button', { name: 'New' });
    expect(add.textContent).toContain('New');
    fireEvent.click(add);
    const menu = await screen.findByRole('menu', { name: 'New Loan' });
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual([
      expect.stringContaining('From the Ledger'), expect.stringContaining('Manual'), expect.stringContaining('Line of Credit'),
    ]);
  });

  it('Balance and Principal Paid open the ledger lines behind them in Reports', async () => {
    const seen = [];
    const onNav = (e) => seen.push(['nav', e.detail]);
    const onDrill = (e) => seen.push(['drill', e.detail]);
    window.addEventListener('nexus:navigate', onNav);
    window.addEventListener('nexus:accounting-drill', onDrill);
    try {
      render(<LoansTab canEdit />);
      await rowOf('F&M Bank');
      fireEvent.click(screen.getByRole('button', { name: 'Ledger lines behind the balance of F&M Bank' }));
      expect(seen[0]).toEqual(['nav', { view: 'accounting', sub: 'rpt-pnl' }]);
      expect(seen[1][1]).toMatchObject({ account: '27100', entity: '15000', from: '' });
      fireEvent.click(screen.getByRole('button', { name: 'Ledger lines behind the principal paid on F&M Bank' }));
      expect(seen[3][1]).toMatchObject({ account: '27100', entity: '15000', from: expect.stringMatching(/^\d{4}-\d{2}-01$/) });
      fireEvent.click(screen.getByRole('button', { name: 'Show or Hide Columns' }));
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Columns' })).getByLabelText('Interest Paid'));
      fireEvent.click(screen.getByRole('button', { name: 'Ledger lines behind the interest paid on F&M Bank' }));
      expect(seen[5][1]).toMatchObject({ account: '71100', entity: '15000' });
    } finally {
      window.removeEventListener('nexus:navigate', onNav);
      window.removeEventListener('nexus:accounting-drill', onDrill);
    }
  });

  it('the Stress Test has one entity picker (the bar\'s), its answer beside the loans, the standard Customize and resizable columns', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('tab', { name: 'Stress Test' }));
    await waitFor(() => expect(api.getLoanStressSettings).toHaveBeenCalled());
    expect(screen.getByRole('separator', { name: 'Resize the Adjusted NOI column' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Entit/ }).length).toBe(1);
    expect(screen.getAllByRole('columnheader').map((h) => h.getAttribute('aria-label')).slice(0, 5)).toEqual(['Entity', 'Loans', 'DSCR', 'Result', 'Debt Service']);
    // An account that went the wrong way (Golden 1) is owed to the entity: not tested as its debt.
    expect(screen.queryByRole('button', { name: 'Open Golden 1 Credit Union' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    expect(screen.getByRole('group', { name: 'Rows per Page' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Row Density' })).toBeTruthy();
  });
});

// Oct 14 (Charmi and Neil, feedback of 10/13).
describe('LoansTab - Oct 14 feedback', () => {
  it('a liability on the wrong side says Check Sign, never Debit Balance', async () => {
    render(<LoansTab canEdit />);
    const golden = await rowOf('Golden 1 Credit Union');
    expect(within(golden).getByText('Check Sign')).toBeTruthy();
    expect(within(golden).getByText('14,500,000.00')).toBeTruthy();
    expect(within(await rowOf('F&M Bank')).queryByText('Check Sign')).toBeNull();
    expect(screen.queryByText('Debit Balance')).toBeNull();
  });

  // Neil, 12/31/2026: "we should not be able to edit directly from the loan screen
  // without going in and clicking edit after selecting the loan".
  it('the typed terms are read in the list: a click on one opens the loan and changes nothing', async () => {
    // 12/11/2026: a whole month in which F&M paid less than its monthly payment.
    const month = { ...review, from: '2026-10-01', to: '2026-10-31', loans: review.loans.map((l) => (l.id === 'FL1' ? { ...l, principalPaid: 2000, debtService: 8000 } : l)) };
    api.getLoansReview.mockImplementation(async () => month);
    render(<LoansTab canEdit />);
    const fm = await rowOf('F&M Bank');
    // Paid 8,000.00 of the 10,000.00 a month: "expected" under it, in the warning color.
    const expected = within(fm).getByText(/^expected/);
    expect(expected.textContent).toBe('expected 10,000.00');
    expect(expected.className).toContain('soon');
    expect(screen.queryByRole('button', { name: /^Change / })).toBeNull();
    expect(fm.querySelector('input, select, [data-datefield]')).toBeNull();
    fireEvent.click(within(fm).getByText('6.10%'));
    expect(await openedLoan()).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Edit Loan' })).toBeNull();
    expect(api.updateLoan).not.toHaveBeenCalled();
  });

  it('a viewer sees the terms as plain text', async () => {
    render(<LoansTab />);
    const fm = await rowOf('F&M Bank');
    expect(within(fm).getByText('6.10%')).toBeTruthy();
    expect(within(fm).queryByRole('button', { name: /Change Rate/ })).toBeNull();
    expect(within(fm).queryByRole('button', { name: /Actions for/ })).toBeNull();
  });

  it('a flag that rests on the default minimum says so', () => {
    expect(dscrCovenantText({ dscr: 1.0, belowCovenant: true, covenantMin: 1.35, covenantTyped: false })).toBe('1.00x - Below 1.35x (default)');
    expect(dscrCovenantText({ dscr: 1.0, belowCovenant: true, covenantMin: 1.2, covenantTyped: true })).toBe('1.00x - Below 1.20x');
    expect(dscrCovenantText({ dscr: 2.2, belowCovenant: false, covenantMin: 1.35, covenantTyped: false })).toBe('2.20x');
  });

  it('asks for a loan\'s own interest account when none is linked; no Interest Shared tag (Charmi, Oct 22)', async () => {
    api.getLoansReview.mockImplementation(async () => ({ ...review, loans: [loan({ interestSource: 'none', interestAccounts: [], interestAccount: '' }), loan({ id: 'FL2', lender: 'Chase', interestSource: 'shared' })] }));
    render(<LoansTab canEdit />);
    expect(within(await rowOf('F&M Bank')).getByText('Link Interest Account')).toBeTruthy();
    expect(within(await rowOf('Chase')).queryByText('Interest Shared')).toBeNull();
  });

  it('+ Add > From the Ledger reads active entities only, even with Show Historical Entities on; the box opts in', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.click(screen.getByLabelText(/Show Historical Entities/));
    await newLoan(/From the Ledger/);
    const dialog = await screen.findByRole('dialog', { name: /Add loans from the ledger/ });
    await within(dialog).findByText('SBA EIDL Loan');
    expect(api.getLoanProposalsAsOf).toHaveBeenLastCalledWith(expect.objectContaining({ historical: false }));
    fireEvent.click(within(dialog).getByLabelText(/Include Historical Entities/));
    await waitFor(() => expect(api.getLoanProposalsAsOf).toHaveBeenLastCalledWith(expect.objectContaining({ historical: true })));
  });
});

// Oct 22 (Charmi): GL Code beside the real Loan #, no Interest Shared tag,
// Edit Loan saves only what changed (the "Can't reach Nexus" on wiring a
// folder), Browse says when Egnyte is not connected, the vendor wiring.
describe('LoansTab, Oct 22 feedback', () => {
  it('shows the GL code in its own column and "-" for a loan with no number yet', async () => {
    api.getLoansReview.mockImplementation(async () => ({ ...review, loans: [loan({ loanNo: '', glCode: '27100' })] }));
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    // Loan # and GL Code are columns to show (12/02/2026: off by default, the GL rides under the lender).
    fireEvent.click(screen.getByRole('button', { name: 'Show or Hide Columns' }));
    const cols = within(await screen.findByRole('dialog', { name: 'Columns' }));
    fireEvent.click(cols.getByLabelText('Loan #'));
    fireEvent.click(cols.getByLabelText('GL Code'));
    const fm = await rowOf('F&M Bank');
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    const cells = within(fm).getAllByRole('cell').map((c) => c.textContent);
    expect(cells[heads.indexOf('Loan #')]).toBe('-');
    expect(cells[heads.indexOf('GL Code')]).toBe('27100');
  });

  it('editBody sends only the fields changed', async () => {
    const { editBody, editStart } = await import('./LoanDialogs');
    const l = loan({ vendorId: '', vendorName: '' });
    const start = editStart(l);
    expect(editBody(l, start, start)).toEqual({});
    // Cleared terms go as null (not set), never a typed 0.
    const typed = loan({ ratePct: 6.1, monthlyPayment: 10000, covenantTyped: true, covenantMin: 1.5 });
    const was = editStart(typed);
    expect(editBody(typed, was, { ...was, ratePct: '', monthlyPayment: null, covenantMin: '' })).toEqual({ ratePct: null, monthlyPayment: null, covenantMin: null });
    expect(editBody(l, start, { ...start, docsPath: ' /Shared/Loans/New ' })).toEqual({ docsPath: '/Shared/Loans/New' });
    expect(editBody(l, start, { ...start, vendorId: 'V-FM', vendorName: 'F&M Bank' })).toEqual({ vendorId: 'V-FM', vendorName: 'F&M Bank' });
    // Clearing a number the loan row itself carried clears it there too.
    expect(editBody({ ...l, loanNoStored: '6870' }, start, { ...start, loanNumber: '' })).toEqual({ loanNumber: '', loanNo: '' });
    // ...but never the GL account a ledger loan stored as its number.
    expect(editBody({ ...l, loanNo: '', loanNoStored: '27100' }, { ...start, loanNumber: 'X' }, { ...start, loanNumber: '' })).toEqual({ loanNumber: '' });
  });

  it('an Edit Loan that only wires a folder sends only the folder', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await editLoan('F&M Bank');
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    fireEvent.change(within(dialog).getByLabelText('Statements Folder'), { target: { value: '/Shared/Loans/F&M/Statements' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { statementsPath: '/Shared/Loans/F&M/Statements' }));
  });

  it('Browse says so when Egnyte is not connected, instead of failing', async () => {
    api.egnyteStatus.mockImplementationOnce(async () => ({ configured: true, oauth: { enabled: true, mustConnect: true } }));
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await editLoan('F&M Bank');
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Browse for Statements Folder' }));
    expect(await within(dialog).findByText(/Your Egnyte account is not connected to Nexus yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Pick in Statements Folder/ })).toBeNull();
    // Connected: the picker opens.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Browse for Statements Folder' }));
    expect(await screen.findByRole('button', { name: /Pick in Statements Folder/ })).toBeTruthy();
  });

  it('egnyteNotReady words each case', async () => {
    const { egnyteNotReady } = await import('./LoanDialogs');
    expect(egnyteNotReady({ configured: false })).toMatch(/not connected to Nexus yet/);
    expect(egnyteNotReady({ configured: true, oauth: { mustConnect: true } })).toMatch(/Your Egnyte account/);
    expect(egnyteNotReady({ configured: true, oauth: { mustConnect: false } })).toBe('');
    expect(egnyteNotReady(null)).toBe('');
  });

  it('Edit Loan wires the lender\'s vendor from the loan\'s accounts', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    await editLoan('F&M Bank');
    const dialog = await screen.findByRole('dialog', { name: 'Edit Loan' });
    await waitFor(() => expect(api.getLoanVendors).toHaveBeenCalledWith('15000', ['27100', '71100', '71200'], expect.any(String)));
    await waitFor(() => expect(dialog.querySelector('#loan-vendor-list option')).toBeTruthy());
    fireEvent.change(within(dialog).getByLabelText('Vendor (Lender)'), { target: { value: 'V-FM' } });
    expect(within(dialog).getByText(/F&M Bank: Interest Paid and Principal Paid count only this vendor's lines/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { vendorId: 'V-FM', vendorName: 'F&M Bank' }));
  });

  it('the Interest Paid hover says why a figure is negative', () => {
    const t = _test.interestTitle(loan({ interestPaid: -5680.22 }));
    expect(t).toMatch(/Negative: more was credited/);
    expect(_test.interestTitle(loan({ interestSource: 'vendor', vendorId: 'V-FM', vendorName: 'F&M Bank' }))).toMatch(/vendor lines only \(F&M Bank\)/);
  });
});

describe('paymentRows with a vendor', () => {
  it('counts only the vendor\'s lines and still walks the balance over every line', async () => {
    const { paymentRows } = await import('./LoanDetail');
    const h = {
      principal: { truncated: false, lines: [
        { date: '2026-10-01', entryId: 'a', entryNo: 'AP-1', debit: 4000, credit: 0, vendorId: 'V-FM' },
        { date: '2026-09-30', entryId: 'b', entryNo: 'GJ-9', debit: 1000, credit: 0, vendorId: '' },
      ] },
      interest: [{ lines: [{ date: '2026-10-01', entryId: 'a', entryNo: 'AP-1', debit: 6000, credit: 0, vendorId: 'V-FM' }, { date: '2026-09-30', entryId: 'b', entryNo: 'GJ-9', debit: 0, credit: 1000, vendorId: '' }] }],
    };
    const rows = paymentRows(h, { vendorId: 'V-FM', owedAtEnd: 100000 });
    expect(rows.map((r) => [r.entryNo, r.principal, r.interest])).toEqual([['AP-1', 4000, 6000]]);
    expect(paymentRows(h, {}).length).toBe(2);
  });
});
// Neil, 12/30/2026: the maturity's box followed the computer's region (30-06-2027
// in India), Change Loan was hard to find, and an entry opened behind the sheet.
describe('LoansTab, one loan edited (Neil, 12/30/2026)', () => {
  const openSheet = async () => { fireEvent.click(await rowOf('F&M Bank')); return openedLoan(); };

  it('the open loan is read only: its terms change under Edit, the maturity from the Nexus calendar', async () => {
    render(<LoansTab canEdit />);
    const sheet = await openSheet();
    expect(within(sheet).queryByRole('button', { name: /^Change / })).toBeNull();
    expect(sheet.querySelector('input, select, [data-datefield]')).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('dialog', { name: 'Edit Loan' });
    const box = within(form).getByLabelText('Maturity', { selector: '[data-datefield]' });
    expect(document.querySelector('input[type="date"]')).toBeNull();
    fireEvent.change(box, { target: { value: '2030-01-31' } });
    expect(api.updateLoan).not.toHaveBeenCalled();                       // nothing until Save
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { maturity: '2030-01-31' }));
    expect(await openedLoan()).toBeTruthy();
  });

  // Review, 12/31/2026: the sheet said the old rate for about 40 seconds, and Edit Loan opened on it.
  it('a saved term shows at once, and the ledger is read again only when the save changed what it answers', async () => {
    api.updateLoan.mockImplementationOnce(async () => ({ ok: true, ledger: false, loan: { ratePct: 7.125, covenantMin: 2.5, covenantTyped: true } }));
    render(<LoansTab canEdit />);
    const sheet = await openSheet();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('dialog', { name: 'Edit Loan' });
    fireEvent.change(within(form).getByLabelText('Rate %'), { target: { value: '7.125' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sheet.querySelector('.acct-loan-lead').textContent).toContain('at 7.125% fixed'));
    expect(within(sheet).getByText(/0\.30x below the minimum of 2\.50x/)).toBeTruthy();
    expect(api.getLoansReview).toHaveBeenCalledTimes(1);
    // Opened again, the form is on what was saved.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' }));
    expect((await screen.findByLabelText('Rate %')).value).toBe('7.125');
  });

  it('a read that began before a save never puts the old term back (01/01/2027)', async () => {
    kept.hit = { data: review, savedAt: '2026-10-06T15:00:00Z' };
    let land;
    api.getLoansReview.mockImplementationOnce(() => new Promise((ok) => { land = () => ok(review); }));
    api.updateLoan.mockImplementationOnce(async () => ({ ok: true, ledger: false, loan: { ratePct: 7.125 } }));
    render(<LoansTab canEdit />);
    const sheet = await openSheet();                                     // the kept copy, while the ledger is read
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('dialog', { name: 'Edit Loan' });
    fireEvent.change(within(form).getByLabelText('Rate %'), { target: { value: '7.125' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sheet.querySelector('.acct-loan-lead').textContent).toContain('at 7.125% fixed'));
    kept.saved.length = 0;
    await act(async () => { land(); });
    await waitFor(() => expect(kept.saved.length).toBe(1));              // the read is in
    expect(kept.saved[0].data.loans[0].ratePct).toBe(7.125);
    expect(sheet.querySelector('.acct-loan-lead').textContent).toContain('at 7.125% fixed');
  });

  it('a read that fails after a save keeps the figures and says why', async () => {
    render(<LoansTab canEdit />);
    const sheet = await openSheet();
    api.getLoansReview.mockImplementationOnce(async () => { throw new Error('The ledger timed out'); });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('dialog', { name: 'Edit Loan' });
    fireEvent.change(within(form).getByLabelText('Rate %'), { target: { value: '7' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/The ledger timed out The figures below are from/);
    expect(await openedLoan()).toBeTruthy();
    expect(screen.getAllByText('F&M Bank').length).toBeGreaterThan(0);
  });

  it('Enter in Find an Asset searches, it does not save the form', async () => {
    render(<LoansTab canEdit />);
    fireEvent.click(within(await openSheet()).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByRole('dialog', { name: 'Edit Loan' });
    expect(fireEvent.keyDown(within(form).getByLabelText('Find an asset'), { key: 'Enter' })).toBe(false);
  });

  it('a calculation being typed is still there after a look at the loans', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.click(screen.getByRole('tab', { name: 'Loan Planning' }));
    fireEvent.change(await screen.findByLabelText('Interest Rate %'), { target: { value: '6.25' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Loans' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Loan Planning' }));
    expect(screen.getByLabelText('Interest Rate %').value).toBe('6.25');
  });

  it('a phone reads a loan as a row with what is owed, and a tap opens it', async () => {
    const real = window.matchMedia;
    const spy = vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ ...real(q), matches: q === '(max-width: 640px)', addEventListener() {}, removeEventListener() {} }));
    try {
      render(<LoansTab canEdit />);
      const row = await screen.findByRole('button', { name: 'Open Greens Escondido, LLC. - F&M Bank' });
      expect(row.textContent).toContain('1,252,000.00');
      expect(screen.queryByRole('table')).toBeNull();
      fireEvent.click(row);
      expect(await openedLoan()).toBeTruthy();
    } finally { spy.mockRestore(); }
  });

  it('Edit is the green button, last before the X; a viewer has none', async () => {
    const { unmount } = render(<LoansTab canEdit />);
    const sheet = await openSheet();
    const edit = within(sheet).getByRole('button', { name: 'Edit' });
    expect(edit.className).toBe('primary-btn');
    expect(edit.nextElementSibling.getAttribute('aria-label')).toBe('Close');
    unmount();
    render(<LoansTab />);
    expect(within(await openSheet()).queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('the sheet stays under the side panel an entry opens in, and under the forms', () => {
    const css = readFileSync('src/style.css', 'utf8');
    const panel = Number(/\.acct-side-panel \{[^}]*z-index: (\d+)/.exec(css)[1]);
    expect(SHEET_Z).toBeLessThan(panel);
    expect(panel).toBeLessThan(500);
  });
});

describe('loan wording helpers (UX pass)', () => {
  it('asks about a rate typed as a fraction, never about a real percent', () => {
    expect(rateHint('0.065')).toBe('Did you mean 6.5% rather than 0.065%?');
    expect(rateHint('6.5')).toBe('');
    expect(rateHint('61')).toBe('Is 61% right? It is far above any usual loan.');
    expect(rateHint('')).toBe('');
  });
  it('says a covenant breach in words beside the color', () => {
    expect(dscrCovenantText({ dscr: 1.12, belowCovenant: true, covenantMin: 1.25 })).toBe('1.12x - Below 1.25x');
    expect(dscrCovenantText({ dscr: 1.5, belowCovenant: false, covenantMin: 1.25 })).toBe('1.50x');
    expect(dscrCovenantText({ dscr: null })).toBe('-');
  });
});

// Charmi, Teams 11/19/2026 ("Can you clean the UI for loans and finance ...
// it is very hard to work with"): the loan opens as a sheet from the right,
// the missing terms are one click away, flags are words.
describe('LoansTab, the 11/19 clean-up', () => {
  it('opens a loan as a sheet: the terms, the period, the wiring and the two tools', async () => {
    render(<LoansTab canEdit />);
    fireEvent.click(await rowOf('F&M Bank'));
    const sheet = await openedLoan();
    // The borrower first, then what secures it, then the lender and the loan number (Neil, 12/31/2026).
    expect(within(sheet).getByRole('heading', { level: 3 }).textContent).toBe('Greens Escondido, LLC.');
    expect(sheet.querySelector('.modal-header').textContent).toContain('F&M Bank · Loan # 6870 · Term Loan');
    expect(within(sheet).getByRole('heading', { name: 'Terms' })).toBeTruthy();
    // Each tool stands with what it is about: the stress test with the coverage, the lender's file with the schedule.
    expect(within(within(sheet).getByRole('region', { name: 'Debt Coverage' })).getByRole('button', { name: 'Stress Test' })).toBeTruthy();
    expect(within(within(sheet).getByRole('region', { name: 'Amortization Schedule' })).getByRole('button', { name: 'Upload Lender\'s Schedule' })).toBeTruthy();
    // It opens on one sentence, the folders right under it.
    const lead = sheet.querySelector('.acct-loan-lead');
    expect(lead.textContent).toBe('1,252,000.00 owed as of 10/06/2026, at 6.10% fixed, 10,000.00 a month, matures 06/30/2027 - in 8 months.');
    expect(within(sheet).getByRole('group', { name: 'Egnyte Folders' })).toBeTruthy();
    // How it is read from the ledger is one quiet line at the foot - no Wiring and Folders grid.
    expect(within(sheet).queryByText('Wiring and Folders')).toBeNull();
    const read = within(sheet).getByLabelText('How It Is Read');
    expect(read.textContent).toBe('Read from the ledger: principal from GL 27100 F&M Loan #6870; interest from GL 71100 Interest - F&M 6870 (matched by the account titles).');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('dialog', { name: /Edit Loan/ })).toBeTruthy();
    expect(await openedLoan()).toBeTruthy();   // the sheet stays under it
  });

  it('a posted figure in the sheet opens its ledger lines, like the table (audit 11/19)', async () => {
    const seen = [];
    const onDrill = (e) => seen.push(e.detail);
    window.addEventListener('nexus:accounting-drill', onDrill);
    try {
      render(<LoansTab canEdit />);
      fireEvent.click(await rowOf('F&M Bank'));
      const sheet = await openedLoan();
      fireEvent.click(within(sheet).getByRole('button', { name: 'Ledger lines behind the balance of F&M Bank' }));
      expect(seen[0]).toMatchObject({ account: '27100', entity: '15000', from: '' });
      // A total of the payments shown opens the lines of its account, in the side panel.
      fireEvent.click(await within(sheet).findByRole('button', { name: 'Ledger lines behind the total interest' }));
      expect((await screen.findAllByText('F&M Bank - Interest Paid')).length).toBeGreaterThan(0);
    } finally {
      window.removeEventListener('nexus:accounting-drill', onDrill);
    }
  });

  it('Needs: Missing Terms shows only the loans with a term not typed, and says which', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    // The summary sentence's phrase (12/11/2026: it replaced the Needs filter), named after it.
    fireEvent.click(screen.getByRole('button', { name: '1 missing terms' }));
    await waitFor(() => expect(screen.queryByText('F&M Bank')).toBeNull());
    expect(document.querySelector('.acct-loan-summary').textContent).toContain('Showing Missing Terms');
    const ic = await rowOf('Greens Global, Inc.');
    // With Monthly Payment under Columns, the empty one is said under Paid in Period.
    expect(within(ic).getByText('no monthly payment')).toBeTruthy();
    expect(within(ic).queryByRole('button', { name: /Add|Change/ })).toBeNull();
  });

  it('a viewer gets no Add, only the dash', async () => {
    render(<LoansTab />);
    const ic = await rowOf('Greens Global, Inc.');
    expect(within(ic).queryByText('Add')).toBeNull();
  });

  it('offers the terms typed in Asset Management and fills them through the loan save', async () => {
    const lacking = { ...review, loans: review.loans.map((l) => (l.id === 'FL5' ? { ...l, ratePct: null, maturity: null } : l)) };
    (api.getLoansReviewSlow || api.getLoansReview).mockResolvedValueOnce(lacking);
    api.getLoanTermSuggestions = vi.fn(async () => ({ assets: true, suggestions: [
      { loanId: 'FL5', propertyId: 'p1', propertyName: 'Oak Street', why: 'lender', maturity: '2031-06-01', ratePct: 6.25, rateType: 'fixed' },
      { loanId: 'FL1', propertyId: 'p2', propertyName: 'Has Its Terms', why: 'lender', maturity: '2040-01-01' },
    ] }));
    try {
      render(<LoansTab canEdit />);
      // 12/11/2026: a phrase of the summary sentence, not a line of its own.
      fireEvent.click(await screen.findByRole('button', { name: 'terms for 1 in Asset Management' }));
      const list = screen.getByRole('region', { name: 'Terms From Asset Management' });
      expect(within(list).getByText('Maturity 06/01/2031 - Rate 6.25% fixed')).toBeTruthy();
      expect(within(list).getByText('Typed on Oak Street - the lender matches.')).toBeTruthy();
      expect(within(list).queryByText(/Has Its Terms/)).toBeNull();
      expect(api.updateLoan).not.toHaveBeenCalledWith('FL5', '', expect.anything());
      fireEvent.click(within(list).getByRole('button', { name: 'Fill 1 Loan' }));
      await waitFor(() => expect(api.updateLoan).toHaveBeenCalledWith('FL5', '', { maturity: '2031-06-01', ratePct: 6.25, rateType: 'fixed' }));
      expect(await screen.findByText('Filled the terms of 1 loan from Asset Management.')).toBeTruthy();
    } finally {
      delete api.getLoanTermSuggestions;
    }
  });

  it('a viewer is never offered terms to fill', async () => {
    api.getLoanTermSuggestions = vi.fn(async () => ({ assets: true, suggestions: [] }));
    try {
      render(<LoansTab />);
      await rowOf('F&M Bank');
      expect(api.getLoanTermSuggestions).not.toHaveBeenCalled();
    } finally {
      delete api.getLoanTermSuggestions;
    }
  });

  it('missingTerms: any of the three not typed, never a closed loan', () => {
    expect(missingTerms(loan())).toBe(false);
    expect(missingTerms(loan({ ratePct: null }))).toBe(true);
    expect(missingTerms(loan({ maturity: '' }))).toBe(true);
    expect(missingTerms(loan({ monthlyPayment: null }))).toBe(true);
    expect(missingTerms(loan({ monthlyPayment: null, closed: true }))).toBe(false);
  });
});

describe('Loans review fixes (Neil, 12/02/2026)', () => {
  const { maturesIn, visibleLoans, owedTotal, debitLine, loanVendor, interestVendor, loansTable } = _test;
  it('Matures counts from the period end', () => {
    const at = (maturity) => ({ maturity });
    expect(maturesIn(at('2026-06-30'), 'past', '2026-10-06')).toBe(true);
    expect(maturesIn(at('2027-04-30'), '6', '2026-10-06')).toBe(true);
    expect(maturesIn(at('2027-05-01'), '6', '2026-10-06')).toBe(false);
    expect(maturesIn(at('2027-10-31'), '12', '2026-10-06')).toBe(true);
    expect(maturesIn(at('2026-06-30'), '24', '2026-10-06')).toBe(false);
    expect(maturesIn(at(null), 'none', '2026-10-06')).toBe(true);
    expect(maturesIn(at(null), '24', '2026-10-06')).toBe(false);
    expect(visibleLoans(review.loans, { matures: '6', asOf: '2026-10-06' }).map((r) => r.id)).toEqual(['FL2']);
  });

  it('a debit balance stays out of every balance total and is named', () => {
    const open = review.loans.filter((r) => !r.closed);
    expect(owedTotal(open)).toBe(1672000);
    expect(debitLine(open)).toContain('Golden 1 Credit Union - Greens Escondido, LLC. 14,500,000.00');
    expect(debitLine(open.filter((r) => !r.debitBalance))).toBe('');
    expect(loansTable(open, { from: '2026-10-01', to: '2026-10-06', entityLabel: 'All' }).totals[6]).toBe(1672000);
  });

  it('a vendor-wired loan drills into that vendor\'s lines only', () => {
    const r = { vendorId: 'V-PPB', vendorName: 'Pacific Premier Bank', interestSource: 'vendor', vendorUnread: false };
    expect(loanVendor(r)).toEqual({ kind: 'vendor', code: 'V-PPB', name: 'Pacific Premier Bank' });
    expect(interestVendor(r)).toEqual(loanVendor(r));
    expect(interestVendor({ ...r, interestSource: 'wired' })).toBeNull();
    expect(loanVendor({ ...r, vendorUnread: true })).toBeNull();
    expect(loanVendor({})).toBeNull();
  });

  it('shows the debit-balance line and a Not Read flag on screen', async () => {
    api.getLoansReview.mockResolvedValueOnce({ ...review, loans: [...review.loans, loan({ id: 'FL9', lender: 'Unread Bank', wiring: 'unread', balance: 0, owed: 0, principalPaid: null, interestPaid: null, debtService: 0, dscr: null })] });
    render(<LoansTab canEdit />);
    const row = await rowOf('Unread Bank');
    expect(within(row).getByText('Not Read')).toBeTruthy();
    expect(within(row).queryByText('Check Wiring')).toBeNull();
    // 12/11/2026: the debit balance is the sentence's phrase (it picks the loan); no line under the table.
    expect(document.querySelector('.acct-loan-summary').textContent).toContain('1 debit balance not in the total');
    expect(screen.queryByRole('note')).toBeNull();
    const total = screen.getByText('Total').closest('tr');
    expect(within(total).getByText('1,672,000.00')).toBeTruthy();
  });
});

describe('Loans redesign (Neil, 12/02/2026)', () => {
  it('groups the loans with their sums and folds a group; every loan shows, no pages', async () => {
    const { container } = render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    fireEvent.change(screen.getByRole('combobox', { name: 'Group By' }), { target: { value: 'lender' } });
    const groups = [...container.querySelectorAll('tbody.loan-group')];
    expect(groups.map((g) => g.querySelector('.loan-group-toggle').textContent)).toEqual(['F&M Bank', 'Chase', 'Greens Global, Inc.', 'Golden 1 Credit Union']);
    expect(within(groups[0]).getByText('1,252,000.00')).toBeTruthy();
    expect(screen.queryByText(/Page 1 of/)).toBeNull();
    const fold = within(groups[1]).getByRole('button', { name: /^Chase/ });
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(fold);
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect([...container.querySelectorAll('tbody.loan tr.loan-row')].some((tr) => tr.textContent.includes('Chase'))).toBe(false);
    // The footer still totals every loan shown.
    expect(within(container.querySelector('tfoot')).getByText('1,672,000.00')).toBeTruthy();
  });

  it('the summary sentence says what is owed and paid, and a problem in it picks its filter', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    const line = document.querySelector('.acct-loan-summary');
    expect(line.textContent).toContain('4 open loans');
    expect(line.textContent).toContain('1,672,000.00 owed');
    expect(line.textContent).toContain('1 debit balance not in the total');
    fireEvent.click(within(line).getByRole('button', { name: '1 below covenant' }));
    expect(line.textContent).toContain('Showing Below Covenant');
    await waitFor(() => expect(screen.queryByText('F&M Bank')).toBeNull());
    expect((await screen.findAllByText('Chase')).length).toBeGreaterThan(0);
    fireEvent.click(within(line).getByRole('button', { name: 'Show All' }));
    expect(line.textContent).not.toContain('Showing');
    expect((await screen.findAllByText('F&M Bank')).length).toBeGreaterThan(0);
  });

  it('the row\'s "..." opens the amortization schedule and the stress test for that loan', async () => {
    render(<LoansTab canEdit />);
    await rowOf('F&M Bank');
    openActions('F&M Bank');
    const menu = await screen.findByRole('menu', { name: 'Actions for F&M Bank' });
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent.trim())).toEqual(['Amortization Schedule', 'Stress Test']);
    expect(within(menu).getByRole('button', { name: 'Remove F&M Bank, press and hold' })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Amortization Schedule' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});

