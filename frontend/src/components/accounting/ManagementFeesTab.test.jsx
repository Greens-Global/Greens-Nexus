import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Accounting -> Reporting -> Management Fees (Oct 7, renamed from AMA Oct 15): the agreements render (a render
// smoke test - a crash here would blank the screen), the fee text, a failed
// ledger read on one row, Paid YTD opening the ledger lines, the editor's
// inline validation, its fee account check and save, the trash confirmed in place, the empty state
// and a plain error.

const row = (over = {}) => ({
  id: 'A1', entityCode: '15000', managerEntityCode: '90000', status: 'Active', feeBasis: 'percent_revenue', feeRate: 3.5, flatAmount: null,
  billingFrequency: 'Monthly', startDate: '2026-01-01', endDate: '', feeGlAccount: '40500', agreementUrl: 'https://greens.egnyte.com/fl/abc', notes: '',
  billingEntityCode: '15000', year: 2026, asOf: '2026-10-07', expectedThrough: '2026-09-30', billedSide: 'credit', billedFound: true, feeGlTitle: 'Asset Management Fee Income', billedYtd: 1000, expectedYtd: 3500, difference: -2500, revenueYtd: 100000,
  periodsElapsed: 10, nextBilling: '2026-11-01', error: null,
  period: 'ytd', periodFrom: '2026-01-01', periodTo: '2026-10-07', grossRevenue: 100000, calculatedFee: 3500, feeTier: 'percent', periodBillings: 10, ...over,
});
const summary = {
  year: 2026, asOf: '2026-10-07', expectedThrough: '2026-09-30',
  rows: [
    row(),
    row({ id: 'A2', entityCode: '56000', managerEntityCode: '', status: 'Pending Review', feeBasis: 'flat', feeRate: null, flatAmount: 2500, billingFrequency: 'Quarterly',
      agreementUrl: '', billedYtd: null, expectedYtd: null, difference: null, error: 'The accounting app did not answer.', nextBilling: '2026-10-15' }),
  ],
};

// DateField as a plain box (the house date picker, 11/11/2026 picture 11), so a test can type a date.
vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../../api', () => ({
  api: {
    getAmaSummary: vi.fn(async () => summary),
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Greens Escondido, LLC.' }, { code: '56000', name: 'MCD Services, Inc.' }, { code: '90000', name: 'Greens Asset Management' }] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
    createAmaAgreement: vi.fn(async (b) => ({ ...b, id: 'A9' })),
    updateAmaAgreement: vi.fn(async (id, b) => ({ ...b, id })),
    deleteAmaAgreement: vi.fn(async () => null),
    // The form's check of a fee account against the property's books: 40500 holds the fee, anything else nothing.
    getAmaFeeAccount: vi.fn(async (entity, account, year) => ({ entityCode: entity, account, year, found: account === '40500', billed: account === '40500' ? 1000 : 0,
      side: 'credit', title: account === '40500' ? 'Asset Management Fee Income' : '' })),
    getAmaAccounts: vi.fn(async () => ({ accounts: [{ code: '40500', title: 'Asset Management Fee Income' }, { code: '41000', title: 'Rental Income' }] })),
    searchAccountingLedger: vi.fn(async () => ({ rows: [], total: 0 })),
  },
  withFreshReads: vi.fn((fn) => fn()),
}));
vi.mock('./drill', () => ({ requestReportDrill: vi.fn(), requestStatement: vi.fn() }));

import ManagementFeesTab, { billedTitle, calcTitle, feeText, periodOptions, ruleSentence, validateAgreement } from './ManagementFeesTab';
import { api, withFreshReads } from '../../api';
import { requestStatement } from './drill';
import { billedLines, differenceExplain, feeExplain, totalExplain } from './mgmtFeesExplain';
import { addsUp } from './explainModel';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private mode */ }
  api.getAmaSummary.mockImplementation(async () => summary);
});


// The standard table view's panels load on first use (10/23 item 01): fetched
// once up front, so a busy run never waits on them inside a test.
beforeAll(async () => { await import('./tableView/panels'); }, 30000);
describe('ManagementFeesTab', () => {
  it('renders the agreements: the seven columns that answer what is owed and what was paid', async () => {
    render(<ManagementFeesTab canEdit />);
    // No heading of its own (as AMA, picture 1): the Accounting page line names the page.
    expect(screen.queryByRole('heading', { name: 'Management Fees' })).toBeNull();
    const name = await screen.findByText('Greens Escondido, LLC.');
    const tr = name.closest('tr');
    // 12/16/2026: who manages it, the status, the next billing and the agreement link wait in Columns...
    for (const l of ['Property', 'Fee', 'Gross Revenue', 'Calculated Fee', 'Expected YTD', 'Paid YTD', 'Difference']) expect(screen.getByRole('columnheader', { name: l })).toBeTruthy();
    for (const l of ['Managed By', 'Status', 'Next Billing', 'Agreement', 'Billed YTD']) expect(screen.queryByRole('columnheader', { name: l })).toBeNull();
    // ... a manager that is not everyone's is words under the name, the link one of the row's buttons.
    expect(within(tr).getByText(/Managed by Greens Asset Management/)).toBeTruthy();
    expect(within(tr).getByText('3.5% of gross revenue')).toBeTruthy();
    expect(within(tr).getByText('1,000.00')).toBeTruthy();
    expect(within(tr).getByText('(2,500.00)')).toBeTruthy();
    expect(within(tr).getByRole('link', { name: 'View the agreement of 15000 Greens Escondido, LLC.' }).getAttribute('target')).toBe('_blank');
    const other = screen.getByText('MCD Services, Inc.').closest('tr');
    expect(within(other).getByText('$2,500.00 Quarterly')).toBeTruthy();
    expect(within(other).getByText('Pending Review')).toBeTruthy();      // a status that is not Active still shows on its row
    expect(within(other).getByText('Not Read').getAttribute('title')).toMatch(/did not answer/);
  });

  // Neil, 12/16/2026: Expected stops at the last finished month, and what the property posted reads "Paid".
  it('says what the rows add up to in one sentence: expected through the last finished month, paid, still to be paid', async () => {
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    const words = screen.getByTestId('mgmt-fees-summary').textContent.replace(/\s+/g, ' ');
    expect(words).toContain('2 agreements.');
    expect(words).toContain('3,500.00 expected through 09/30/2026, 1,000.00 paid, 2,500.00 still to be paid.');
    expect(words).not.toMatch(/billed/i);
  });

  it('in January nothing is expected yet, and the sentence says so', async () => {
    api.getAmaSummary.mockImplementation(async () => ({ ...summary, expectedThrough: null, rows: [row({ expectedThrough: null, expectedYtd: 0, difference: 1000 })] }));
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    expect(screen.getByTestId('mgmt-fees-summary').textContent.replace(/\s+/g, ' ')).toContain('Nothing is expected yet this year, 1,000.00 paid.');
    expect(feeExplain(row({ expectedThrough: null, expectedYtd: 0, expectedTier: null }), 'expected', 'X', 2026).lead).toMatch(/Nothing is expected yet/);
  });

  // The triage of 12/16/2026: an account that finds nothing says so on its row, and the words open the agreement.
  it('names a fee account that holds nothing, on the row and in the sentence', async () => {
    api.getAmaSummary.mockImplementation(async () => ({ ...summary, rows: [row({ billedYtd: 0, billedFound: false, difference: -3500 })] }));
    render(<ManagementFeesTab canEdit />);
    const tr = (await screen.findByText('Greens Escondido, LLC.')).closest('tr');
    expect(screen.getByTestId('mgmt-fees-summary').textContent).toContain('1 agreement has nothing posted on its fee account this year - Paid YTD is empty there.');
    fireEvent.click(within(tr).getByRole('button', { name: 'Nothing on 40500' }));
    expect(await screen.findByRole('dialog', { name: 'Change Agreement' })).toBeTruthy();
    const entities = [{ code: '15000', name: 'Greens Escondido, LLC.' }];
    expect(billedTitle(row({ billedFound: false }), entities)).toMatch(/^Nothing is posted on 40500 Asset Management Fee Income in .*Escondido.*books this year\.$/);
    expect(billedTitle(row({ billedSide: 'debit' }), entities)).toMatch(/^Debits less credits on 40500/);
    expect(billedTitle(row({ feeGlAccount: '' }), entities)).toMatch(/No fee account/);
  });

  it('has the standard table view: a value list narrows the agreements and the totals follow (10/23, item 01)', async () => {
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    const total = () => screen.getByText('Total').closest('tr');
    // Both agreements: 3,500.00 + 3,500.00 calculated.
    expect(within(total()).getByText('7,000.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Property sort and filter' }));
    const list = await screen.findByRole('dialog', { name: 'Property column' });
    fireEvent.click(within(list).getByRole('checkbox', { name: /MCD Services/ }));
    fireEvent.click(within(list).getByRole('button', { name: 'OK' }));
    expect(screen.queryByText('MCD Services, Inc.')).toBeNull();
    expect(within(total()).queryByText('7,000.00')).toBeNull();
    expect(within(total()).getAllByText('3,500.00')).toHaveLength(2);     // Calculated Fee and Expected YTD of the one left
    expect(screen.getByText('Unsaved')).toBeTruthy();
    // Hide Fee from its heading menu.
    fireEvent.click(screen.getByRole('button', { name: /^Fee - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Fee column' })).getByRole('button', { name: /Hide Column/ }));
    expect(screen.queryByRole('columnheader', { name: 'Fee' })).toBeNull();
    // The row's buttons stay last and are not a column to filter.
    expect(screen.queryByRole('button', { name: 'Actions sort and filter' })).toBeNull();
  });

  it('a box under each heading narrows the agreements, the totals and the export follow (chat triage 10/27)', async () => {
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:x');
    globalThis.URL.revokeObjectURL = vi.fn();
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    const table = document.querySelector('table.acct-ama');
    expect(table.className).toContain('acct-sticky-head');
    const head = table.querySelector('thead');
    for (const l of ['Property', 'Fee']) expect(head.contains(screen.getByRole('textbox', { name: `Filter ${l}` }))).toBe(true);
    for (const l of ['Gross Revenue', 'Calculated Fee', 'Expected YTD', 'Paid YTD', 'Difference']) expect(screen.getByRole('combobox', { name: `Operator for ${l}` })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Filter Actions' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Property' }), { target: { value: 'mcd' } });
    expect(screen.queryByText('Greens Escondido, LLC.')).toBeNull();
    expect(screen.getByText('MCD Services, Inc.')).toBeTruthy();
    expect(within(screen.getByText('Total').closest('tr')).getByText('3,500.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Export/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    const file = URL.createObjectURL.mock.calls[0][0];
    const text = await new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(String(fr.result)); fr.readAsText(file); });
    expect(text).toContain('MCD Services');
    expect(text).toContain('Paid YTD');
    expect(text).not.toContain('Billed YTD');
    expect(text).not.toContain('Escondido');
    // An amount box stacks: Paid YTD >= 500 leaves nothing (MCD's was not read) - the boxes stay to clear.
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for Paid YTD' }), { target: { value: '>=' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Paid YTD' }), { target: { value: '500' } });
    expect(screen.getByText(/No agreement matches these column filters/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear Column Filters' }));
    expect(screen.getByText('Greens Escondido, LLC.')).toBeTruthy();
    expect(screen.getByText('MCD Services, Inc.')).toBeTruthy();
  });

  it('opens the ledger lines behind Paid YTD, in place - in the property\'s own books', async () => {
    render(<ManagementFeesTab canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /Ledger lines behind the fee paid by 15000 Greens Escondido/ }));
    await waitFor(() => expect(api.searchAccountingLedger).toHaveBeenCalled());
    expect(api.searchAccountingLedger.mock.calls[0][0]).toMatchObject({ account: '40500', location: '15000', from: '2026-01-01', to: '2026-10-07' });
    const lines = billedLines(row({ billedSide: 'debit' }), 'X', 2026);
    expect(lines.title).toBe('X - Paid YTD');
    expect(lines.caption).toMatch(/in the cash book of 15000, 01\/01\/2026 - 10\/07\/2026\. Paid is the debits less the credits\./);
    // Paid YTD is read from the cash book (Neil, 12/17/2026), so the lines and Open in Reports are too.
    expect(lines.queries[0].book).toBe('cash');
    expect(lines.report.book).toBe('cash');
  });

  // 12/10/2026 (Neil: "It's critical we can drill down everything and see how these numbers are calculated").
  it('the Calculated Fee, Expected YTD and Difference open how they are worked out; the gross opens the Income Statement', async () => {
    render(<ManagementFeesTab canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /^Calculated fee of 15000 Greens Escondido/ }));
    const panel = await screen.findByTestId('acct-explain');
    expect(within(panel).getByText('Times the rate')).toBeTruthy();
    expect(screen.getByTestId('acct-explain-result').textContent).toBe('3,500.00');
    fireEvent.click(within(panel).getByRole('button', { name: /^Gross revenue: 100,000.00/ }));
    expect(requestStatement).toHaveBeenCalledWith({ entities: ['15000'], from: '2026-01-01', to: '2026-10-07' });
    fireEvent.click(screen.getByRole('button', { name: /^Difference of 15000 Greens Escondido/ }));
    expect((await screen.findByTestId('acct-explain')).textContent).toContain('Less Expected YTD');
  });

  it('the explanations add up to their figures', () => {
    const r = row();
    const d = differenceExplain(r, 'X', 2026);
    expect(addsUp(d.sections[0])).toBe(true);
    expect(feeExplain(r, 'calculated', 'X', 2026).result.amount).toBe(3500);
    const flat = row({ feeBasis: 'flat', flatAmount: 250, periodBillings: 10, calculatedFee: 2500, feeTier: 'flat' });
    expect(feeExplain(flat, 'calculated', 'X', 2026).sections[0].rows.map((x) => x.text)).toEqual(['250.00', '10 billing dates']);
    const t = totalExplain(summary.rows, 'calculated', (x) => x.entityCode, 2026);
    expect(addsUp(t.sections[0])).toBe(true);
    expect(t.sections[0].total.amount).toBe(7000);
    // Expected runs through the last finished month; what was paid through the period's end.
    const e = feeExplain(r, 'expected', 'X', 2026);
    expect(e.caption).toBe('01/01/2026 - 09/30/2026');
    expect(e.notes.join(' ')).toMatch(/stops at the last finished month/);
    expect(feeExplain(r, 'calculated', 'X', 2026).notes.join(' ')).not.toMatch(/last finished month/);
    expect(d.caption).toBe('Paid through 10/07/2026, expected through 09/30/2026');
    expect(d.sections[0].rows.map((x) => x.label)).toEqual(['Paid YTD', 'Less Expected YTD']);
    expect(totalExplain(summary.rows, 'billed', (x) => x.entityCode, 2026).title).toBe('Paid YTD - Total');
  });

  it('validates inline and saves a new agreement', async () => {
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    fireEvent.click(screen.getByRole('button', { name: 'New Agreement' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Agreement' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Agreement' }));
    expect(within(dialog).getByText('Pick the property.')).toBeTruthy();
    expect(within(dialog).getByText('Pick the start date.')).toBeTruthy();
    expect(api.createAmaAgreement).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Property' }));
    fireEvent.click(await screen.findByText(/Greens Escondido, LLC\./, { selector: '[role="option"] *, [role="option"]' }));
    fireEvent.change(within(dialog).getByLabelText('How It Is Worked Out'), { target: { value: 'percent_revenue' } });
    fireEvent.change(within(dialog).getByLabelText('Percent'), { target: { value: '3.5' } });
    fireEvent.change(within(dialog).getByLabelText('Start Date'), { target: { value: '2026-01-01' } });
    fireEvent.change(within(dialog).getByLabelText('Agreement Link'), { target: { value: 'https://example.com/a.pdf' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Agreement' }));
    await waitFor(() => expect(api.createAmaAgreement).toHaveBeenCalledWith(expect.objectContaining({
      entityCode: '15000', feeBasis: 'percent_revenue', feeRate: 3.5, flatAmount: null, startDate: '2026-01-01', agreementUrl: 'https://example.com/a.pdf',
    })));
  });

  it('removes an agreement only after a press and hold on its row', async () => {
    render(<ManagementFeesTab canEdit />);
    const hold = await screen.findByRole('button', { name: 'Remove the agreement of 15000 Greens Escondido, LLC., press and hold' });
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(hold, { button: 0, pointerId: 1 });
    expect(api.deleteAmaAgreement).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
      await act(async () => { vi.advanceTimersByTime(1200); });
    } finally { vi.useRealTimers(); }
    await waitFor(() => expect(api.deleteAmaAgreement).toHaveBeenCalledWith('A1'));
  });

  it('hides editing from viewers and shows the empty state', async () => {
    api.getAmaSummary.mockImplementation(async () => ({ year: 2026, asOf: '2026-10-07', rows: [] }));
    render(<ManagementFeesTab />);
    expect(await screen.findByText('No management agreements yet.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Agreement' })).toBeNull();
  });

  it('shows a plain error with Try Again', async () => {
    api.getAmaSummary.mockImplementation(async () => { throw new Error('Server error'); });
    render(<ManagementFeesTab canEdit />);
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeTruthy();
  });

  it('formats fees and validates fields', () => {
    expect(feeText({ feeBasis: 'flat', flatAmount: 2500, billingFrequency: 'Monthly' })).toBe('$2,500.00 Monthly');
    expect(feeText({ feeBasis: 'percent_revenue', feeRate: 3.5 })).toBe('3.5% of gross revenue');
    const ok = { entityCode: '15000', managerEntityCode: '', feeBasis: 'flat', flatAmount: 10, startDate: '2026-01-01', endDate: '', agreementUrl: '' };
    expect(validateAgreement(ok)).toEqual({});
    expect(Object.keys(validateAgreement({ ...ok, managerEntityCode: '15000', endDate: '2025-01-01', agreementUrl: 'javascript:alert(1)', flatAmount: 0 })).sort())
      .toEqual(['agreementUrl', 'endDate', 'flatAmount', 'managerEntityCode']);
    // CR-03: Percent or Flat needs the percent, the flat fee and the threshold.
    const tier = { ...ok, feeBasis: 'percent_or_flat', feeRate: 3, flatAmount: 3000, thresholdAmount: 100000 };
    expect(validateAgreement(tier)).toEqual({});
    expect(Object.keys(validateAgreement({ ...tier, feeRate: '', flatAmount: null, thresholdAmount: null })).sort()).toEqual(['feeRate', 'flatAmount', 'thresholdAmount']);
    expect(feeText(tier)).toBe('3% of gross over $100,000.00, else $3,000.00 a year');
    // The form says the rule in words as it is typed - nothing until it has what it needs.
    expect(ruleSentence({ feeBasis: 'greater_of', feeRate: 3, flatAmount: 3000 })).toBe("Each month, 3% of that month's gross revenue or $3,000.00, whichever is higher.");
    expect(ruleSentence({ feeBasis: 'flat', flatAmount: 2500, billingFrequency: 'Quarterly' })).toBe('$2,500.00 every quarter, whatever the revenue.');
    expect(ruleSentence({ feeBasis: 'percent_revenue', feeRate: 3.5 })).toBe("3.5% of the property's gross revenue.");
    expect(ruleSentence({ feeBasis: 'greater_of', feeRate: '', flatAmount: 3000 })).toBe('');
  });

  // ── CR-03 ────────────────────────────────────────────────────────────────
  it('shows the period gross revenue and the calculated fee, with the side of the threshold', async () => {
    api.getAmaSummary.mockImplementation(async () => ({
      ...summary,
      rows: [row({ feeBasis: 'percent_or_flat', feeRate: 3, flatAmount: 3000, thresholdAmount: 100000, grossRevenue: 30000, calculatedFee: 750, feeTier: 'flat',
        testGross: 30000, thresholdUsed: 100000, thresholdBasisUsed: 'annual', periodBillings: 3 })],
    }));
    render(<ManagementFeesTab canEdit />);
    const tr = (await screen.findByText('Greens Escondido, LLC.')).closest('tr');
    expect(within(tr).getByText('30,000.00')).toBeTruthy();
    const fee = within(tr).getByText('750.00').closest('td');
    expect(within(fee).getByText('Flat')).toBeTruthy();
    expect(fee.getAttribute('title')).toMatch(/Annual Gross 30,000.00 is not above the threshold 100,000.00/);
    expect(screen.getByRole('columnheader', { name: 'Gross Revenue' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Calculated Fee' })).toBeTruthy();
  });

  it('reads the summary for the picked period', async () => {
    render(<ManagementFeesTab />);
    await screen.findByText('Greens Escondido, LLC.');
    const year = new Date().getFullYear();
    expect(api.getAmaSummary).toHaveBeenLastCalledWith(year, 'ytd');
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'q1' } });
    await waitFor(() => expect(api.getAmaSummary).toHaveBeenLastCalledWith(year, 'q1'));
  });

  it('saves a Percent or Flat agreement with the threshold and a searched fee GL account', async () => {
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    fireEvent.click(screen.getByRole('button', { name: 'New Agreement' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Agreement' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Property' }));
    fireEvent.click(await screen.findByText(/Greens Escondido, LLC\./, { selector: '[role="option"] *, [role="option"]' }));
    fireEvent.change(within(dialog).getByLabelText('How It Is Worked Out'), { target: { value: 'percent_or_flat' } });
    // The operating agreement's figures are filled in (assumptions.js).
    expect(within(dialog).getByLabelText('Percent').value).toBe('3');
    expect(within(dialog).getByLabelText('Threshold Measured On')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Threshold Measured On'), { target: { value: 'period' } });
    fireEvent.change(within(dialog).getByLabelText('Start Date'), { target: { value: '2026-01-01' } });
    // Fee Account: search the ledger's accounts by title, pick one.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fee Account' }));
    fireEvent.change(await screen.findByPlaceholderText('Search account by name or GL code'), { target: { value: 'management' } });
    fireEvent.click(await screen.findByText('Asset Management Fee Income'));
    expect(within(dialog).getByRole('button', { name: 'Fee Account' }).textContent).toMatch(/40500 Asset Management Fee Income/);
    // ... and the form reads the property's books for it before anything is saved (the 12/16/2026 triage).
    await waitFor(() => expect(within(dialog).getByTestId('ama-fee-check').textContent).toMatch(/Found: 1,000\.00 posted in \d{4} \(credits less debits\)\. That is what Paid YTD will read\./));
    expect(api.getAmaFeeAccount).toHaveBeenLastCalledWith('15000', '40500', new Date().getFullYear());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Agreement' }));
    await waitFor(() => expect(api.createAmaAgreement).toHaveBeenCalledWith(expect.objectContaining({
      entityCode: '15000', feeBasis: 'percent_or_flat', feeRate: 3, flatAmount: 3000, thresholdAmount: 100000, thresholdBasis: 'period', feeGlAccount: '40500',
    })));
  });

  it('takes a typed GL code that has no activity yet', async () => {
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    fireEvent.click(screen.getByRole('button', { name: 'Edit the agreement of 15000 Greens Escondido, LLC.' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change Agreement' });
    expect(within(dialog).getByRole('button', { name: 'Fee Account' }).textContent).toMatch(/40500/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fee Account' }));
    fireEvent.change(await screen.findByPlaceholderText('Search account by name or GL code'), { target: { value: '40999' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Use "40999"' }));
    // Nothing is posted there: the form says so in plain words, and still saves (the account may be new).
    await waitFor(() => expect(within(dialog).getByTestId('ama-fee-check').textContent).toMatch(/Nothing is posted on 40999 in Greens Escondido, LLC's books in \d{4}, so Paid YTD would stay empty\./));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateAmaAgreement).toHaveBeenCalledWith('A1', expect.objectContaining({ feeGlAccount: '40999', thresholdAmount: null })));
  });

  // ── CR-03 team answer (23 Oct): 3% of gross or $3,000/month, whichever is higher
  it('starts a new agreement on Greater Of with 3% and $3,000 a month, and saves it', async () => {
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    fireEvent.click(screen.getByRole('button', { name: 'New Agreement' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Agreement' });
    expect(within(dialog).getByLabelText('How It Is Worked Out').value).toBe('greater_of');
    expect(within(dialog).getByLabelText('Percent').value).toBe('3');
    expect(within(dialog).getByText('Monthly Minimum')).toBeTruthy();
    expect(within(dialog).getByTestId('ama-rule-words').textContent).toBe("In words: Each month, 3% of that month's gross revenue or $3,000.00, whichever is higher.");
    fireEvent.click(within(dialog).getByRole('button', { name: 'Property' }));
    fireEvent.click(await screen.findByText(/Greens Escondido, LLC\./, { selector: '[role="option"] *, [role="option"]' }));
    fireEvent.change(within(dialog).getByLabelText('Start Date'), { target: { value: '2026-01-01' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Agreement' }));
    await waitFor(() => expect(api.createAmaAgreement).toHaveBeenCalledWith(expect.objectContaining({
      entityCode: '15000', feeBasis: 'greater_of', feeRate: 3, flatAmount: 3000, thresholdAmount: null,
    })));
  });

  it('shows which rule applied on a Greater Of agreement', async () => {
    api.getAmaSummary.mockImplementation(async () => ({
      ...summary,
      rows: [row({ feeBasis: 'greater_of', feeRate: 3, flatAmount: 3000, grossRevenue: 350000, calculatedFee: 12000, feeTier: 'mixed',
        minimumUsed: 3000, minimumMonths: 1, percentMonths: 2, compareBy: 'month' })],
    }));
    render(<ManagementFeesTab canEdit />);
    const tr = (await screen.findByText('Greens Escondido, LLC.')).closest('tr');
    expect(within(tr).getByText('3% of gross or $3,000.00 a month').getAttribute('title')).toBe('3% of gross or $3,000.00 a month, whichever is higher');
    const fee = within(tr).getByText('12,000.00').closest('td');
    expect(within(fee).getByText('Mixed')).toBeTruthy();
    expect(fee.getAttribute('title')).toBe('Compared month by month: 3.00% of gross in 2 months, the $3,000.00 monthly minimum in 1 month');
    expect(calcTitle({ feeBasis: 'greater_of', feeRate: 3, calculatedFee: 3000, feeTier: 'minimum', minimumUsed: 3000, minimumMonths: 1 }))
      .toBe('the $3,000.00 monthly minimum was higher (1 month, compared month by month)');
    expect(validateAgreement({ entityCode: '1', feeBasis: 'greater_of', feeRate: 3, flatAmount: null, startDate: '2026-01-01' })).toEqual({ flatAmount: 'Type the monthly minimum.' });
  });

  it('lists only the periods that have started', () => {
    const opts = periodOptions(2026, new Date(2026, 9, 23)).map(([k]) => k);
    expect(opts).toEqual(['ytd', 'q1', 'q2', 'q3', 'q4', 'm01', 'm02', 'm03', 'm04', 'm05', 'm06', 'm07', 'm08', 'm09', 'm10']);
    expect(periodOptions(2025, new Date(2026, 0, 5))).toHaveLength(1 + 4 + 12);
    expect(periodOptions(2025, new Date(2026, 0, 5))[0][1]).toBe('Full Year');
    expect(calcTitle({ calculatedFee: 0, feeTier: null })).toBe('Not in force in this period');
  });
});

// 10/23 Accounting meeting, items 05 and 13.
describe('ManagementFeesTab, Sync and the scroll box', () => {
  it('Refresh reads the agreements again, fresh, and leaves the filter and an open dialog as they were', async () => {
    render(<ManagementFeesTab canEdit />);
    await screen.findByText('Greens Escondido, LLC.');
    expect(screen.getByTestId('mgmt-fees-box').className).toContain('acct-scroll-box');
    expect(screen.getByTestId('mgmt-fees-box').querySelector('table').classList.contains('acct-sticky-head')).toBe(true);   // headings pinned (round 3)
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter agreements' }), { target: { value: 'Escondido' } });
    fireEvent.click(screen.getByRole('button', { name: 'New Agreement' }));
    await screen.findByRole('dialog', { name: 'New Agreement' });
    let release;
    api.getAmaSummary.mockImplementationOnce(() => new Promise((r) => { release = () => r({ ...summary, rows: [row({ billedYtd: 2000 })] }); }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(withFreshReads).toHaveBeenCalledTimes(1);
    // While it reads, the rows on screen stay (no skeleton), and so does the dialog.
    expect(screen.getByText('Greens Escondido, LLC.')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'New Agreement' })).toBeTruthy();
    release();
    expect((await screen.findAllByText('2,000.00')).length).toBeGreaterThan(0);
    expect(api.getAmaSummary).toHaveBeenCalledTimes(2);
    expect(api.getAccountingLocations).toHaveBeenCalledTimes(1);   // only this table was read again
    expect(screen.getByLabelText('Filter agreements').value).toBe('Escondido');
    expect(screen.getByRole('dialog', { name: 'New Agreement' })).toBeTruthy();
  });
});
