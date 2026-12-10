import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Employee Compensation, 12/01/2026 (Neil: "pull in employee rate history and
// tenure with the company as well as current salary or pay details / make it
// robust and effective and helpful"): hire date, tenure, the pay in force and
// the last change beside the ledger's figures; the person's report opening
// with their pay history; Pay Changes; the worked-out columns; a row for a
// person the ledger has nothing for; and plain lines for what is missing.

const lines = (o = {}) => ({ bonus: 0, payroll: 0, overtime: 0, totalPayroll: 0, k401: 0, health: 0, otherBenefits: 0, totalBenefits: 0, futa: 0, medicare: 0, socsec: 0, suta: 0, ett: 0, otherTaxes: 0,
  totalTaxes: 0, workersComp: 0, totalEmployer: 0, dedHealth: 0, ded401k: 0, dedOther: 0, totalDeductions: 0, fedWh: 0, medicareWh: 0, socsecWh: 0, sdi: 0, stateWh: 0, totalWithheld: 0, netPay: 0, ...o });
const valinda = {
  code: 'E-0084', name: 'Valinda Cranfill', email: 'valinda@x.com', company: 'c1', companyName: 'Oversite Management, Inc', department: 'Operations', title: 'Area Manager III', inPeople: true, hasRate: false, active: true,
  cur: lines({ bonus: 850, payroll: 52123.06, totalPayroll: 52973.06, health: 3249.75, totalBenefits: 3249.75, otherBenefits: 20, workersComp: 1854.06, totalEmployer: 58096.87, netPay: 52973.06 }),
  prior: lines({ bonus: 3500, payroll: 57176.84, totalPayroll: 60676.84, totalEmployer: 60676.84, netPay: 60676.84 }),
  accounts: { cur: { bonus: [{ account: '61908', title: 'Bonus', side: '', amount: 850 }] }, prior: {} }, workersComp: { cur: [], prior: [] },
};
// Intacct's E-0047 names Nishita; People has that code on Charmi (11/05/2026): no pay may show on this row.
const wrongCode = { ...valinda, code: 'E-0047', name: 'Nishita Shah', email: '', nameMismatch: 'Charmi Desai', cur: lines({ payroll: 7700, totalPayroll: 7700, totalEmployer: 7700, netPay: 7700 }), prior: lines(), accounts: { cur: {}, prior: {} } };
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
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true) } }));

import CompensationReport from './CompensationReport';
import { downloadBlob } from './reportModel';
import { api } from '../../api';
import { dialog } from '../../ui/dialog';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => { vi.clearAllMocks(); resetAccountingPrefs(); try { localStorage.clear(); sessionStorage.clear(); } catch { /* private mode */ } });
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

const mainCard = () => screen.getByRole('heading', { name: 'Compensation' }).closest('.acct-stack-card');
const panel = () => screen.getByTestId('acct-side-panel');
const rowOf = (name) => screen.getByText(name).closest('tr');
const csvOf = async () => {
  await waitFor(() => expect(downloadBlob).toHaveBeenCalled());
  const file = downloadBlob.mock.calls[downloadBlob.mock.calls.length - 1][1];
  return new Promise((done) => { const fr = new FileReader(); fr.onload = () => done(String(fr.result)); fr.readAsText(file); });
};

describe('CompensationReport - pay and tenure (12/01/2026)', () => {
  it('shows hire date, tenure, the pay in force, its Annualized Base and the last change beside the ledger\'s figures', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Valinda Cranfill')).closest('tr');
    await waitFor(() => expect(row.textContent).toContain('03/04/2019'));
    expect(row.textContent).toContain('7 Years 8 Months');
    expect(row.textContent).toContain('5,133.33');
    expect(row.textContent).toContain('per month');
    expect(row.textContent).toContain('61,599.96');
    expect(row.textContent).toContain('07/01/2026');
    expect(row.textContent).toContain('+$233.33 (+4.76%)');
    // The ledger's figures are still the ledger's.
    expect(row.textContent).toContain('52,123.06');
    for (const name of ['Hire Date', 'Tenure', 'Current Rate', 'Annualized Base', 'Last Pay Change']) expect(within(mainCard()).getByRole('columnheader', { name })).toBeTruthy();
  });

  it('works out Burden % and Change From Prior Year % from the row; each opens how, never ledger lines of its own (12/10)', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Valinda Cranfill')).closest('tr');
    // (58,096.87 - 52,973.06) / 52,973.06 and 58,096.87 against 60,676.84.
    expect(within(row).getByText('9.67%')).toBeTruthy();
    expect(within(row).getByText('-4.25%')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: /^Burden % for Valinda Cranfill/ }));
    const ex = await screen.findByTestId('acct-explain');
    expect(within(ex).getByTestId('acct-explain-result').textContent).toContain('9.67%');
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
    expect(row.textContent).toContain('Nothing on the ledger in these months');
    expect(row.textContent).toContain('10/05/2026');
    expect(row.textContent).toContain('45,760.00');
    expect(within(mainCard()).getByText(/4 employees · 2 with nothing on the ledger/)).toBeTruthy();
  });

  it('never puts pay on a ledger row whose People code names somebody else', async () => {
    render(<CompensationReport />);
    const row = (await screen.findByText('Nishita Shah')).closest('tr');
    await screen.findByText('Nia Newhire');
    expect(row.textContent).toContain('7,700.00');
    expect(row.textContent).not.toContain('9,999.00');
    expect(row.textContent).not.toContain('06/01/2015');
    // Charmi has her own row instead: nothing on the ledger carries her.
    expect(rowOf('Charmi Desai').textContent).toContain('9,999.00');
  });

  it('adds the Annualized Base up in one quiet line and names what is missing', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    expect(screen.getByTestId('comp-base-line').textContent).toContain('$227,347.96 for 3 people');
    const gaps = within(screen.getByTestId('comp-gaps')).getAllByRole('listitem').map((li) => li.textContent);
    expect(gaps).toEqual([
      'No start date in People, so no tenure, for Sam Nodate.',
      "No workers' comp rate is set for any of the 2 people paid, so Workers' Comp and Total Employer Expenses leave it out for them.",
    ]);
  });

  it('a name opens the report with Pay and Tenure and the whole pay history above Intacct\'s layout', async () => {
    render(<CompensationReport />);
    fireEvent.click(await screen.findByTitle("Open Valinda Cranfill's compensation report"));
    const block = within(panel()).getByTestId('comp-pay-tenure');
    await waitFor(() => expect(block.textContent).toContain('03/04/2019'));
    expect(block.textContent).toContain('7 Years 8 Months');
    expect(block.textContent).toContain('$5,133.33 per month since 07/01/2026');
    expect(block.textContent).toContain('$61,599.96 (the monthly salary x 12)');
    expect(block.textContent).toContain('+$233.33 (+4.76%) on 07/01/2026 - 5 months ago');
    const history = within(block).getByRole('table', { name: 'Pay History' });
    const bodyRows = within(history).getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(bodyRows[0]).toContain('07/01/2026');
    expect(bodyRows[0]).toContain('Charmi Desai');
    expect(bodyRows[1]).toContain('Since always');
    expect(bodyRows[1]).toContain('$4,900.00');
    expect(block.textContent).toContain('the earliest took effect 02/11/2025');
    // Intacct's layout is still below it.
    expect(within(panel()).getByRole('table', { name: /Employee Compensation Report - Valinda Cranfill/ })).toBeTruthy();
  });

  it('Pay Changes lists what took effect in the months asked and opens the person\'s report', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    fireEvent.click(within(screen.getByRole('group', { name: 'View' })).getByRole('button', { name: 'Pay Changes' }));
    expect(within(mainCard()).getByText(/2 pay changes took effect in these months/)).toBeTruthy();
    const rows = within(mainCard()).getAllByRole('row').filter((r) => r.querySelector('td') && /Newhire|Cranfill/.test(r.textContent)).map((r) => r.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('Nia Newhire');
    expect(rows[0]).toContain('First Rate on Record');
    expect(rows[1]).toContain('Valinda Cranfill');
    expect(rows[1]).toContain('Raise');
    expect(rows[1]).toContain('4,900.00');
    expect(rows[1]).toContain('5,133.33');
    expect(rows[1]).toContain('+4.76%');
    expect(screen.queryByTestId('comp-gaps')).toBeNull();
    fireEvent.click(within(mainCard()).getByTitle("Open Nia Newhire's compensation report"));
    expect(within(panel()).getByTestId('comp-pay-tenure').textContent).toContain('$22.00 per hour since 10/05/2026');
    expect(within(panel()).getByText(/Nothing on the ledger carries this person in these months/)).toBeTruthy();
  });

  it('Pay Changes with nothing in the months says so, and from when Nexus holds changes', async () => {
    api.getCompensationPay.mockResolvedValueOnce({ ...pay, people: [charmi] });
    render(<CompensationReport />);
    await screen.findByText('Charmi Desai');
    fireEvent.click(within(screen.getByRole('group', { name: 'View' })).getByRole('button', { name: 'Pay Changes' }));
    expect(within(mainCard()).getByText(/No pay change took effect in these months\. Nexus holds pay changes from 02\/11\/2025 on\./)).toBeTruthy();
  });

  it('a failed pay read keeps the ledger\'s figures and offers Try Again', async () => {
    api.getCompensationPay.mockRejectedValueOnce(new Error('People is not answering'));
    render(<CompensationReport />);
    const row = (await screen.findByText('Valinda Cranfill')).closest('tr');
    expect(row.textContent).toContain('52,123.06');
    expect((await screen.findByRole('alert')).textContent).toContain('Pay and tenure could not be read from People: People is not answering');
    expect(screen.queryByText('Nia Newhire')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await screen.findByText('Nia Newhire');
    expect(rowOf('Valinda Cranfill').textContent).toContain('03/04/2019');
  });

  it('exports the pay columns with the ledger\'s', async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    fireEvent.click(screen.getAllByRole('button', { name: /Export/ })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    const text = await csvOf();
    for (const head of ['Hire Date', 'Tenure (Months)', 'Current Rate', 'Rate Is', 'Rate Effective', 'Annualized Base', 'Last Change %', 'Burden %']) expect(text).toContain(head);
    const valindaLine = text.split('\n').find((l) => l.includes('Valinda Cranfill'));
    for (const v of ['03/04/2019', '7 Years 8 Months', '92', '5133.33', 'per month', '07/01/2026', '61599.96', '233.33', '4.76', '52123.06']) expect(valindaLine).toContain(v);
  });
});

describe('CompensationReport - Import Earlier Pay History (12/01/2026)', () => {
  const open = async () => {
    render(<CompensationReport />);
    await screen.findByText('Nia Newhire');
    fireEvent.click(within(screen.getByRole('group', { name: 'View' })).getByRole('button', { name: 'Pay Changes' }));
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

  it('imports only after the hold, then reads the pay again', async () => {
    api.importCompensationPayHistory.mockResolvedValueOnce(answer(true)).mockResolvedValueOnce(answer(false));
    const p = await open();
    choose(p, FILE);
    fireEvent.click(await p.findByRole('button', { name: 'Import 2 Entries' }));
    await p.findByText(/2 entries imported for 1 person\./);
    expect(dialog.confirm).toHaveBeenCalledWith(expect.stringContaining('Import 2 pay history entries for 1 person?'), expect.objectContaining({ hold: true }));
    expect(api.importCompensationPayHistory).toHaveBeenLastCalledWith(expect.any(Array), false);
    expect(api.getCompensationPay).toHaveBeenCalledTimes(2);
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
  it('adds up: Burden above gross pay, the change in employer cost, and the annualized base per currency', async () => {
    const { burdenExplain, yoyExplain, annualBaseExplain, costPerHourExplain } = await import('./compensationExplain');
    const { addsUp } = await import('./explainModel');
    const { annualBaseTotals } = await import('./compensationModel');
    const b = burdenExplain(valinda, 'Valinda Cranfill', '2026', null);
    expect(addsUp(b.sections[0])).toBe(true);
    expect(b.result.text).toBe('9.67%');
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
});
