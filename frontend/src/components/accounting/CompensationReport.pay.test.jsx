import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Employee Compensation, 12/01/2026 (Neil: "pull in employee rate history and
// tenure with the company as well as current salary or pay details / make it
// robust and effective and helpful"): hire date, tenure, the pay in force and
// the last change beside the ledger's figures; the person's report opening
// with their pay history; Pay Changes; the worked-out columns; a row for a
// person the ledger has nothing for; and plain lines for what is missing.

// 12/17/2026 (Neil: "see an individual employee in a very clear manner"): the
// list leads with Hired and Pay Today; the rest of the pay columns are under
// Columns; a name opens the person's page, whose Pay Today rail carries the
// pay setup and the Pay History link; what is missing is one link.
const valinda = {
  code: 'E-0084', name: 'Valinda Cranfill', email: 'valinda@x.com', company: 'c1', companyName: 'Oversite Management, Inc', department: 'Operations', title: 'Area Manager III', inPeople: true, hasRate: true, active: true,
  // 52,973.06 of gross pay; 3,249.75 of health and 1,854.06 of workers' comp on top; 20.00 of fuel in support.
  cur: totals({ bonus: 850, payroll: 52123.06, health: 3249.75, support: 20, pjGross: 52973.06 }, { workersComp: 1854.06 }),
  prior: totals({ bonus: 3500, payroll: 57176.84, pjGross: 60676.84 }),
  accounts: { cur: { bonus: [acct('61908', 'Bonus', 850)], payroll: [acct('61910', 'Salary', 52123.06)], health: [acct('61903', 'Health Insurance', 3249.75, '', 'd')],
    otherBenefits: [acct('63203', 'Fuel', 20, 'support')] }, prior: {} },
  workersComp: { cur: [{ year: 2026, ratePct: 3.5, rateYear: 2026, gross: 52973.06, amount: 1854.06 }], prior: [] },
};
// Intacct's E-0047 names Nishita; People has that code on Charmi (11/05/2026): no pay may show on this row.
const wrongCode = { ...valinda, code: 'E-0047', name: 'Nishita Shah', email: '', nameMismatch: 'Charmi Desai', hasRate: false, cur: totals({ payroll: 7700, pjGross: 7700 }), prior: totals(),
  accounts: { cur: { payroll: [acct('61910', 'Salary', 7700)] }, prior: {} }, workersComp: { cur: [], prior: [] } };
const report = { from: '2026-01-01', to: '2026-12-31', months: ['2026-01'], prior: { from: '2025-01-01', to: '2025-12-31' }, people: [valinda, wrongCode], notInPeople: 0 };
const hours = { people: [] };

const entry = (o) => ({ effectiveDate: '', payType: 'salary', rate: 0, currency: 'USD', changedBy: '', changedAt: '', previous: null, change: null, pct: null, note: '', ...o });
const raise = entry({ effectiveDate: '2026-07-01', rate: 5133.33, previous: 4900, change: 233.33, pct: 4.76, changedBy: 'Charmi Desai', changedAt: '2026-06-20T10:00:00' });
const person = (o) => ({ company: 'c1', employmentType: 'full_time', active: true, internal: true, upcoming: null, lastChange: null, monthsSinceChange: null, ...o });
const valindaPay = person({ email: 'valinda@x.com', code: 'E-0084', name: 'Valinda Cranfill', companyName: 'Oversite Management, Inc', department: 'Operations', title: 'Area Manager III',
  startDate: '2019-03-04', tenureMonths: 92, payType: 'salary', rate: 5133.33, currency: 'USD', rateEffective: '2026-07-01', annualBase: 61599.96, lastChange: raise, monthsSinceChange: 5,
  history: [raise, entry({ rate: 4900 })] });
const nia = person({ email: 'nia@x.com', code: 'GG-014', name: 'Nia Newhire', companyName: 'Greens Global', department: 'Leasing', title: 'Leasing Agent', employmentType: 'part_time',
  startDate: '2026-10-05', tenureMonths: 1, payType: 'hourly', rate: 22, currency: 'USD', rateEffective: '2026-10-05', annualBase: 45760,
  history: [entry({ effectiveDate: '2026-10-05', payType: 'hourly', rate: 22, changedBy: 'Charmi Desai', changedAt: '2026-10-01T09:00:00' })] });
// Charmi holds E-0047 in People: her pay must never land on Nishita's ledger row.
const charmi = person({ email: 'charmi@x.com', code: 'E-0047', name: 'Charmi Desai', companyName: 'Greens Global', department: 'Accounting', title: 'Controller',
  startDate: '2015-06-01', tenureMonths: 138, payType: 'salary', rate: 9999, currency: 'USD', rateEffective: '', annualBase: 119988, history: [entry({ rate: 9999 })] });
const pay = { asOf: '2026-12-01', annualHours: 2080, historyFrom: '2025-02-11', people: [valindaPay, nia, charmi], gaps: { noStartDate: ['Sam Nodate'], noRate: [] } };

vi.mock('../../api', () => ({
  api: {
    getCompensationReport: vi.fn(async () => report),
    getCompensationPeople: vi.fn(async () => hours),
    getCompensationLines: vi.fn(async () => ({ lines: [], total: 0, truncated: false })),
    getCompensationPay: vi.fn(async () => pay),
    // 12/17/2026: one person's years, months and what is open (nothing beyond the period here).
    getCompensationPerson: vi.fn(async (code) => ({ code, name: '', today: '2026-12-17', from: '2026-01-01', to: '2026-12-31', hasRate: true, years: [], months: [], vendors: [],
      openWith: { bonuses: [], advances: [], leave: null, reimbursements: [], equipment: [] }, failed: [] })),
    importCompensationPayHistory: vi.fn(),
    getPeopleDirectory: vi.fn(async () => []),
  },
  withFreshReads: (fn) => fn(),
}));
vi.mock('../../stepup/StepUp', () => ({
  isStepUpRequired: (e) => e?.status === 403,
  StepUpNeeded: ({ label, onVerified }) => <button type="button" onClick={onVerified}>Verify {label}</button>,
}));
vi.mock('../../contexts/RoleContext', async (importOriginal) => ({ ...(await importOriginal()), useRole: () => ({ can: () => false, myGrantedModules: new Set() }) }));
vi.mock('./drill', async (importOriginal) => ({ ...(await importOriginal()), requestReportDrill: vi.fn(), parkDrillReturn: vi.fn() }));
vi.mock('./reportModel', async (importOriginal) => ({ ...(await importOriginal()), downloadBlob: vi.fn() }));
// The hold runs the action itself (12/17/2026): the dialog answers yes only once `onConfirm` went through,
// and stays open with the reason - then No - when it threw.
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async (message, opts) => {
  if (!opts?.onConfirm) return true;
  try { await opts.onConfirm(); return true; } catch { return false; }
}) } }));

import CompensationReport from './CompensationReport';
import { downloadBlob } from './reportModel';
import { api } from '../../api';
import { dialog } from '../../ui/dialog';
import { resetAccountingPrefs } from './prefs';
import { acct, totals } from './compensationTestKit';

beforeEach(() => { vi.clearAllMocks(); resetAccountingPrefs(); try { localStorage.clear(); sessionStorage.clear(); } catch { /* private mode */ } });
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

const mainCard = () => screen.getByTestId('compensation-main');
const panel = () => screen.getByTestId('acct-side-panel');
const personPage = () => screen.getByTestId('compensation-person');
const rowOf = (name) => within(mainCard()).getByText(name).closest('tr');
const viewButton = (name) => within(screen.getByRole('group', { name: 'View' })).getByRole('button', { name });
// A column that is off until picked under Columns - turned on the way a person would.
const showColumn = async (label) => {
  fireEvent.click(screen.getByRole('button', { name: 'Show or Hide Columns' }));
  const list = await screen.findByRole('dialog', { name: 'Columns' });
  fireEvent.click(within(list).getByLabelText(label));
  fireEvent.keyDown(document, { key: 'Escape' });
};
const openPerson = (name, code) => { fireEvent.click(within(mainCard()).getByTitle(`Open ${name} - everything between the company and them (${code})`)); return personPage(); };
const csvOf = async () => {
  await waitFor(() => expect(downloadBlob).toHaveBeenCalled());
  const file = downloadBlob.mock.calls[downloadBlob.mock.calls.length - 1][1];
  return new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(String(fr.result)); fr.readAsText(file); });
};

describe('CompensationReport - pay and tenure (12/01/2026)', () => {
  it('shows the hire date with the tenure and the pay in force beside the ledger\'s figures; Annualized Base and the last change are under Columns', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Valinda Cranfill')).closest('tr');
    await waitFor(() => expect(row.textContent).toContain('03/04/2019'));
    expect(row.textContent).toContain('7 Years 8 Months');
    expect(row.textContent).toContain('$5,133.33');
    expect(row.textContent).toContain('per month');
    // How they work for us, in words: from People's employment type and pay type.
    expect(row.textContent).toContain('Employee');
    // The ledger's figures are still the ledger's.
    expect(row.textContent).toContain('52,973.06');
    for (const name of ['Works As', 'Hired', 'Pay Today']) expect(within(mainCard()).getByRole('columnheader', { name })).toBeTruthy();
    expect(row.textContent).not.toContain('61,599.96');
    for (const name of ['Annualized Base', 'Last Pay Change', 'Tenure', 'Employment Type']) {
      expect(within(mainCard()).queryByRole('columnheader', { name })).toBeNull();
      await showColumn(name);
      expect(within(mainCard()).getByRole('columnheader', { name })).toBeTruthy();
    }
    expect(row.textContent).toContain('$61,599.96');
    expect(row.textContent).toContain('07/01/2026');
    expect(row.textContent).toContain('+$233.33 (+4.76%)');
    expect(row.textContent).toContain('Full Time');
  });

  it('works out Burden % and Change From Prior Year % from the row; each opens how, never ledger lines of its own (12/10)', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Valinda Cranfill')).closest('tr');
    await showColumn('Burden %');
    await showColumn('Change From Prior Year %');
    // What the company paid on top of gross pay: (3,249.75 + 1,854.06) / 52,973.06 - the 20.00 of fuel is no burden on pay (12/17/2026).
    // And 58,096.87 against 60,676.84.
    expect(within(row).getByText('9.63%')).toBeTruthy();
    expect(within(row).getByText('-4.25%')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: /^Burden % for Valinda Cranfill/ }));
    const ex = await screen.findByTestId('acct-explain');
    expect(within(ex).getByTestId('acct-explain-result').textContent).toContain('9.63%');
    expect(within(ex).getByText('Total Benefits')).toBeTruthy();
    expect(api.getCompensationLines).not.toHaveBeenCalled();
    // A posted input opens the same ledger lines its amount opens in the table.
    fireEvent.click(within(ex).getByRole('button', { name: /^Total Payroll Expenses:/ }));
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenCalled());
    expect(screen.queryByTestId('acct-explain')).toBeNull();
  });

  it('the annualized base line opens each person on screen, rate x hours or x 12, from People (12/10)', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    fireEvent.click(within(screen.getByTestId('comp-base-line')).getByRole('button', { name: /^Annualized base pay today/ }));
    const ex = await screen.findByTestId('acct-explain');
    expect(ex.textContent).toContain('Valinda Cranfill');
    expect(ex.textContent).toContain('$5,133.33 per month x 12 months');
    expect(ex.textContent).toContain('$22.00 per hour x 2,080 hours');
    expect(ex.textContent).toContain('People > Pay & Benefits');
    // Nishita's row carries no pay, so the explanation names nobody's pay for her.
    expect(ex.textContent).not.toContain('Nishita Shah');
  });

  it('a person working here with a pay rate and nothing on the ledger is a row that says so', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Nia Newhire')).closest('tr');
    expect(row.textContent).toContain('Nothing on the ledger yet');
    expect(row.textContent).toContain('10/05/2026');
    expect(row.textContent).toContain('$22.00');
    expect(row.textContent).toContain('per hour');
    await showColumn('Annualized Base');
    expect(row.textContent).toContain('$45,760.00');
    // Four rows: two on the ledger, two People pays that the ledger has nothing for.
    expect(screen.getByTestId('comp-sentence').textContent).toMatch(/^01\/01\/2026 - 12\/31\/2026, 4 people\. \$60,673 paid to them, /);
  });

  it('never puts pay on a ledger row whose People code names somebody else', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Nishita Shah')).closest('tr');
    await screen.findByText('Nia Newhire');
    expect(row.textContent).toContain('7,700.00');
    expect(row.textContent).toContain('People has E-0047 on Charmi Desai');
    expect(row.textContent).not.toContain('9,999.00');
    expect(row.textContent).not.toContain('06/01/2015');
    // Charmi has her own row instead: nothing on the ledger carries her.
    expect(rowOf('Charmi Desai').textContent).toContain('$9,999.00');
    expect(rowOf('Charmi Desai').textContent).toContain('06/01/2015');
    // Opened, Nishita's page says why no pay setup shows, and shows none.
    const page = openPerson('Nishita Shah', 'E-0047');
    expect(within(page).getByRole('alert').textContent).toContain("In People, E-0047 is on Charmi Desai's record, so no pay setup is shown here.");
    expect(page.textContent).not.toContain('9,999');
    expect(within(page).queryByRole('button', { name: /^Pay History/ })).toBeNull();
  });

  it('adds the Annualized Base up in one quiet line, and names what is missing behind one link', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    expect(screen.getByTestId('comp-base-line').textContent).toContain('$227,347.96 for 3 people');
    // 12/17/2026: what is missing is one link, not a list standing on the page.
    expect(screen.queryByTestId('comp-gaps')).toBeNull();
    const link = within(mainCard()).getByRole('button', { name: '2 things are missing' });
    expect(link.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(link);
    const gaps = within(screen.getByTestId('comp-gaps')).getAllByRole('listitem').map((li) => li.textContent);
    expect(gaps).toEqual([
      'No start date in People, so no tenure, for Sam Nodate.',
      "No workers' comp rate is set for 1 of the 2 people paid, so Workers' Comp, Company Paid on Top and All In leave it out for them.",
    ]);
    expect(link.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(link);
    expect(screen.queryByTestId('comp-gaps')).toBeNull();
    // How to Read This is the note that stood under the table.
    fireEvent.click(within(mainCard()).getByRole('button', { name: 'How to Read This' }));
    expect(within(screen.getByRole('dialog', { name: 'How to read this page' })).getByText('Paid to Them')).toBeTruthy();
  });

  it('a name opens the person\'s page with Pay Today beside the sentence; Pay History is one link there, and Intacct\'s layout still carries both', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    const page = openPerson('Valinda Cranfill', 'E-0084');
    expect(page.textContent).toContain('Area Manager III · Operations · Oversite Management, Inc · Employee, paid monthly');
    expect(page.textContent).toContain('Hired 03/04/2019, 7 years 8 months with us');
    expect(page.textContent).toContain('Valinda has cost the company $58,097 in 2026, 4% less than 2025.');
    // Pay Today: the pay setup in People, read here and never changed here.
    expect(within(page).getByRole('heading', { name: 'Pay Today' })).toBeTruthy();
    expect(page.textContent).toContain('$5,133.33 per month');
    expect(page.textContent).toContain('Annualized base $61,599.96 (x 12 months)');
    expect(page.textContent).toContain('Last change +$233.33 (+4.76%) on 07/01/2026');
    expect(within(page).getByRole('button', { name: 'Open Valinda in People' })).toBeTruthy();
    fireEvent.click(within(page).getByRole('button', { name: 'Pay History (2)' }));
    expect(within(panel()).getByRole('heading', { name: 'Valinda Cranfill - Pay History' })).toBeTruthy();
    const bodyRows = within(within(panel()).getByRole('table', { name: 'Pay History' })).getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(bodyRows[0]).toContain('07/01/2026');
    expect(bodyRows[0]).toContain('Charmi Desai');
    expect(bodyRows[1]).toContain('Since always');
    expect(bodyRows[1]).toContain('$4,900.00');
    expect(panel().textContent).toContain('the earliest took effect 02/11/2025');
    // Intacct's layout opens with Pay and Tenure and the whole pay history above it, as before.
    fireEvent.click(within(page).getByRole('button', { name: 'Intacct Layout' }));
    const block = within(panel()).getByTestId('comp-pay-tenure');
    expect(block.textContent).toContain('03/04/2019');
    expect(block.textContent).toContain('7 Years 8 Months');
    expect(block.textContent).toContain('$5,133.33 per month since 07/01/2026');
    expect(block.textContent).toContain('$61,599.96 (the monthly salary x 12)');
    expect(block.textContent).toContain('+$233.33 (+4.76%) on 07/01/2026 - 5 months ago');
    expect(within(block).getByRole('table', { name: 'Pay History' })).toBeTruthy();
    expect(within(panel()).getByRole('table', { name: /Employee Compensation Report - Valinda Cranfill/ })).toBeTruthy();
  });

  it('Pay Changes lists what took effect in the days asked and opens the person\'s page', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    fireEvent.click(viewButton('Pay Changes'));
    expect(screen.getByTestId('comp-sentence').textContent).toBe('01/01/2026 - 12/31/2026. 2 pay changes took effect in these days.');
    expect(within(mainCard()).getAllByRole('columnheader').map((h) => h.getAttribute('aria-label'))).toEqual(
      ['Person', 'Company', 'Department', 'Effective Date', 'What Changed', 'Pay Type', 'From', 'To', 'Change', 'Change %', 'Entered By']);
    const rows = within(mainCard()).getAllByRole('row').filter((r) => r.querySelector('td') && /Newhire|Cranfill/.test(r.textContent)).map((r) => r.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('Nia Newhire');
    expect(rows[0]).toContain('First Rate on Record');
    expect(rows[1]).toContain('Valinda Cranfill');
    expect(rows[1]).toContain('Raise');
    expect(rows[1]).toContain('4,900.00');
    expect(rows[1]).toContain('5,133.33');
    expect(rows[1]).toContain('+4.76%');
    // The list's own lines stay the list's: nothing about gaps or the annualized base here.
    expect(screen.queryByTestId('comp-gaps')).toBeNull();
    expect(within(mainCard()).queryByRole('button', { name: /missing$/ })).toBeNull();
    expect(mainCard().querySelector('tfoot')).toBeNull();
    // A person the ledger has nothing for opens too: their pay, and a plain word that nothing is posted.
    const page = openPerson('Nia Newhire', 'GG-014');
    expect(page.textContent).toContain('Nothing on the ledger carries Nia in 2026.');
    expect(page.textContent).toContain('$22.00 per hour');
    expect(page.textContent).toContain('Annualized base $45,760.00 (x 2,080 hours)');
    fireEvent.click(within(page).getByRole('button', { name: 'Intacct Layout' }));
    expect(within(panel()).getByTestId('comp-pay-tenure').textContent).toContain('$22.00 per hour since 10/05/2026');
    expect(within(panel()).getByText(/Nothing on the ledger carries this person in these months/)).toBeTruthy();
    // Back on the list the view is the one that was left.
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(within(personPage()).getByRole('button', { name: 'Employee Compensation' }));
    expect(viewButton('Pay Changes').getAttribute('aria-pressed')).toBe('true');
  });

  it('Pay Changes with nothing in the days says so, and from when Nexus holds changes', async () => {
    api.getCompensationPay.mockResolvedValueOnce({ ...pay, people: [charmi] });
    render(<CompensationReport />);
    await screen.findByText('Charmi Desai');
    fireEvent.click(viewButton('Pay Changes'));
    expect(screen.getByTestId('comp-sentence').textContent).toBe('01/01/2026 - 12/31/2026. 0 pay changes took effect in these days.');
    expect(within(mainCard()).getByText('No pay change took effect in these days.')).toBeTruthy();
    expect(within(mainCard()).getByText(/From People > Pay & Benefits, newest first; Nexus holds pay changes from 02\/11\/2025 on\./)).toBeTruthy();
  });

  it('a failed pay read keeps the ledger\'s figures and offers Try Again', async () => {
    api.getCompensationPay.mockRejectedValueOnce(new Error('People is not answering'));
    render(<CompensationReport />);
    const row = (await screen.findByText('Valinda Cranfill')).closest('tr');
    expect(row.textContent).toContain('52,973.06');
    expect((await screen.findByRole('alert')).textContent).toContain('Pay and tenure could not be read from People: People is not answering');
    expect(screen.queryByText('Nia Newhire')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await screen.findByText('Nia Newhire');
    expect(rowOf('Valinda Cranfill').textContent).toContain('03/04/2019');
  });

  it('exports the pay columns with the ledger\'s: the ones on screen, and the ones picked under Columns', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    for (const name of ['Annualized Base', 'Last Pay Change', 'Burden %', 'Salaried / Hourly Payroll']) await showColumn(name);
    fireEvent.click(screen.getAllByRole('button', { name: /Export/ })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    const text = await csvOf();
    // Hired carries the tenure and Pay Today the unit, currency and day it took effect - one column on screen, several in the file.
    for (const head of ['Employee ID', 'Hire Date', 'Tenure (Months)', 'Current Rate', 'Rate Is', 'Rate Effective', 'Paid to Them', 'Company Paid on Top', 'All In', 'Annualized Base', 'Last Change %', 'Burden %']) expect(text).toContain(head);
    const valindaLine = text.split('\n').find((l) => l.includes('Valinda Cranfill'));
    for (const v of ['E-0084', '03/04/2019', '7 Years 8 Months', '92', '5133.33', 'per month', '07/01/2026', '61599.96', '233.33', '4.76', '52123.06', '52973.06', '5103.81', '58096.87', '9.63']) expect(valindaLine).toContain(v);
  });
});

describe('CompensationReport - Import Earlier Pay History (12/01/2026)', () => {
  const open = async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    fireEvent.click(viewButton('Pay Changes'));
    fireEvent.click(screen.getByRole('button', { name: 'Import Earlier Pay History' }));
    return within(screen.getByRole('dialog', { name: 'Import Earlier Pay History' }));
  };
  const choose = (p, text) => fireEvent.change(p.getByLabelText('Pay History File'), { target: { files: [new File([text], 'history.csv', { type: 'text/csv' })] } });
  const FILE = 'Employee ID,Employee,Effective Date,Pay Type,Rate\nE-0084,Valinda Cranfill,03/04/2019,Salary,4200\nE-0084,Valinda Cranfill,01/01/2023,Salary,4900\nE-0000,Nobody,01/01/2020,Hourly,20\n';
  const answer = (dryRun) => ({ dryRun, people: 1, ready: 2, refused: 1, imported: dryRun ? 0 : 2, rows: [
    { row: 1, employee: 'E-0084', name: 'Valinda Cranfill', effectiveDate: '2019-03-04', payType: 'salary', rate: 4200, ok: true, reason: '' },
    { row: 2, employee: 'E-0084', name: 'Valinda Cranfill', effectiveDate: '2023-01-01', payType: 'salary', rate: 4900, ok: true, reason: '' },
    { row: 3, employee: 'E-0000', name: '', effectiveDate: '2020-01-01', payType: 'hourly', rate: 20, ok: false, reason: 'Nobody in People has the employee ID or work email E-0000.' },
  ] });

  it('downloads the template, checks the chosen file without changing anything, and names each row it cannot take', async () => {
    api.importCompensationPayHistory.mockResolvedValueOnce(answer(true));
    const p = await open();
    fireEvent.click(p.getByRole('button', { name: 'Download Template' }));
    expect(downloadBlob.mock.calls[0][0]).toBe('Pay History Before Nexus - Template.csv');
    choose(p, FILE);
    await p.findByText(/2 rows are ready for 1 person/);
    expect(api.importCompensationPayHistory).toHaveBeenCalledWith([
      { employee: 'E-0084', effectiveDate: '03/04/2019', payType: 'Salary', rate: '4200' },
      { employee: 'E-0084', effectiveDate: '01/01/2023', payType: 'Salary', rate: '4900' },
      { employee: 'E-0000', effectiveDate: '01/01/2020', payType: 'Hourly', rate: '20' },
    ], true);
    expect(p.getByText(/1 row cannot be imported/)).toBeTruthy();
    const bad = within(p.getByRole('table', { name: 'Rows That Cannot Be Imported' })).getAllByRole('row')[1].textContent;
    expect(bad).toContain('4');   // the spreadsheet's row, under its heading
    expect(bad).toContain('Nobody in People has the employee ID or work email E-0000.');
    expect(p.getByText(/Nothing has been changed yet/)).toBeTruthy();
  });

  it('imports inside the hold - the dialog says Imported only once the server took the rows - then reads the pay again', async () => {
    api.importCompensationPayHistory.mockResolvedValueOnce(answer(true)).mockResolvedValueOnce(answer(false));
    const p = await open();
    choose(p, FILE);
    fireEvent.click(await p.findByRole('button', { name: 'Import 2 Entries' }));
    await p.findByText(/2 entries imported for 1 person\./);
    expect(dialog.confirm).toHaveBeenCalledWith(expect.stringContaining('Import 2 pay history entries for 1 person?'),
      expect.objectContaining({ hold: true, confirmText: 'Import', doneText: 'Imported', onConfirm: expect.any(Function) }));
    expect(api.importCompensationPayHistory).toHaveBeenLastCalledWith(expect.any(Array), false);
    expect(api.getCompensationPay).toHaveBeenCalledTimes(2);
  });

  it('a refusal from the server shows under the hold and nothing reads as imported (12/17/2026)', async () => {
    api.importCompensationPayHistory.mockResolvedValueOnce(answer(true)).mockRejectedValueOnce(new Error('A later rate is already on record for E-0084.'));
    let said = null;
    // The real dialog stays open with the reason when the action throws; the person then closes it.
    dialog.confirm.mockImplementationOnce(async (message, opts) => { said = await opts.onConfirm().then(() => '', (e) => e.message); return false; });
    const p = await open();
    choose(p, FILE);
    fireEvent.click(await p.findByRole('button', { name: 'Import 2 Entries' }));
    await waitFor(() => expect(said).toBe('A later rate is already on record for E-0084.'));
    expect(api.importCompensationPayHistory).toHaveBeenLastCalledWith(expect.any(Array), false);
    expect(p.queryByText(/entries imported/)).toBeNull();
    // The checked file is still there to try again, and the pay was not read again.
    expect(p.getByRole('button', { name: 'Import 2 Entries' })).toBeTruthy();
    expect(api.getCompensationPay).toHaveBeenCalledTimes(1);
  });

  it('a held-back confirm imports nothing, and a file with the wrong columns never reaches the server', async () => {
    dialog.confirm.mockResolvedValueOnce(false);
    api.importCompensationPayHistory.mockResolvedValueOnce(answer(true));
    const p = await open();
    choose(p, FILE);
    fireEvent.click(await p.findByRole('button', { name: 'Import 2 Entries' }));
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalled());
    expect(api.importCompensationPayHistory).toHaveBeenCalledTimes(1);
    choose(p, 'Name,Amount\nValinda,5');
    await p.findByText('The file has no Employee ID, Effective Date, Pay Type, Rate column. Start from the template.');
    expect(api.importCompensationPayHistory).toHaveBeenCalledTimes(1);
  });
});

describe('compensationExplain', () => {
  const addsUpAll = async (ex) => { const { addsUp } = await import('./explainModel'); ex.sections.forEach((sec) => expect(addsUp(sec), sec.key || sec.title).toBe(true)); };

  it('adds up: Burden above gross pay, the change in employer cost, and the annualized base per currency', async () => {
    const { burdenExplain, yoyExplain, annualBaseExplain, costPerHourExplain } = await import('./compensationExplain');
    const { addsUp } = await import('./explainModel');
    const { annualBaseTotals } = await import('./compensationModel');
    const b = burdenExplain(valinda, 'Valinda Cranfill', '2026', null);
    expect(addsUp(b.sections[0])).toBe(true);
    // 12/17/2026: what the company paid on top of gross pay - benefits, payroll taxes, workers' comp - and nothing else.
    expect(b.sections[0].rows.map((r) => r.amount)).toEqual([3249.75, 0, 1854.06]);
    expect(b.sections[0].total.amount).toBe(valinda.cur.onTop);
    expect(b.result.text).toBe('9.63%');
    const y = yoyExplain(valinda, 'Valinda Cranfill', '2026', '2025', null);
    expect(addsUp(y.sections[0])).toBe(true);
    expect(y.result.text).toBe('-4.25%');
    const rows = [{ ...valinda, pay: valindaPay }, { name: 'Nia Newhire', email: 'nia@x.com', pay: nia }, { name: 'Ravi', email: 'r@x.com', pay: { ...nia, currency: 'INR', annualBase: 600000 } }];
    const a = annualBaseExplain(rows, 2080);
    a.sections.forEach((sec) => expect(addsUp(sec)).toBe(true));
    expect(a.sections.map((sec) => sec.total.amount)).toEqual(annualBaseTotals(rows).map((t) => t.amount));
    const withHours = { ...valinda, regMin: 60 * 100, overtimeMin: 0, hoursIn: true, hourMonths: 12, rangeMonths: 12, rangeFrom: '2026-01' };
    expect(costPerHourExplain(withHours, 'Valinda Cranfill', '2026', null).result.text).toBe('580.97');
  });

  it('take-home adds up from the payroll journal: gross, less her own deductions, less the taxes withheld (12/17/2026)', async () => {
    const { netPayExplain } = await import('./compensationExplain');
    // 4,000.00 of gross; 300.00 of health and 200.00 of 401(k) of her own; 700.00 of taxes withheld: 2,800.00 home.
    const cur = totals({ payroll: 4000, pjGross: 4000, dedHealth: -300, ded401k: -200, fedWh: -400, medicareWh: -58, socsecWh: -248, sdi: 6, stateWh: 0 });
    const r = { code: 'E-1', name: 'Tia Tied', cur, prior: totals() };
    const opened = [];
    const go = { lines: (key, period) => opened.push(['lines', key, period]), gross: (period) => opened.push(['gross', period]) };
    const ex = netPayExplain(r, 'Tia Tied', 'Year Ending 12/31/2026', go);
    await addsUpAll(ex);
    expect(ex.result).toEqual(expect.objectContaining({ amount: 2800 }));
    expect(cur.netPay).toBe(2800);
    const [gross, ded, wh] = ex.sections;
    expect(gross.rows.map((x) => x.amount)).toEqual([4000]);
    // Only the deductions that came out are listed; the five withholdings always are.
    expect(ded.rows.map((x) => x.amount)).toEqual([-300, -200]);
    expect(ded.total.amount).toBe(cur.totalDeductions);
    expect(wh.rows).toHaveLength(5);
    expect(wh.total.amount).toBe(cur.totalWithheld);
    expect(ex.sections).toHaveLength(3);
    // The three section totals are the figure.
    expect(Math.round((gross.rows[0].amount + ded.total.amount + wh.total.amount) * 100) / 100).toBe(2800);
    // Gross opens the payroll journal's own lines; a deduction its ledger lines.
    gross.rows[0].open.run();
    ded.rows[0].open.run();
    expect(opened).toEqual([['gross', 'cur'], ['lines', 'dedHealth', 'cur']]);
    // Something else on the paycheck (a reimbursement paid through payroll) gets a section of its own.
    const other = netPayExplain({ ...r, cur: totals({ payroll: 4000, pjGross: 4000, fedWh: -400, paycheckOther: 150 }) }, 'Tia Tied', '2026', go);
    await addsUpAll(other);
    expect(other.sections).toHaveLength(4);
    expect(other.result.amount).toBe(3750);
    // The prior column reads the prior figures.
    const before = netPayExplain({ ...r, prior: totals({ payroll: 3000, pjGross: 3000, fedWh: -300 }) }, 'Tia Tied', 'Year Ending 12/31/2025', go, 'prior');
    expect(before.result.amount).toBe(2700);
  });

  it('take-home is Not known when the payroll journal carried nothing, and says when payroll credited something else', async () => {
    const { netPayExplain } = await import('./compensationExplain');
    const unread = netPayExplain({ code: 'E-2', name: 'Nora Unread', cur: totals({ payroll: 3000 }), prior: totals() }, 'Nora Unread', '2026', null);
    expect(unread.result).toEqual(expect.objectContaining({ text: 'Not known' }));
    expect(unread.result.amount).toBeUndefined();
    expect((unread.notes || []).join(' ')).toMatch(/payroll journal/i);
    // 2,800.00 worked out against 2,600.00 credited to Payroll Liability: the gap is named, never folded in.
    const off = netPayExplain({ code: 'E-3', name: 'Otto Off', cur: totals({ payroll: 4000, pjGross: 4000, dedHealth: -500, fedWh: -700, netPayBooked: 2600 }), prior: totals() }, 'Otto Off', '2026', null);
    expect(off.result.amount).toBe(2800);
    expect((off.notes || []).join(' ')).toMatch(/Payroll Liability/);
    const tied = netPayExplain({ code: 'E-1', name: 'Tia Tied', cur: totals({ payroll: 4000, pjGross: 4000, fedWh: -700 }), prior: totals() }, 'Tia Tied', '2026', null);
    expect((tied.notes || []).join(' ')).not.toMatch(/Payroll Liability/);
  });

  it('the change against before sets both periods side by side, each the three parts of All In (12/17/2026)', async () => {
    const { vsPriorExplain } = await import('./compensationExplain');
    const { vsPrior } = await import('./compensationModel');
    const opened = [];
    const go = { lines: (key, period) => opened.push([key, period]) };
    const ex = vsPriorExplain(valinda, 'Valinda Cranfill', 'Year Ending 12/31/2026', 'Year Ending 12/31/2025', go);
    await addsUpAll(ex);
    const [cur, prior] = ex.sections;
    expect(cur.rows.map((x) => x.amount)).toEqual([52973.06, 5103.81, 20]);
    expect(cur.total.amount).toBe(58096.87);
    expect(prior.rows.map((x) => x.amount)).toEqual([60676.84, 0, 0]);
    expect(prior.total.amount).toBe(60676.84);
    expect(ex.result.text).toBe(vsPrior(valinda).text);
    expect(ex.result.text).toBe('-4%');
    // Each part opens its own period's lines.
    cur.rows[1].open.run();
    prior.rows[0].open.run();
    expect(opened).toEqual([['onTop', 'cur'], ['paid', 'prior']]);
    // Nothing before: no percent is made up.
    const fresh = vsPriorExplain({ ...valinda, prior: totals() }, 'Valinda Cranfill', '2026', '2025', go);
    await addsUpAll(fresh);
    expect(fresh.result.text).toBe('Nothing Then');
  });
});
