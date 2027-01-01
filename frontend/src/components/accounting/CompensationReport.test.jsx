import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

// Accounting > Reporting > Employee Compensation, rebuilt from the Intacct
// ledger after the 10/27 call with Charmi (items 11-19): the ledger's figures
// per employee with Time Clock's hours beside them, one table, every amount
// opening its ledger lines, loading dots, the photo beside the name, and the
// step-up gate. The 12/17/2026 pass (Neil: "messy and needs a full code review
// and pass ... see an individual employee in a very clear manner") reads the
// same figures one way - paid to them, paid on top, spent in support, all in -
// in ten columns that fit; a name opens the person on a page of their own,
// where Intacct's layout is one button; Bonuses is a worksheet that saves
// nothing. Every column of the old table is still under Columns.

const valinda = {
  code: 'E-0084', name: 'Valinda Cranfill', email: 'valinda@x.com', company: 'c1', companyName: 'Oversite Management, Inc', department: 'Operations', title: 'Area Manager III', inPeople: true, hasRate: true,
  // 52,973.06 of gross pay; 3,249.75 of health and 1,854.06 of workers' comp on top; 20.00 of fuel in support: 58,096.87 all in.
  cur: totals({ bonus: 850, payroll: 52123.06, health: 3249.75, support: 20, dedHealth: -5854.22, pjGross: 52973.06 }, { workersComp: 1854.06 }),
  prior: totals({ bonus: 3500, payroll: 57176.84, pjGross: 60676.84 }),
  accounts: { cur: { bonus: [acct('61908', 'Bonus', 850)], payroll: [acct('61910', 'Salary', 52123.06)],
    health: [acct('61903', 'Health Insurance', 3249.75, '', 'd')], dedHealth: [acct('61903', 'Health Insurance', -5854.22, '', 'c')],
    otherBenefits: [acct('63203', 'Fuel', 20, 'support')] }, prior: { bonus: [acct('61908', 'Bonus', 3500)], payroll: [acct('61910', 'Salary', 57176.84)] } },
  workersComp: { cur: [{ year: 2026, ratePct: 3.5, rateYear: 2026, gross: 52973.06, amount: 1854.06 }], prior: [] },
};
const lee = { ...valinda, code: 'MC-002', name: 'Lee Salaried', email: '', company: 'c2', companyName: 'MCD Services', department: 'Office', title: 'Accountant', hasRate: false,
  cur: totals({ payroll: 2000, pjGross: 2000 }), prior: totals(),
  accounts: { cur: { payroll: [acct('61910', 'Salary', 2000)] }, prior: {} }, workersComp: { cur: [], prior: [] } };
const report = { from: '2026-01-01', to: '2026-12-31', months: ['2026-01'], prior: { from: '2025-01-01', to: '2025-12-31' }, people: [valinda], notInPeople: 0 };
const hours = { people: [{ employeeId: 'E-0084', name: 'Valinda Cranfill', regMin: 6000, otMin: 0, dtMin: 0, sickMin: 480, vacationMin: 0, payType: 'salary', rate: 5133.33 }] };
const ledgerLines = { from: '2026-01-01', to: '2026-12-31', total: 850, truncated: false,
  lines: [{ line_id: 'l1', entry_id: 'e1', entry_no: 'PYRJ-12', entry_date: '2026-03-15', doc: '70376e43', gl_code: '61908', account_name: 'Bonus', memo: 'Q1 bonus',
    location: '12018', location_name: '(AM) GS -Valley center', vendor_id: '', vendor_name: '', customer_id: '', customer_name: '', item_id: '', item_name: '',
    employee_id: 'E-0084', employee_name: 'Valinda Cranfill', department: '9100', department_name: 'Storage', debit: 850, credit: 0, amount: 850 }] };
const noPay = { asOf: '2026-12-01', annualHours: 2080, historyFrom: '', people: [], gaps: { noStartDate: [], noRate: [] } };
// What GET /accounting/compensation/person answers: the years, the months, the vendors and what is open.
const onePerson = (r) => ({ code: r.code, name: r.name, today: '2026-12-17', from: '2026-01-01', to: '2026-12-31', hasRate: r.hasRate,
  years: [{ key: '2025', values: r.prior, accounts: r.accounts.prior, workersComp: [] }, { key: '2026', values: r.cur, accounts: r.accounts.cur, workersComp: r.workersComp.cur }],
  months: [], vendors: [], openWith: { bonuses: [], advances: [], leave: null, reimbursements: [], equipment: [] }, failed: [] });

vi.mock('../../api', () => ({
  api: {
    getCompensationReport: vi.fn(async () => report),
    getCompensationPeople: vi.fn(async () => hours),
    getCompensationLines: vi.fn(async () => ledgerLines),
    // 12/01/2026: the pay setup from People; nobody in it unless a test says so.
    getCompensationPay: vi.fn(async () => noPay),
    // 12/17/2026: one person's years, months and what is open.
    getCompensationPerson: vi.fn(async (code) => onePerson([valinda, lee].find((r) => r.code === code) || valinda)),
    importCompensationPayHistory: vi.fn(),
    getPeopleDirectory: vi.fn(async () => []),
  },
  withFreshReads: (fn) => fn(),
}));
vi.mock('../../stepup/StepUp', () => ({
  isStepUpRequired: (e) => e?.status === 403,
  StepUpNeeded: ({ label, onVerified }) => <button type="button" onClick={onVerified}>Verify {label}</button>,
}));
// The photo beside each name is the app's Avatar (tasks/components), whose hover card reads the signed-in role.
vi.mock('../../contexts/RoleContext', async (importOriginal) => ({ ...(await importOriginal()), useRole: () => ({ can: () => false, myGrantedModules: new Set() }) }));
vi.mock('./drill', async (importOriginal) => ({ ...(await importOriginal()), requestReportDrill: vi.fn(), parkDrillReturn: vi.fn() }));

// Export hands its file to downloadBlob; caught here so a test can read what was written (10/27).
vi.mock('./reportModel', async (importOriginal) => ({ ...(await importOriginal()), downloadBlob: vi.fn() }));

import CompensationReport from './CompensationReport';
import { downloadBlob } from './reportModel';
import { requestReportDrill, parkDrillReturn } from './drill';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';
import { presetRange } from './compensationModel';
import { acct, totals } from './compensationTestKit';

// The standard table view keeps a person's filters (10/23 item 01): each test starts clean.
// The sample is 2026's, and "this year" is read off the clock: on 01/01/2027
// these went red by themselves. Only the date is pinned, never the timers.
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date(2026, 11, 15, 12));

beforeEach(() => { vi.clearAllMocks(); resetAccountingPrefs(); try { localStorage.clear(); sessionStorage.clear(); } catch { /* private mode */ } });

// The standard table view's panels load on first use (10/23 item 01): fetched
// once up front, so a busy run never waits on them inside a test.
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

// 12/17/2026: the page repeats no title of its own (the module bar names it), so the card and the stack are found by their ids.
const mainCard = () => screen.getByTestId('compensation-main');
const panel = () => screen.getByTestId('acct-side-panel');
const personPage = () => screen.getByTestId('compensation-person');
const headings = () => within(mainCard()).getAllByRole('columnheader').map((h) => h.getAttribute('aria-label') || h.textContent);
const viewButton = (name) => within(screen.getByRole('group', { name: 'View' })).getByRole('button', { name });
const periodButton = (name) => within(screen.getByRole('group', { name: 'Period' })).getByRole('button', { name });
// An old column is still there, off until it is picked under Columns - turned on the way a person would.
const showColumn = async (label) => {
  fireEvent.click(screen.getByRole('button', { name: 'Show or Hide Columns' }));
  const list = await screen.findByRole('dialog', { name: 'Columns' });
  fireEvent.click(within(list).getByLabelText(label));
  fireEvent.keyDown(document, { key: 'Escape' });
};
const openValinda = async () => {
  fireEvent.click(await screen.findByTitle('Open Valinda Cranfill - everything between the company and them (E-0084)'));
  return personPage();
};
const csvOf = async () => {
  await waitFor(() => expect(downloadBlob).toHaveBeenCalled());
  const file = downloadBlob.mock.calls[downloadBlob.mock.calls.length - 1][1];
  return new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(String(fr.result)); fr.readAsText(file); });
};

describe('CompensationReport', () => {
  it('is one table as tall as the window - the lower ledger box is gone (item 16)', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    const stack = screen.getByTestId('compensation-stack');
    expect(stack.className).toBe('acct-fit-stack acct-cp-list');
    await waitFor(() => expect(stack.style.getPropertyValue('--acct-box-h')).toMatch(/px$/));
    expect(mainCard().className).toContain('acct-stack-main');
    expect(mainCard().parentElement).toBe(stack);
    expect(screen.queryByText('Payroll Expense on the Ledger')).toBeNull();
    expect(stack.querySelectorAll('.acct-stack-card')).toHaveLength(1);
    // 12/17/2026: the page never repeats its own name as a title.
    expect(screen.queryByRole('heading', { name: 'Compensation' })).toBeNull();
    // The views stay at the top: By Person (a contractor's fees sit beside the employees' pay), Pay Changes (12/01/2026) and Bonuses (12/17/2026).
    expect(within(screen.getByRole('group', { name: 'View' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['By Person', 'By Company', 'By Department', 'Pay Changes', 'Bonuses']);
    expect(viewButton('By Person').getAttribute('aria-pressed')).toBe('true');
    // The two picks that decide what the page is stand together, above the table's own tools.
    expect(screen.getByRole('group', { name: 'View' }).parentElement).toBe(screen.getByRole('group', { name: 'Period' }).closest('.acct-cp-picks'));
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.acct-sticky-head.acct-sticky-head thead { position: sticky; top: 0; z-index: 3; }');
    expect(mainCard().querySelector('table').classList.contains('acct-sticky-head')).toBe(true);
  });

  it('reads the ledger\'s figures one way in ten columns that fit: paid to them, paid on top, spent in support, all in (12/17/2026)', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    expect(api.getCompensationReport).toHaveBeenCalledWith(expect.stringMatching(/^\d{4}-01$/), expect.stringMatching(/^\d{4}-12$/));
    expect(headings()).toEqual(['Person', 'Works As', 'Hired', 'Pay Today', 'Paid to Them', 'Of Which Bonuses', 'Company Paid on Top', 'Spent in Support', 'All In', 'vs 2025']);
    const row = screen.getByText('Valinda Cranfill').closest('tr');
    expect(row.textContent).toContain('52,973.06');     // gross pay: 850.00 of bonus and 52,123.06 of salary
    expect(row.textContent).toContain('850.00');
    expect(row.textContent).toContain('5,103.81');      // health 3,249.75 and workers' comp 1,854.06
    expect(row.textContent).toContain('20.00');         // fuel
    expect(row.textContent).toContain('58,096.87');     // all in
    expect(row.textContent).toContain('-4%');           // against 60,676.84 in 2025
    // What the page has to say is one sentence - no tiles.
    expect(screen.getByTestId('comp-sentence').textContent).toBe(
      '01/01/2026 - 12/31/2026, 1 person. $52,973 paid to them, $5,104 paid on top by the company and $20 spent in support of their work: $58,097 all in, 4% less than 2025.');
    expect(screen.queryByText(/Personal Hours/)).toBeNull();   // item 15
  });

  it('keeps every column of the old table under Columns: the ledger\'s lines and Time Clock\'s hours, labeled (item 11)', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Valinda Cranfill')).closest('tr');
    expect(screen.queryByText('Salaried / Hourly Payroll')).toBeNull();
    expect(screen.queryByText('Regular Hours (Time Clock)')).toBeNull();
    await showColumn('Salaried / Hourly Payroll');
    await showColumn('Workers\' Comp');
    await showColumn('Total Employer Expenses');
    await showColumn('Regular Hours (Time Clock)');
    expect(headings()).toEqual(expect.arrayContaining(['Salaried / Hourly Payroll', 'Workers\' Comp', 'Total Employer Expenses', 'Regular Hours (Time Clock)']));
    expect(row.textContent).toContain('52,123.06');
    expect(row.textContent).toContain('1,854.06');
    await waitFor(() => expect(row.textContent).toContain('100:00'));   // 6,000 minutes of regular time, as H:MM
    // An old column filters like any other.
    fireEvent.change(within(mainCard()).getByRole('combobox', { name: 'Operator for Salaried / Hourly Payroll' }), { target: { value: '>' } });
    fireEvent.change(within(mainCard()).getByRole('textbox', { name: 'Filter Salaried / Hourly Payroll' }), { target: { value: '60000' } });
    expect(screen.queryByText('Valinda Cranfill')).toBeNull();
  });

  it('puts the profile photo, or the initials, left of each name, with the job and company under it (item 19)', async () => {
    api.getCompensationReport.mockResolvedValueOnce({ ...report, people: [valinda, { ...lee, title: '', companyName: '' }] });
    render(<CompensationReport />);
    const name = await screen.findByText('Valinda Cranfill');
    const btn = name.closest('button');
    expect(btn.firstChild.textContent).toBe('VC');
    expect(btn.textContent).toContain('Area Manager III · Oversite Management, Inc');
    // The employee ID is on the button's own words (and in the export); a row with no job or company shows it under the name.
    expect(btn.title).toBe('Open Valinda Cranfill - everything between the company and them (E-0084)');
    expect(screen.getByText('Lee Salaried').closest('button').textContent).toContain('MC-002');
  });

  it('lists people by name, whatever order the ledger sent them in (12/17/2026)', async () => {
    const zed = { ...lee, code: 'ZZ-001', name: 'Zed Last' };
    const amy = { ...lee, code: 'AA-009', name: 'Amy First' };
    api.getCompensationReport.mockResolvedValueOnce({ ...report, people: [zed, valinda, lee, amy] });
    render(<CompensationReport />);
    await screen.findByText('Zed Last');
    const names = [...mainCard().querySelectorAll('tbody tr')].map((tr) => tr.querySelector('strong')?.textContent);
    expect(names).toEqual(['Amy First', 'Lee Salaried', 'Valinda Cranfill', 'Zed Last']);
  });

  it('shows centered loading dots with the building message while it loads - never the pale blocks (item 18)', async () => {
    let resolve;
    api.getCompensationReport.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const { container } = render(<CompensationReport />);
    const status = screen.getByRole('status');
    expect(status.textContent).toMatch(/^Loading\.\.\.Building \d+ months? of payroll cards/);
    expect(status.style.justifyContent).toBe('center');
    expect(container.querySelector('.nx-skel')).toBeNull();
    resolve(report);
    expect(await screen.findByText('Valinda Cranfill')).toBeTruthy();
  });

  it('shows the ledger figures while Time Clock still builds the hours, and says so', async () => {
    let resolve;
    api.getCompensationPeople.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    expect(screen.getByText(/Loading Time Clock hours/)).toBeTruthy();
    expect(api.getCompensationPeople).toHaveBeenCalledWith(expect.any(String), expect.any(String), { timeoutMs: 180_000 });
    resolve(hours);
    await waitFor(() => expect(screen.queryByText(/Loading Time Clock hours/)).toBeNull());
  });

  it('a Time Clock failure keeps the ledger figures and offers Try Again', async () => {
    api.getCompensationPeople.mockRejectedValueOnce(Object.assign(new Error("Can't reach Nexus right now."), { name: 'AbortError', isNetworkError: true }));
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    expect((await screen.findByRole('alert')).textContent).toMatch(/Time Clock hours could not be built: Building \d+ months? took longer than 3 minutes/);
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await waitFor(() => expect(api.getCompensationPeople).toHaveBeenCalledTimes(2));
  });

  it('a name opens the person on a page of their own; Intacct\'s layout with last year beside it is one button there (item 13)', async () => {
    render(<CompensationReport />);
    const page = await openValinda();
    // A page, not a side panel: the list steps aside and nothing is open on the right.
    expect(screen.queryByTestId('compensation-stack')).toBeNull();
    expect(screen.queryByTestId('acct-side-panel')).toBeNull();
    expect(within(page).getByRole('heading', { name: 'Valinda Cranfill' })).toBeTruthy();
    expect(api.getCompensationPerson).toHaveBeenCalledWith('E-0084', expect.stringMatching(/^\d{4}-01$/), expect.stringMatching(/^\d{4}-12$/));
    fireEvent.click(within(page).getByRole('button', { name: 'Intacct Layout' }));
    const p = panel();
    // Not inside the page, whose parts grow to their content: a long report scrolls in the panel.
    expect(page.contains(p)).toBe(false);
    expect(within(p).getByRole('heading', { name: 'Valinda Cranfill (E-0084)' })).toBeTruthy();
    expect(within(p).getByRole('button', { name: /Open Full/ })).toBeTruthy();
    const table = within(p).getByRole('table', { name: /Employee Compensation Report/ });
    expect(within(table).getByText('Year Ending 12/31/2025')).toBeTruthy();
    expect(within(table).getByText('Year Ending 12/31/2026')).toBeTruthy();
    // The person and code head the period columns, as on Intacct's report.
    expect(within(table).getByRole('columnheader', { name: 'Valinda Cranfill (E-0084)' })).toBeTruthy();
    const groups = within(table).getAllByRole('button', { expanded: true }).map((b) => b.textContent);
    expect(groups).toEqual(['Employee Metrics', 'Rates', 'Hours Worked', 'Accruals', 'Employer Expenses', 'Payroll Expenses', 'Benefits', 'Employer Payroll Taxes', 'Other Benefits',
      'Employee Net Pay', 'Payroll Expenses', 'Deductions from Gross Pay', 'Employee Taxes Withheld']);
    expect(within(table).getByText('Fixed (per month)').closest('tr').textContent).toContain('5,133.33');   // the pay setup rate
    expect(within(table).getByText('Regular').closest('tr').textContent).toContain('100:00');   // Time Clock hours, as H:MM
    expect(within(table).getAllByText('Salaried / Hourly Payroll')[0].closest('tr').textContent).toContain('57,176.84');
    expect(within(table).getByText('63203 Fuel')).toBeTruthy();   // Other Benefits by account (item 12)
    expect(within(p).getByText(/2026: 3.5% of 52,973.06 gross wages = 1,854.06/)).toBeTruthy();
    // A group folds to its heading, which then shows its total; Collapse All / Expand All.
    fireEvent.click(within(table).getByRole('button', { name: 'Other Benefits' }));
    expect(within(table).queryByText('63203 Fuel')).toBeNull();
    expect(within(table).getByRole('button', { name: 'Other Benefits' }).getAttribute('aria-expanded')).toBe('false');
    expect(within(table).getByRole('button', { name: 'Other Benefits' }).closest('tr').textContent).toContain('20.00');
    fireEvent.click(within(p).getByRole('button', { name: 'Expand All' }));
    expect(within(table).getByText('63203 Fuel')).toBeTruthy();
    fireEvent.click(within(p).getByRole('button', { name: 'Collapse All' }));
    expect(within(table).queryByText('Bonus')).toBeNull();
    expect(within(table).getAllByRole('button', { expanded: false }).map((b) => b.textContent)).toContain('Employee Net Pay');
    // Print and Excel as on Intacct's bar.
    expect(within(p).getByRole('button', { name: 'Print' })).toBeTruthy();
    expect(within(p).getByRole('button', { name: /Export/ })).toBeTruthy();
    // Escape closes the panel and leaves the person's page; the line over the name goes back to the list.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('acct-side-panel')).toBeNull();
    expect(personPage()).toBeTruthy();
    fireEvent.click(within(personPage()).getByRole('button', { name: 'Employee Compensation' }));
    expect(screen.queryByTestId('compensation-person')).toBeNull();
    expect(within(mainCard()).getByText('Valinda Cranfill')).toBeTruthy();
  });

  it('take-home is worked out from the payroll journal: it opens how, never ledger lines of its own, and says so when it is not known (12/17/2026)', async () => {
    const unread = { ...lee, code: 'MC-003', name: 'Nora Unread', cur: totals({ payroll: 3000 }) };
    api.getCompensationReport.mockResolvedValueOnce({ ...report, people: [valinda, unread] });
    render(<CompensationReport />);
    await screen.findByText('Nora Unread');
    await showColumn('Employee Net Pay');
    // 52,973.06 of gross less 5,854.22 of her own health deduction.
    fireEvent.click(screen.getByRole('button', { name: /^Employee Net Pay for Valinda Cranfill/ }));
    const ex = await screen.findByTestId('acct-explain');
    expect(within(ex).getByTestId('acct-explain-result').textContent).toContain('47,118.84');
    expect(api.getCompensationLines).not.toHaveBeenCalled();
    // The payroll journal carried nothing for Nora: no figure is made up.
    const row = screen.getByText('Nora Unread').closest('tr');
    expect(within(row).getByText('Not known')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /^Employee Net Pay/ })).toBeNull();
  });

  it('every amount opens its ledger lines on the right; Open in Reports goes on to the General Ledger and back (item 17)', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    fireEvent.click(screen.getByRole('button', { name: 'Bonus for Valinda Cranfill: 850.00 - open the ledger lines' }));
    // A posted line: its own accounts, read from the whole ledger (no `payroll`, which is for the employee's side of pay).
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenCalledWith({ from: '2026-01-01', to: '2026-12-31', employees: ['E-0084'], accounts: ['61908'] }));
    const p = panel();
    expect(within(p).getByRole('heading', { name: 'Bonus' })).toBeTruthy();
    const table = await within(p).findByRole('table', { name: /ledger lines/i });
    // The shared lines panel's General Ledger columns (LinesPanel, 11/12/2026), each with its drag handle (widths kept per person).
    const heads = within(table).getAllByRole('columnheader');
    expect(heads.map((h) => h.firstChild.textContent)).toEqual(['Date', 'Entry', 'Doc', 'Account', 'Name', 'Description', 'Entity', 'Department', 'Debit', 'Credit', 'Balance']);
    expect(within(table).getByRole('separator', { name: 'Resize the Description column' })).toBeTruthy();
    const line = within(table).getByText('03/15/2026').closest('tr');
    for (const t of ['PYRJ-12', '70376e43', 'Q1 bonus', '(AM) GS -Valley center', 'Valinda Cranfill', 'Storage']) expect(line.textContent).toContain(t);
    // The entry opens the transaction behind the line (the second level of the drill).
    expect(within(line).getByRole('button', { name: 'PYRJ-12' }).title).toBe('Open this journal entry');
    fireEvent.click(within(p).getByRole('button', { name: '61908 Bonus' }));
    expect(parkDrillReturn).toHaveBeenCalledWith('compensation', expect.objectContaining({ view: 'people', person: null }));
    expect(requestReportDrill).toHaveBeenCalledWith(expect.objectContaining({ account: '61908', from: '2026-01-01', to: '2026-12-31',
      party: { kind: 'employee', code: 'E-0084', name: 'Valinda Cranfill' }, back: { label: 'Back to Compensation', sub: 'compensation' } }));
  });

  it('the new figures open the lines of everything inside them (12/17/2026)', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    // Paid to Them = the bonus and the salary.
    fireEvent.click(screen.getByRole('button', { name: 'Paid to Them for Valinda Cranfill: 52,973.06 - open the ledger lines' }));
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenLastCalledWith({ from: '2026-01-01', to: '2026-12-31', employees: ['E-0084'], accounts: ['61908', '61910'] }));
    expect(within(panel()).getByRole('heading', { name: 'Paid to Them' })).toBeTruthy();
    // Spent in Support = the Other Benefits accounts that are not fees or advances.
    fireEvent.click(screen.getByRole('button', { name: 'Spent in Support for Valinda Cranfill: 20.00 - open the ledger lines' }));
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenLastCalledWith({ from: '2026-01-01', to: '2026-12-31', employees: ['E-0084'], accounts: ['63203'] }));
    // Company Paid on Top holds workers' comp, which is worked out, so the lines add up to the rest and the panel says so.
    fireEvent.click(screen.getByRole('button', { name: 'Company Paid on Top for Valinda Cranfill: 5,103.81 - open the ledger lines' }));
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenLastCalledWith({ from: '2026-01-01', to: '2026-12-31', employees: ['E-0084'], accounts: ['61903:d'] }));
    expect(within(panel()).getByText(/Workers' Comp \(1,854\.06\) is worked out, not posted/)).toBeTruthy();
    // The change against the year before is worked out: it opens how, with both periods' three parts.
    fireEvent.click(screen.getByRole('button', { name: /^All In against before for Valinda Cranfill/ }));
    const ex = await screen.findByTestId('acct-explain');
    expect(within(ex).getByTestId('acct-explain-result').textContent).toContain('-4%');
    // One panel on the right at a time: the ledger lines gave way to it.
    expect(screen.queryByRole('table', { name: /ledger lines/i })).toBeNull();
  });

  it('the Description column of the ledger lines drags wider, and the width is kept for the next figure (UI test 10/28)', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    fireEvent.click(screen.getByRole('button', { name: 'Bonus for Valinda Cranfill: 850.00 - open the ledger lines' }));
    const table = await within(panel()).findByRole('table', { name: /ledger lines/i });
    const memo = () => within(panel()).getByRole('table', { name: /ledger lines/i }).querySelectorAll('thead th')[5];
    expect(memo().style.width).toBe('240px');
    // jsdom measures every cell 0 wide, so the drag's 240 px is the new width
    // (pointer events as MouseEvents: jsdom's PointerEvent drops clientX).
    const at = (type, x) => new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x });
    fireEvent(within(table).getByRole('separator', { name: 'Resize the Description column' }), at('pointerdown', 100));
    fireEvent(window, at('pointermove', 420));
    fireEvent(window, at('pointerup', 420));
    await waitFor(() => expect(memo().style.width).toBe('320px'));
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Bonus for Valinda Cranfill: 850.00 - open the ledger lines' }));
    await within(panel()).findByRole('table', { name: /ledger lines/i });
    expect(memo().style.width).toBe('320px');
  });

  it('from the person\'s Intacct layout, a figure opens its lines with a way back; the health split asks for one side only', async () => {
    render(<CompensationReport />);
    fireEvent.click(within(await openValinda()).getByRole('button', { name: 'Intacct Layout' }));
    fireEvent.click(within(panel()).getByRole('button', { name: /^Health Insurance \(Employee Deduction\) for Valinda Cranfill, Year Ending 12\/31\/2026/ }));
    // Her side of the premium: the credits of 61903 alone, read from the payroll journal.
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenCalledWith({ from: '2026-01-01', to: '2026-12-31', employees: ['E-0084'], accounts: ['61903:c'], payroll: true }));
    fireEvent.click(within(panel()).getByRole('button', { name: "Back to Valinda Cranfill's report" }));
    expect(within(panel()).getByRole('table', { name: /Employee Compensation Report/ })).toBeTruthy();
    // Last year's column drills into last year.
    fireEvent.click(within(panel()).getAllByRole('button', { name: /^Bonus for Valinda Cranfill, Year Ending 12\/31\/2025/ })[0]);
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenLastCalledWith({ from: '2025-01-01', to: '2025-12-31', employees: ['E-0084'], accounts: ['61908'] }));
    // Net pay in the layout opens how it is worked out; the panel gives way to the explanation.
    fireEvent.click(within(panel()).getByRole('button', { name: "Back to Valinda Cranfill's report" }));
    fireEvent.click(within(panel()).getAllByTitle('See how this is worked out')[1]);
    expect(within(await screen.findByTestId('acct-explain')).getByTestId('acct-explain-result').textContent).toContain('47,118.84');
  });

  it('switches to the totals by company, each group and the Total opening its own report on the right', async () => {
    api.getCompensationReport.mockResolvedValueOnce({ ...report, people: [valinda, lee] });
    render(<CompensationReport />);
    await screen.findByText('Lee Salaried');
    fireEvent.click(viewButton('By Company'));
    expect(screen.queryByText('Lee Salaried')).toBeNull();
    expect(headings()).toEqual(['Company', 'People', 'Paid to Them', 'Of Which Bonuses', 'Company Paid on Top', 'Spent in Support', 'All In', 'vs 2025']);
    // A group is not one person: it opens Intacct's layout directly, never a person's page.
    fireEvent.click(screen.getByTitle('Open the compensation report for MCD Services'));
    expect(within(panel()).getByRole('heading', { name: 'MCD Services' })).toBeTruthy();
    expect(screen.queryByTestId('compensation-person')).toBeNull();
    fireEvent.click(screen.getByTitle('Open the compensation report for everyone listed'));
    expect(within(panel()).getByRole('heading', { name: 'Total' })).toBeTruthy();
    expect(within(panel()).getByRole('table', { name: /Employee Compensation Report - Total/ })).toBeTruthy();
    expect(mainCard().querySelector('tfoot tr').textContent).toContain('54,973.06');
  });

  it('asks for a fresh identity check when the backend wants one', async () => {
    api.getCompensationReport.mockRejectedValueOnce(Object.assign(new Error('stepup_required'), { status: 403 }));
    render(<CompensationReport />);
    fireEvent.click(await screen.findByRole('button', { name: /Verify/ }));
    expect(await screen.findByText('Valinda Cranfill')).toBeTruthy();
    expect(api.getCompensationReport).toHaveBeenCalledTimes(2);
  });

  it('an empty report says why', async () => {
    api.getCompensationReport.mockResolvedValueOnce({ ...report, people: [] });
    render(<CompensationReport />);
    expect(await screen.findByText(/No payroll on the ledger carries an employee in these months/)).toBeTruthy();
  });

  // 11/11/2026: the month boxes are the house DateField (monthOnly), never a
  // native month input - open it, pick the year, then the month. 12/17/2026:
  // the period is three picks and Custom, and the two boxes show under Custom alone.
  function pickMonth(title, year, month) {
    fireEvent.click(screen.getByTitle(title));
    fireEvent.click(screen.getByTitle('Pick a year'));
    fireEvent.click(screen.getByRole('button', { name: year }));
    fireEvent.click(screen.getByRole('button', { name: month }));
  }

  it('the period is three picks and Custom; a pick runs at once (12/17/2026)', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    expect(within(screen.getByRole('group', { name: 'Period' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['This Year So Far', 'Last Year', 'Last 12 Months', 'Custom']);
    expect(periodButton('This Year So Far').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTitle('From Month')).toBeNull();
    expect(screen.queryByTitle('To Month')).toBeNull();
    fireEvent.click(periodButton('Last Year'));
    await waitFor(() => expect(api.getCompensationReport).toHaveBeenLastCalledWith(...presetRange('lastYear')));
    expect(periodButton('Last Year').getAttribute('aria-pressed')).toBe('true');
    // Time Clock's hours are read for the same months.
    await waitFor(() => expect(api.getCompensationPeople).toHaveBeenLastCalledWith(...presetRange('lastYear'), { timeoutMs: 180_000 }));
  });

  it('shows the range as month names in the house box, under Custom', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    fireEvent.click(periodButton('Custom'));
    // Custom alone reads nothing: the months are still the ones on screen.
    expect(screen.getByTitle('From Month')).toBeTruthy();
    expect(api.getCompensationReport).toHaveBeenCalledTimes(1);
    pickMonth('To Month', '2026', 'Mar');
    expect(screen.getByTitle('To Month').textContent).toBe('March 2026');
    expect(document.querySelector('input[type="month"]')).toBeNull();
  });

  // 10/30 (Neil): no Run Report button - a valid range runs itself; a bad
  // one shows why and never reads the ledger.
  it('refuses a range longer than a year', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    fireEvent.click(periodButton('Custom'));
    pickMonth('From Month', '2024', 'Jan');
    expect(screen.getByText('Pick at most 12 months.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run Report' })).toBeNull();
    expect(api.getCompensationReport).toHaveBeenCalledTimes(1);
  });

  it('a changed range runs by itself after a beat', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    fireEvent.click(periodButton('Custom'));
    pickMonth('From Month', '2026', 'Mar');
    await waitFor(() => expect(api.getCompensationReport).toHaveBeenCalledTimes(2), { timeout: 2500 });
    expect(api.getCompensationReport).toHaveBeenLastCalledWith('2026-03', expect.any(String));
  });
});

// 10/27: a filter box under every heading (columnFilters.jsx, as on MRE):
// typing narrows the rows, the Total line follows, Export writes only what
// the boxes leave, and nothing left is the shared row with its gray link.
describe('CompensationReport - paid only a year before (Neil, 12/30/2026)', () => {
  // One paycheck last December, never added to People: nothing in this period.
  const once = { ...lee, code: 'E-0900', name: 'Once Paid', company: '', companyName: '', department: '', title: '', inPeople: false, active: true, priorOnly: true,
    cur: totals(), prior: totals({ payroll: 1000, pjGross: 1000 }), accounts: { cur: {}, prior: { payroll: [acct('61905', 'Hourly Payroll', 1000)] } } };
  // The same, but People has them working here: they stay on the list and say so.
  const known = { ...once, code: 'E-0901', name: 'Known Person', email: 'known@x.com', inPeople: true };
  const lists = (...people) => api.getCompensationReport.mockResolvedValue({ ...report, people });
  afterEach(() => { api.getCompensationReport.mockImplementation(async () => report); });

  it('is off the list, is not counted, and what they cost stays in the year before', async () => {
    lists(valinda, once);
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    expect(screen.queryByText('Once Paid')).toBeNull();
    const says = screen.getByTestId('comp-sentence').textContent;
    expect(says).toContain(', 1 person.');
    expect(says).toContain("1 person paid only a year before is not listed; what they cost is in that year's total.");
    // 58,096.87 against 60,676.84 + 1,000.00 = 6% less; without them it would read 4% less.
    expect(says).toContain('6% less than');
    fireEvent.click(screen.getByTitle('Open the compensation report for everyone listed'));
    expect((await screen.findAllByText('61,676.84')).length).toBeGreaterThan(0);
  });

  it('keeps a person People has, even with nothing in this period', async () => {
    lists(valinda, known);
    render(<CompensationReport />);
    await screen.findByText('Known Person');
    expect(screen.getByText('Nothing in this period')).toBeTruthy();
    expect(screen.getByTestId('comp-sentence').textContent).not.toContain('paid only a year before');
  });

  // Neil, 12/30/2026: "Only if they left in the current year should it still show."
  it('lists someone who left and was paid in the period, with their last day, and counts their pay in the total', async () => {
    const left = { ...lee, active: false, leftOn: '2026-09-03', inPeople: true };
    const longGone = { ...known, name: 'Long Gone', active: false, leftOn: '2025-06-30' };
    lists(valinda, left, longGone);
    render(<CompensationReport />);
    await screen.findByText('Lee Salaried');
    expect(screen.getByText('Left 09/03/2026')).toBeTruthy();
    expect(screen.queryByText('Long Gone')).toBeNull();
    const says = screen.getByTestId('comp-sentence').textContent;
    expect(says).toContain(', 2 people, 1 of whom has left.');
    expect(says).toContain('$60,097 all in');   // 58,096.87 + 2,000.00
    expect(says).toContain('1 person paid only a year before is not listed');
    // A bonus is worked out for the people working here.
    fireEvent.click(viewButton('Bonuses'));
    await screen.findByText('Valinda Cranfill');
    expect(screen.queryByText('Lee Salaried')).toBeNull();
  });

  it('Customize > Show Inactive Employees lists them again', async () => {
    lists(valinda, once);
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    fireEvent.click(await screen.findByLabelText(/Show Inactive Employees/));
    expect(await screen.findByText('Once Paid')).toBeTruthy();
    expect(screen.getByTestId('comp-sentence').textContent).not.toContain('paid only a year before');
  });
});

describe('CompensationReport - column filter boxes (10/27)', () => {
  it('a text box and an amount box narrow the rows, the Total follows, and Export writes only them', async () => {
    api.getCompensationReport.mockResolvedValueOnce({ ...report, people: [valinda, lee] });
    render(<CompensationReport />);
    await screen.findByText('Lee Salaried');
    const card = mainCard();
    const box = within(card).getByRole('textbox', { name: 'Filter Person' });
    expect(card.querySelector('table thead').contains(box)).toBe(true);
    const totalRow = () => card.querySelector('tfoot tr');
    expect(totalRow().textContent).toContain('54,973.06');
    // The Person box also finds the employee ID.
    fireEvent.change(box, { target: { value: 'mc-002' } });
    expect(screen.queryByText('Valinda Cranfill')).toBeNull();
    expect(totalRow().textContent).toContain('2,000.00');
    expect(screen.getByTestId('comp-sentence').textContent).toContain('1 of 2 rows pass the filters');
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.change(within(card).getByRole('combobox', { name: 'Operator for Paid to Them' }), { target: { value: '>' } });
    fireEvent.change(within(card).getByRole('textbox', { name: 'Filter Paid to Them' }), { target: { value: '3000' } });
    expect(screen.queryByText('Lee Salaried')).toBeNull();
    expect(totalRow().textContent).toContain('52,973.06');
    fireEvent.click(screen.getAllByRole('button', { name: /Export/ })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    const text = await csvOf();
    // The file carries the columns on screen, and the employee ID beside the name.
    for (const head of ['Person', 'Employee ID', 'Works As', 'Hire Date', 'Current Rate', 'Paid to Them', 'Of Which Bonuses', 'Company Paid on Top', 'Spent in Support', 'All In']) expect(text).toContain(head);
    const line = text.split('\n').find((l) => l.includes('Valinda Cranfill'));
    for (const v of ['E-0084', '52973.06', '850', '5103.81', '58096.87']) expect(line).toContain(v);
    expect(text).not.toContain('Lee Salaried');
    expect(text).not.toMatch(/Personal/);
    // A column that is off is not in the file until it is picked.
    expect(text).not.toContain('Salaried / Hourly Payroll');
  });

  it('nothing left is the shared row with a gray Clear Column Filters link; another grouping starts clean', async () => {
    render(<CompensationReport />);
    await screen.findByText('Valinda Cranfill');
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Person' }), { target: { value: 'nowhere' } });
    expect(within(mainCard()).getByText(/Nothing matches these column filters\./)).toBeTruthy();
    const clear = within(mainCard()).getByRole('button', { name: 'Clear Column Filters' });
    expect(clear.getAttribute('style')).not.toContain('wk-brand');
    fireEvent.click(clear);
    expect(screen.getByText('Valinda Cranfill')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter Person' }), { target: { value: 'nowhere' } });
    fireEvent.click(viewButton('By Department'));
    expect(within(mainCard()).getByRole('textbox', { name: 'Filter Department' }).value).toBe('');
    expect(within(mainCard()).getAllByText('Operations').length).toBeGreaterThan(0);
    // Back on By Person the box is clean too.
    fireEvent.click(viewButton('By Person'));
    expect(within(mainCard()).getByRole('textbox', { name: 'Filter Person' }).value).toBe('');
  });
});

// Neil, 12/17/2026 ("analyze and calculate how much of a bonus we want to
// give"; "4. Yes" - the worksheets are scratchpads that save nothing): the
// whole round on one sheet. What is typed stays in this browser; paying a
// bonus stays on the Time Sheet.
describe('CompensationReport - Bonuses (12/17/2026)', () => {
  const entry = (effectiveDate, rate, o = {}) => ({ effectiveDate, payType: 'hourly', rate, currency: 'USD', ...o });
  const who = (o) => ({ company: 'c1', employmentType: 'full_time', active: true, internal: true, upcoming: null, lastChange: null, monthsSinceChange: null, tenureMonths: 12, ...o });
  // 50,000 of gross pay with 4,000 of employer payroll taxes: 8 cents on the dollar.
  const jordan = { code: 'E-0112', name: 'Jordan Avery', email: 'jordan@x.com', company: 'c1', companyName: 'Greens Storage', department: 'Operations', title: 'Site Manager', inPeople: true, hasRate: true,
    cur: totals({ payroll: 46000, bonus: 4000, socsec: 4000, pjGross: 50000 }), prior: totals({ payroll: 44000, bonus: 3815.12, socsec: 3800, pjGross: 47815.12 }),
    accounts: { cur: { bonus: [acct('61908', 'Bonus', 4000)], payroll: [acct('61905', 'Hourly', 46000)] }, prior: { bonus: [acct('61908', 'Bonus', 3815.12)] } }, workersComp: { cur: [], prior: [] } };
  // A contractor paid in rupees: fees on the ledger, no payroll.
  const priya = { code: 'C-211', name: 'Priya Nair', email: 'priya@x.com', company: 'c1', companyName: 'Greens Storage', department: 'Accounting', title: 'Bookkeeper', inPeople: true, hasRate: true,
    cur: totals({ fees: 13680 }), prior: totals({ fees: 12000 }),
    accounts: { cur: { otherBenefits: [acct('61107', 'Professional Services - Bookkeeping', 13680, 'fees')] }, prior: {} }, workersComp: { cur: [], prior: [] } };
  const quiet = { ...jordan, code: 'E-0098', name: 'Maya Castillo', email: 'maya@x.com', cur: totals({ payroll: 30000, socsec: 2400, pjGross: 30000 }), prior: totals({ payroll: 29000, bonus: 2446.25, pjGross: 31446.25 }),
    accounts: { cur: { payroll: [acct('61905', 'Hourly', 30000)] }, prior: {} } };
  const round = { ...report, people: [jordan, priya, quiet] };
  const roundPay = { ...noPay, people: [
    who({ email: 'jordan@x.com', code: 'E-0112', name: 'Jordan Avery', startDate: '2022-03-14', payType: 'hourly', rate: 27.5, currency: 'USD', annualBase: 57200, history: [entry('2022-03-14', 27.5)] }),
    who({ email: 'priya@x.com', code: 'C-211', name: 'Priya Nair', employmentType: 'contractor', startDate: '2025-02-03', payType: 'salary', rate: 95000, currency: 'INR', annualBase: 1140000, history: [entry('2025-02-03', 95000, { payType: 'salary', currency: 'INR' })] }),
    who({ email: 'maya@x.com', code: 'E-0098', name: 'Maya Castillo', startDate: '2023-06-01', payType: 'hourly', rate: 24, currency: 'USD', annualBase: 49920, history: [entry('2023-06-01', 24)] }),
  ] };
  const open = async () => {
    api.getCompensationReport.mockResolvedValue(round);
    api.getCompensationPay.mockResolvedValue(roundPay);
    const view = render(<CompensationReport />);
    await screen.findByText('Jordan Avery');
    fireEvent.click(viewButton('Bonuses'));
    return view;
  };
  const box = (name) => screen.getByRole('textbox', { name: `Bonus to add for ${name}` });
  const said = () => screen.getByTestId('comp-sentence').textContent;
  const noWrites = () => Object.entries(api).filter(([k]) => !k.startsWith('get')).forEach(([k, fn]) => expect(fn, k).not.toHaveBeenCalled());

  it('sets what each person was given beside last year, and says the round in one sentence', async () => {
    await open();
    await waitFor(() => expect(headings()).toEqual(['Person', 'Works As', 'Annualized Base', 'Paid, 2026', 'Bonuses, 2025', 'Bonuses, 2026', 'Add', 'Bonuses Would Be', 'Cost to the Company']));
    // Last year's bonuses are the prior column's when it is all of last year: no extra read.
    expect(api.getCompensationReport).toHaveBeenCalledTimes(1);
    expect(said()).toBe('$4,000 in bonuses in 2026 to 1 person, against $6,261 in all of 2025. Nothing is typed yet.');
    const row = screen.getByText('Jordan Avery').closest('tr');
    for (const t of ['$57,200.00', '50,000.00', '3,815.12', '4,000.00', '7% of base']) expect(row.textContent).toContain(t);
    // A person paid in rupees keeps rupees; nobody without a bonus is left off the sheet.
    expect(screen.getByText('Priya Nair').closest('tr').textContent).toContain('1,140,000');
    expect(screen.getByText('Maya Castillo').closest('tr').textContent).toContain('2,446.25');
    expect(within(mainCard()).getByText(/What you type stays in this browser for you alone; nothing is saved to a person, sent or paid\. Paying a bonus stays on the Time Sheet\./)).toBeTruthy();
    // The missing-data link and the annualized base line are the list's, not the worksheet's.
    expect(screen.queryByTestId('comp-base-line')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear What I Typed' })).toBeNull();
    noWrites();
  });

  it('typing in a row works the round out as it goes: dollars with the payroll taxes the company adds, rupees counted apart', async () => {
    await open();
    await waitFor(() => expect(said()).toContain('against $6,261'));
    fireEvent.change(box('Jordan Avery'), { target: { value: '2,500' } });
    expect(said()).toBe('$4,000 in bonuses in 2026 to 1 person, against $6,261 in all of 2025. Typed here: $2,500 for 1 person, $2,700 with the payroll taxes the company adds.');
    const row = screen.getByText('Jordan Avery').closest('tr');
    // 4,000 given and 2,500 more: 6,500, 11.4% of a 57,200 base; 200 of payroll taxes at her own 8%.
    for (const t of ['6,500.00', '11.4% of base', '2,700.00', '$200 payroll taxes']) expect(row.textContent).toContain(t);
    fireEvent.change(box('Maya Castillo'), { target: { value: '1000' } });
    expect(said()).toContain('Typed here: $3,500 for 2 people, $3,780 with the payroll taxes the company adds.');
    // Rupees are never added to dollars, and a contractor's bonus carries no payroll tax.
    fireEvent.change(box('Priya Nair'), { target: { value: '50000' } });
    expect(said()).toContain('Typed here: $3,500 for 2 people, $3,780 with the payroll taxes the company adds, and ₹50,000.00 for 1 person paid in INR.');
    expect(screen.getByText('Priya Nair').closest('tr').textContent).toContain('No payroll taxes');
    const total = mainCard().querySelector('tfoot tr');
    expect(total.textContent).toContain('Total, Paid in Dollars');
    expect(total.textContent).toContain('3,500.00');
    expect(total.textContent).toContain('3,780.00');
    expect(total.textContent).not.toContain('53,500');
    // The total is the people paid in dollars: 50,000.00 and 30,000.00 paid, never the contractor's row.
    expect(total.textContent).toContain('80,000.00');
    // Letters are not an amount.
    fireEvent.change(box('Maya Castillo'), { target: { value: 'abc' } });
    expect(box('Maya Castillo').value).toBe('');
    expect(said()).toContain('Typed here: $2,500 for 1 person');
    // Nothing went anywhere: every call the page made was a read.
    noWrites();
  });

  it('keeps what is typed in this browser, shows it again on the next visit, and clears it in one press', async () => {
    const first = await open();
    fireEvent.change(box('Jordan Avery'), { target: { value: '2500' } });
    fireEvent.change(box('Priya Nair'), { target: { value: '50000' } });
    expect(JSON.parse(localStorage.getItem('nx-comp-bonus-draft:me'))).toEqual({ 'E-0112': 2500, 'C-211': 50000 });
    first.unmount();
    await open();
    expect(box('Jordan Avery').value).toBe('2500');
    expect(box('Priya Nair').value).toBe('50000');
    // The export says the typed column is not saved, and adds up only the people paid in dollars.
    fireEvent.click(screen.getAllByRole('button', { name: /Export/ })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    const text = await csvOf();
    expect(text).toContain('Add (Typed, Not Saved)');
    expect(text.split('\n').find((l) => l.includes('Jordan Avery'))).toContain('2500');
    fireEvent.click(screen.getByRole('button', { name: 'Clear What I Typed' }));
    expect(said()).toContain('Nothing is typed yet.');
    expect(box('Jordan Avery').value).toBe('');
    expect(box('Priya Nair').value).toBe('');
    expect(localStorage.getItem('nx-comp-bonus-draft:me')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear What I Typed' })).toBeNull();
    noWrites();
  });

  it('reads all of last year once when the comparison column is not it, and says so when that read fails', async () => {
    // This year so far against the same DAYS of last year: last year's bonuses need the whole year.
    const soFar = { ...round, through: '2026-12-17', prior: { from: '2025-01-01', to: '2025-12-31', through: '2025-12-17' } };
    const lastYear = { ...round, from: '2025-01-01', to: '2025-12-31', prior: { from: '2024-01-01', to: '2024-12-31' },
      people: [{ ...jordan, cur: totals({ payroll: 44000, bonus: 5000 }) }] };
    api.getCompensationReport.mockReset();
    api.getCompensationReport.mockImplementation(async (from) => (from === '2025-01' ? lastYear : soFar));
    api.getCompensationPay.mockResolvedValue(roundPay);
    render(<CompensationReport />);
    await screen.findByText('Jordan Avery');
    expect(api.getCompensationReport).toHaveBeenCalledTimes(1);
    fireEvent.click(viewButton('Bonuses'));
    await waitFor(() => expect(api.getCompensationReport).toHaveBeenCalledWith('2025-01', '2025-12'));
    await waitFor(() => expect(said()).toBe('$4,000 in bonuses so far in 2026 to 1 person, against $5,000 in all of 2025. Nothing is typed yet.'));
    expect(headings()).toEqual(expect.arrayContaining(['Paid, 2026 So Far', 'Bonuses, 2025', 'Bonuses, 2026 So Far']));
    expect(api.getCompensationReport).toHaveBeenCalledTimes(2);
  });
});
