import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Employee Compensation, one person on a page of their own (Neil, 12/17/2026:
// "see an individual employee in a very clear manner. Maybe a table is not the
// best way once we select the employee or contractor ... I want everything as
// it relates to our relationship financially to be shown ... analyze and
// calculate how much of a bonus we want to give and what they've earned to
// date as well as what may have been spent on their behalf or in support of
// them"). Opened from the list, through the list - so the page and the list
// are one screen with one period, one draft and one set of figures. Everyone
// here is made up.

const entry = (effectiveDate, rate, o = {}) => ({ effectiveDate, payType: 'hourly', rate, currency: 'USD', changedBy: '', changedAt: '', previous: null, change: null, pct: null, ...o });
const who = (o) => ({ company: 'c1', companyName: 'Greens Storage', employmentType: 'full_time', active: true, internal: true, upcoming: null, lastChange: null, monthsSinceChange: null, ...o });

// An hourly employee: 50,000.00 of gross pay (4,000.00 of it a bonus), 4,000.00 of payroll taxes and
// 6,480.00 of health on top, 6,575.00 spent in support - 67,055.00 all in. Payroll taxes run 8 cents on the dollar.
const jordan = {
  code: 'E-0112', name: 'Jordan Avery', email: 'jordan@x.com', company: 'c1', companyName: 'Greens Storage', department: 'Operations', title: 'Site Manager', inPeople: true, hasRate: true, active: true,
  cur: totals({ payroll: 46000, bonus: 4000, socsec: 4000, health: 6480, support: 6575, dedHealth: -1200, fedWh: -6000, pjGross: 50000 }),
  prior: totals({ payroll: 44000, bonus: 3815.12, socsec: 3800, health: 6000, support: 6000, pjGross: 47815.12 }),
  accounts: {
    cur: { bonus: [acct('61908', 'Bonus', 4000)], payroll: [acct('61905', 'Hourly', 46000)], socsec: [acct('62103', 'Social Security', 4000)], health: [acct('61903', 'Health Insurance', 6480, '', 'd')],
      dedHealth: [acct('61903', 'Health Insurance', -1200, '', 'c')], fedWh: [acct('23801', 'Federal Withholding', -6000)],
      otherBenefits: [acct('63203', 'Fuel', 4870, 'support'), acct('61802', 'Admin Application (DS)', 1705, 'support')] },
    prior: { bonus: [acct('61908', 'Bonus', 3815.12)], payroll: [acct('61905', 'Hourly', 44000)], socsec: [acct('62103', 'Social Security', 3800)], health: [acct('61903', 'Health Insurance', 6000, '', 'd')],
      otherBenefits: [acct('63203', 'Fuel', 6000, 'support')] },
  },
  workersComp: { cur: [], prior: [] },
};
const maya = { ...jordan, code: 'E-0098', name: 'Maya Castillo', email: 'maya@x.com', title: 'Assistant Manager',
  cur: totals({ payroll: 30000, bonus: 2500, socsec: 2600, pjGross: 32500 }), prior: totals({ payroll: 29000, pjGross: 29000 }),
  accounts: { cur: { bonus: [acct('61908', 'Bonus', 2500)], payroll: [acct('61905', 'Hourly', 30000)] }, prior: {} } };
const rosa = { ...maya, code: 'E-0131', name: 'Rosa Lind', email: 'rosa@x.com', cur: totals({ payroll: 28000, socsec: 2240, pjGross: 28000 }), prior: totals(),
  accounts: { cur: { payroll: [acct('61905', 'Hourly', 28000)] }, prior: {} } };
// A contractor: fees booked two ways (to their own vendor record and through a staffing vendor) and an app paid for their work. No payroll.
const casey = {
  code: 'C-900', name: 'Casey Contract', email: 'casey@x.com', company: 'c1', companyName: 'Greens Storage', department: 'Accounting', title: 'Bookkeeper', inPeople: true, hasRate: true, active: true,
  cur: totals({ fees: 38400, support: 360 }), prior: totals({ fees: 30000 }),
  accounts: { cur: { otherBenefits: [acct('61107', 'Professional Services - Bookkeeping', 30000, 'fees'), acct('61108', 'Professional Services - General', 8400, 'fees'), acct('61802', 'Admin Application (DS)', 360, 'support')] },
    prior: { otherBenefits: [acct('61107', 'Professional Services - Bookkeeping', 30000, 'fees')] } },
  workersComp: { cur: [], prior: [] },
};
// This year so far, against the same days of last year - what the server sends while a year is still running.
const report = { from: '2026-01-01', to: '2026-12-31', through: '2026-12-17', months: ['2026-01'], prior: { from: '2025-01-01', to: '2025-12-31', through: '2025-12-17' }, people: [jordan, maya, rosa, casey], notInPeople: 0, paycheckRead: true };
// All of last year, for what the bonuses are set against.
const lastYear = { from: '2025-01-01', to: '2025-12-31', months: [], prior: { from: '2024-01-01', to: '2024-12-31' }, notInPeople: 0,
  people: [{ ...jordan, cur: totals({ payroll: 45000, bonus: 5000 }), prior: totals() }] };
const raise = entry('2026-07-01', 27.5, { previous: 26, change: 1.5, pct: 5.77, changedBy: 'Dana Reyes', changedAt: '2026-06-20T10:00:00' });
const pay = { asOf: '2026-12-17', annualHours: 2080, historyFrom: '2025-02-11', gaps: { noStartDate: [], noRate: [] }, people: [
  who({ email: 'jordan@x.com', code: 'E-0112', name: 'Jordan Avery', department: 'Operations', title: 'Site Manager', startDate: '2022-03-14', tenureMonths: 57, payType: 'hourly', rate: 27.5, currency: 'USD',
    rateEffective: '2026-07-01', annualBase: 57200, lastChange: raise, monthsSinceChange: 5, history: [raise, entry('2025-07-01', 26), entry('2022-03-14', 22)] }),
  who({ email: 'maya@x.com', code: 'E-0098', name: 'Maya Castillo', department: 'Operations', title: 'Assistant Manager', startDate: '2023-06-01', tenureMonths: 42, payType: 'hourly', rate: 24, currency: 'USD', annualBase: 49920, history: [entry('2023-06-01', 24)] }),
  who({ email: 'rosa@x.com', code: 'E-0131', name: 'Rosa Lind', department: 'Operations', title: 'Assistant Manager', startDate: '2026-01-05', tenureMonths: 11, payType: 'hourly', rate: 21, currency: 'USD', annualBase: 43680, history: [entry('2026-01-05', 21)] }),
  who({ email: 'casey@x.com', code: 'C-900', name: 'Casey Contract', department: 'Accounting', title: 'Bookkeeper', employmentType: 'contractor', startDate: '2024-10-01', tenureMonths: 26, payType: 'hourly', rate: 40, currency: 'USD', annualBase: 83200, history: [entry('2024-10-01', 40)] }),
] };
// Time Clock has Jordan's hours for all twelve months, so cost per hour worked may be given.
const hours = { people: [{ employeeId: 'E-0112', name: 'Jordan Avery', months: 12, regMin: 120000, otMin: 0, dtMin: 0, sickMin: 0, vacationMin: 0, payType: 'hourly', rate: 27.5 }] };

// What GET /accounting/compensation/person answers for Jordan: every year, the period's months, the vendors and what is open.
const year = (key, o, accounts) => ({ key, values: totals(o), accounts, workersComp: [] });
const fuel = (n) => [acct('63203', 'Fuel', n, 'support')];
const jordanData = {
  code: 'E-0112', name: 'Jordan Avery', hasRate: true, today: '2026-12-17', from: '2026-01-01', to: '2026-12-31', through: '2026-12-17',
  years: [
    year('2022', { payroll: 34000, bonus: 2000, socsec: 2880, support: 4000 }, { bonus: [acct('61908', 'Bonus', 2000)], payroll: [acct('61905', 'Hourly', 34000)], socsec: [acct('62103', 'Social Security', 2880)], otherBenefits: fuel(4000) }),
    year('2023', { payroll: 46000, bonus: 3000, socsec: 3920, support: 5000 }, { bonus: [acct('61908', 'Bonus', 3000)], payroll: [acct('61905', 'Hourly', 46000)], socsec: [acct('62103', 'Social Security', 3920)], otherBenefits: fuel(5000) }),
    year('2024', { payroll: 47000, bonus: 3000, socsec: 4000, support: 5000 }, { bonus: [acct('61908', 'Bonus', 3000)], payroll: [acct('61905', 'Hourly', 47000)], socsec: [acct('62103', 'Social Security', 4000)], otherBenefits: fuel(5000) }),
    year('2025', { payroll: 45000, bonus: 5000, socsec: 4000, health: 6000, support: 6200 }, { bonus: [acct('61908', 'Bonus', 5000)], payroll: [acct('61905', 'Hourly', 45000)] }),
    { key: '2026', values: jordan.cur, accounts: jordan.accounts.cur, workersComp: [] },
  ],
  months: [
    { key: '2026-01', values: totals({ payroll: 4000, health: 540, support: 460 }), accounts: { payroll: [acct('61905', 'Hourly', 4000)], health: [acct('61903', 'Health Insurance', 540, '', 'd')], otherBenefits: fuel(460) } },
    { key: '2026-03', values: totals({ payroll: 4000 }), accounts: { payroll: [acct('61905', 'Hourly', 4000)] } },
    { key: '2026-06', values: totals({ payroll: 4000, bonus: 4000, socsec: 640, health: 540, support: 820 }), accounts: { payroll: [acct('61905', 'Hourly', 4000)], bonus: [acct('61908', 'Bonus', 4000)] } },
    { key: '2026-12', values: totals({ payroll: 2000 }), accounts: { payroll: [acct('61905', 'Hourly', 2000)] } },
  ],
  vendors: [{ vendor: 'V-1', name: 'Shell', part: 'support', amount: 4870, accounts: [{ account: '63203', title: 'Fuel', amount: 4870 }] }],
  openWith: {
    bonuses: [{ date: '2026-06-26', amount: 4000, description: 'Peak season at the lot', by: 'Dana Reyes' }],
    advances: [{ amount: 1000, currency: 'USD', paidOn: '2026-02-01', repaid: 400, balance: 600 }],
    leave: { vacation: 40 },
    reimbursements: [{ item: 'Parking', amount: 42.5, currency: 'USD' }],
    equipment: [{ name: 'Laptop', value: 1200 }, { name: 'Gate Remote', value: 0 }],
  },
  failed: [],
};
const caseyData = {
  code: 'C-900', name: 'Casey Contract', hasRate: true, today: '2026-12-17', from: '2026-01-01', to: '2026-12-31', through: '2026-12-17',
  years: [{ key: '2025', values: totals({ fees: 30000 }), accounts: { otherBenefits: [acct('61107', 'Professional Services - Bookkeeping', 30000, 'fees')] }, workersComp: [] },
    { key: '2026', values: casey.cur, accounts: casey.accounts.cur, workersComp: [] }],
  months: [],
  // Fees booked to Casey's own vendor record say nothing; the staffing vendor is named.
  vendors: [{ vendor: 'V-7', name: 'CASEY CONTRACT', part: 'fees', amount: 30000, accounts: [{ account: '61107', title: 'Professional Services - Bookkeeping', amount: 30000 }] },
    { vendor: 'V-8', name: 'Acme Staffing', part: 'fees', amount: 8400, accounts: [{ account: '61108', title: 'Professional Services - General', amount: 8400 }] }],
  openWith: { bonuses: [], advances: [], leave: null, reimbursements: [], equipment: [] },
  failed: [],
};
const noLines = { lines: [], total: 0, truncated: false };

vi.mock('../../api', () => ({
  api: {
    getCompensationReport: vi.fn(),
    getCompensationPeople: vi.fn(),
    getCompensationLines: vi.fn(),
    getCompensationPay: vi.fn(),
    getCompensationPerson: vi.fn(),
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
vi.mock('./drill', async (importOriginal) => ({ ...(await importOriginal()), requestReportDrill: vi.fn(), parkDrillReturn: vi.fn(), takeDrillReturn: vi.fn(() => null) }));
vi.mock('./reportModel', async (importOriginal) => ({ ...(await importOriginal()), downloadBlob: vi.fn() }));
vi.mock('../../lib/personNav', () => ({ openPersonProfile: vi.fn() }));

import CompensationReport from './CompensationReport';
import { api } from '../../api';
import { parkDrillReturn, takeDrillReturn } from './drill';
import { openPersonProfile } from '../../lib/personNav';
import { resetAccountingPrefs } from './prefs';
import { acct, totals } from './compensationTestKit';

// The sample is 2026's, and "this year" is read off the clock: on 01/01/2027
// these went red by themselves. Only the date is pinned, never the timers.
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date(2026, 11, 15, 12));

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountingPrefs();
  try { localStorage.clear(); sessionStorage.clear(); } catch { /* private mode */ }
  api.getCompensationReport.mockImplementation(async (from) => (from === '2025-01' ? lastYear : report));
  api.getCompensationPeople.mockImplementation(async () => hours);
  api.getCompensationLines.mockImplementation(async () => noLines);
  api.getCompensationPay.mockImplementation(async () => pay);
  api.getCompensationPerson.mockImplementation(async (code) => (code === 'C-900' ? caseyData : jordanData));
});
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

const page = () => screen.getByTestId('compensation-person');
const panel = () => screen.getByTestId('acct-side-panel');
const section = (name) => within(page()).getByRole('region', { name });
const viewButton = (name) => within(screen.getByRole('group', { name: 'View' })).getByRole('button', { name });
const lastLines = () => api.getCompensationLines.mock.calls[api.getCompensationLines.mock.calls.length - 1][0];
const noWrites = () => Object.entries(api).filter(([k]) => !k.startsWith('get')).forEach(([k, fn]) => expect(fn, k).not.toHaveBeenCalled());
/** The list, then one person's page with the years read. */
const open = async (name = 'Jordan Avery', code = 'E-0112') => {
  const view = render(<CompensationReport />);
  fireEvent.click(await screen.findByTitle(`Open ${name} - everything between the company and them (${code})`));
  await within(section('Year by Year')).findByRole('table');
  return view;
};

describe('CompensationPerson - the page', () => {
  it('opens on one sentence: what the person has cost, its three parts, and the same since they started', async () => {
    await open();
    // The list steps aside; the person's own read is asked for the months the list was showing.
    expect(screen.queryByTestId('compensation-stack')).toBeNull();
    expect(api.getCompensationPerson).toHaveBeenCalledWith('E-0112', '2026-01', '2026-12');
    expect(within(page()).getByRole('heading', { name: 'Jordan Avery' })).toBeTruthy();
    expect(page().textContent).toContain('Site Manager · Operations · Greens Storage · Employee, paid hourly');
    expect(page().textContent).toContain('Hired 03/14/2022, 4 years 9 months with us');
    expect(page().textContent).toContain('Jordan has cost the company $67,055 so far in 2026, 5% more than the same days of 2025.');
    // The three parts, as a thin bar (words for a screen reader) and a legend whose amounts open their lines.
    expect(within(page()).getByRole('img', { name: 'Paid to Jordan 75%, company paid on top 16%, spent in support 10%' })).toBeTruthy();
    expect(within(page()).getByRole('button', { name: 'Paid to Jordan: 50,000.00 - open the ledger lines' })).toBeTruthy();
    expect(within(page()).getByRole('button', { name: 'Company paid on top: 10,480.00 - open the ledger lines' })).toBeTruthy();
    expect(within(page()).getByRole('button', { name: 'Spent in support: 6,575.00 - open the ledger lines' })).toBeTruthy();
    // Every year on the ledger: 235,000.00 paid, 17,000.00 of it bonuses, 293,055.00 all in.
    expect(page().textContent).toContain('Since 03/14/2022: $235,000 paid to Jordan, $17,000 of it in bonuses, and $293,055 all in.');
    // The parts of the page, top to bottom.
    expect(within(page()).getAllByRole('region').map((s) => s.getAttribute('aria-label'))).toEqual(['Bonus', 'Year by Year', 'Line by Line', 'Month by Month', 'Open With Jordan']);
    noWrites();
  });

  it('Pay Today is the pay setup in People, read here: the rate, a year of it, the last change, the hours, and the way into People', async () => {
    await open();
    expect(within(page()).getByRole('heading', { name: 'Pay Today' })).toBeTruthy();
    expect(page().textContent).toContain('$27.50 per hour');
    expect(page().textContent).toContain('Annualized base $57,200.00 (x 2,080 hours)');
    expect(page().textContent).toContain('Last change +$1.50 (+5.77%) on 07/01/2026');
    // 2,000 hours on Time Clock; 67,055.00 over them is worked out, so it opens how.
    await waitFor(() => expect(page().textContent).toContain('2,000:00 hours worked so far in 2026, $33.53 an hour worked'));
    fireEvent.click(within(page()).getByRole('button', { name: /^Cost per hour worked/ }));
    expect(within(await screen.findByTestId('acct-explain')).getByTestId('acct-explain-result').textContent).toContain('33.53');
    // Pay History is one link; People stays HR's, one click away.
    fireEvent.click(within(page()).getByRole('button', { name: 'Pay History (3)' }));
    expect(within(panel()).getByRole('heading', { name: 'Jordan Avery - Pay History' })).toBeTruthy();
    expect(within(within(panel()).getByRole('table', { name: 'Pay History' })).getAllByRole('row')).toHaveLength(4);
    fireEvent.click(within(page()).getByRole('button', { name: 'Open Jordan in People' }));
    expect(openPersonProfile).toHaveBeenCalledWith('jordan@x.com');
  });

  it('Year by Year reads the person\'s own years; an amount opens that year\'s lines and a year shows that year on the page', async () => {
    await open();
    const table = within(section('Year by Year')).getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Year', 'Rate at Year End', 'Paid to Jordan', 'Of Which Bonuses', 'Company Paid on Top', 'Spent in Support', 'All In']);
    const rows = within(table).getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(rows.map((t) => t.match(/^(\d{4}(?:, From \d\d\/\d\d| So Far)?|Since Hire)/)?.[0])).toEqual(['2022, From 03/14', '2023', '2024', '2025', '2026 So Far', 'Since Hire']);
    // The rate in force at each year's end, from People's history.
    expect(rows[0]).toContain('$22.00 per hour');
    expect(rows[3]).toContain('$26.00 per hour');
    expect(rows[4]).toContain('$27.50 per hour');
    // 2024: 50,000.00 paid, 3,000.00 of it a bonus, 4,000.00 on top, 5,000.00 in support.
    for (const t of ['50,000.00', '3,000.00', '4,000.00', '5,000.00', '59,000.00']) expect(rows[2]).toContain(t);
    expect(rows[5]).toContain('235,000.00');
    expect(rows[5]).toContain('17,000.00');
    expect(rows[5]).toContain('293,055.00');
    // An amount opens ITS year's lines - the year's own dates and accounts, not the period on screen.
    fireEvent.click(within(table).getByRole('button', { name: 'All In, 2024: 59,000.00 - open the ledger lines' }));
    await waitFor(() => expect(api.getCompensationLines).toHaveBeenCalled());
    expect(lastLines()).toEqual({ from: '2024-01-01', to: '2024-12-31', employees: ['E-0112'], accounts: expect.any(Array) });
    expect([...lastLines().accounts].sort()).toEqual(['61905', '61908', '62103', '63203']);
    expect(within(panel()).getByRole('heading', { name: 'All In, 2024' })).toBeTruthy();
    expect(panel().textContent).toContain('Year Ending 12/31/2024');
    // The year still running is read through the day the ledger was read to.
    fireEvent.click(within(table).getByRole('button', { name: 'Bonuses, 2026 So Far: 4,000.00 - open the ledger lines' }));
    await waitFor(() => expect(lastLines()).toEqual({ from: '2026-01-01', to: '2026-12-17', employees: ['E-0112'], accounts: ['61908'] }));
    fireEvent.keyDown(window, { key: 'Escape' });
    // A year is a link: the whole page moves to it, and the person is read again for those months.
    fireEvent.click(within(table).getByRole('button', { name: '2024' }));
    await waitFor(() => expect(api.getCompensationReport).toHaveBeenCalledWith('2024-01', '2024-12'), { timeout: 2500 });
    await waitFor(() => expect(api.getCompensationPerson).toHaveBeenLastCalledWith('E-0112', '2024-01', '2024-12'));
    expect(within(screen.getByRole('group', { name: 'Period' })).getByRole('button', { name: 'Custom' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTitle('From Month').textContent).toBe('January 2024');
  });

  it('Line by Line sets the period beside the one before in three columns, each line opening its lines', async () => {
    await open();
    const sect = section('Line by Line');
    expect(within(sect).getByRole('heading', { level: 2 }).textContent).toBe('2026 So Far, Line by Line');
    expect(within(sect).getAllByRole('heading', { level: 3 }).map((h) => h.firstChild.textContent)).toEqual(['Paid to Jordan', 'Company Paid on Top', 'Spent in Support of the Job']);
    // Paid: regular pay and bonuses. On top: payroll taxes and health. In support: the accounts, the largest first, with the vendor.
    expect(sect.textContent).toContain('Regular Pay');
    expect(sect.textContent).toContain('Employer Payroll Taxes');
    expect(sect.textContent).toContain('63203 · Shell');
    expect(sect.textContent).toContain('Not pay. Company money spent through or for Jordan');
    expect(sect.textContent).not.toContain('Overtime');
    fireEvent.click(within(sect).getByRole('button', { name: 'Health Insurance, 2026 So Far: 6,480.00 - open the ledger lines' }));
    await waitFor(() => expect(lastLines()).toEqual({ from: '2026-01-01', to: '2026-12-17', employees: ['E-0112'], accounts: ['61903:d'] }));
    // One support account, the same days of last year.
    fireEvent.click(within(sect).getByRole('button', { name: /^Fuel, .*2025.*: 6,000\.00 - open the ledger lines$/ }));
    await waitFor(() => expect(lastLines()).toEqual({ from: '2025-01-01', to: '2025-12-17', employees: ['E-0112'], accounts: ['63203'] }));
    fireEvent.keyDown(window, { key: 'Escape' });
    // Take-home: 50,000.00 of gross less 6,000.00 withheld and 1,200.00 of Jordan's own deductions; it opens how.
    expect(sect.textContent).toContain("Take-home was $42,800: $6,000 of taxes withheld and $1,200 of Jordan's own deductions came out of the gross first.");
    fireEvent.click(within(sect).getByRole('button', { name: 'Show What Came Out' }));
    expect(within(await screen.findByTestId('acct-explain')).getByTestId('acct-explain-result').textContent).toContain('42,800.00');
  });

  it('Month by Month draws the period\'s months; a month opens its own lines and one with nothing posted opens nothing', async () => {
    await open();
    const sect = section('Month by Month');
    const months = within(sect).getAllByRole('button');
    expect(months.map((b) => b.textContent)).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
    expect(months[1].disabled).toBe(true);
    expect(months[1].title).toBe('Feb 2026: nothing posted');
    fireEvent.click(within(sect).getByRole('button', { name: 'Jan 2026: 5,000.00 all in - open the ledger lines' }));
    await waitFor(() => expect(lastLines()).toEqual({ from: '2026-01-01', to: '2026-01-31', employees: ['E-0112'], accounts: expect.any(Array) }));
    expect([...lastLines().accounts].sort()).toEqual(['61903:d', '61905', '63203']);
    expect(within(panel()).getByRole('heading', { name: 'All In, Jan 2026' })).toBeTruthy();
    // The month still running ends on the day the ledger was read to, and the page says so.
    fireEvent.click(within(sect).getByRole('button', { name: 'Dec 2026: 2,000.00 all in - open the ledger lines' }));
    await waitFor(() => expect(lastLines()).toEqual({ from: '2026-12-01', to: '2026-12-17', employees: ['E-0112'], accounts: ['61905'] }));
    expect(sect.textContent).toContain('The last month is through 12/17/2026.');
  });

  it('Open With shows what each side still holds or owes - shown, never counted as cost', async () => {
    await open();
    const sect = section('Open With Jordan');
    expect(sect.textContent).toContain('What each side still holds or owes. Shown here, not counted as cost above.');
    const row = (label) => within(sect).getByText(label).closest('.acct-cp-ln').textContent;
    expect(row('Cash advance still owed')).toContain('$1,000.00 advanced 02/01/2026, $400.00 repaid through payroll');
    expect(row('Cash advance still owed')).toContain('$600.00');
    // 40 hours of vacation at today's $27.50.
    expect(row('Vacation earned and not taken')).toContain("40:00 hours, at today's rate");
    expect(row('Vacation earned and not taken')).toContain('$1,100.00');
    expect(row('Reimbursements waiting')).toContain('Parking');
    expect(row('Reimbursements waiting')).toContain('$42.50');
    expect(row('Company equipment in hand')).toContain('Laptop and Gate Remote, from Item Management');
    expect(row('Company equipment in hand')).toContain('$1,200.00');
    // None of it moved the cost above.
    expect(page().textContent).toContain('Jordan has cost the company $67,055');
    expect(within(sect).queryByRole('alert')).toBeNull();
  });

  it('says which parts could not be loaded, and "None" only for what was read and is empty', async () => {
    api.getCompensationPerson.mockImplementation(async () => ({ ...jordanData, openWith: { bonuses: [], advances: [], leave: null, reimbursements: [], equipment: [] }, failed: ['advances', 'equipment'] }));
    await open();
    const sect = section('Open With Jordan');
    expect(within(sect).getByRole('alert').textContent).toContain("Couldn't load cash advances and equipment. Refresh reads them again.");
    expect(within(sect).getByText('Reimbursements waiting').closest('.acct-cp-ln').textContent).toContain('None');
  });

  it('the line over the name goes back to the list as it was', async () => {
    await open();
    fireEvent.click(within(page()).getByRole('button', { name: 'Employee Compensation' }));
    expect(screen.queryByTestId('compensation-person')).toBeNull();
    expect(screen.getByTestId('compensation-stack')).toBeTruthy();
    expect(viewButton('By Person').getAttribute('aria-pressed')).toBe('true');
    expect(within(screen.getByTestId('compensation-main')).getByText('Jordan Avery')).toBeTruthy();
    // The list was not read again for it.
    expect(api.getCompensationReport.mock.calls.filter(([from]) => from === '2026-01')).toHaveLength(1);
  });

  it('comes back to the person after a trip to Reports: the page is parked and reopened as it was', async () => {
    api.getCompensationLines.mockImplementation(async () => ({ ...noLines, lines: [{ line_id: 'l1', entry_id: 'e1', entry_no: 'PYRJ-12', entry_date: '2026-06-26', doc: 'd1', gl_code: '61908', account_name: 'Bonus', memo: 'Peak season',
      location: '1', location_name: 'Lot', employee_id: 'E-0112', employee_name: 'Jordan Avery', department: '9100', department_name: 'Storage', debit: 4000, credit: 0, amount: 4000 }] }));
    const first = await open();
    fireEvent.click(within(section('Line by Line')).getByRole('button', { name: 'Bonuses, 2026 So Far: 4,000.00 - open the ledger lines' }));
    fireEvent.click(await within(panel()).findByRole('button', { name: '61908 Bonus' }));
    const person = { key: 'E-0112', code: 'E-0112', email: 'jordan@x.com', name: 'Jordan Avery' };
    expect(parkDrillReturn).toHaveBeenCalledWith('compensation', { asked: ['2026-01', '2026-12'], view: 'people', person });
    first.unmount();
    takeDrillReturn.mockReturnValueOnce({ asked: ['2026-01', '2026-12'], view: 'people', person });
    render(<CompensationReport />);
    await within(await screen.findByTestId('compensation-person')).findByText(/Jordan has cost the company/);
    expect(screen.queryByTestId('compensation-stack')).toBeNull();
  });
});

describe('CompensationPerson - the bonus', () => {
  it('lists what the person has been given year by year, with the reason where Nexus has one, among the people they work with', async () => {
    await open();
    const sect = section('Bonus');
    const table = within(sect).getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Year', 'Reason, Where Nexus Has One', 'Amount', 'Of Base Pay Then']);
    const rows = within(table).getAllByRole('row').slice(1).map((r) => r.textContent);
    // Newest first; the share is of a year of the rate in force at that year's end (4,000.00 of 57,200.00).
    expect(rows[0]).toContain('2026 So Far');
    expect(rows[0]).toContain('1 added on a Time Sheet');
    expect(rows[0]).toContain('4,000.00');
    expect(rows[0]).toContain('7%');
    // The bonus added on a Time Sheet in Nexus carries its day, reason and who added it.
    expect(rows[1]).toContain('06/26/2026');
    expect(rows[1]).toContain('Peak season at the lot');
    expect(rows[1]).toContain('Added by Dana Reyes');
    expect(rows[1]).toContain('$4,000.00');
    expect(rows[rows.length - 1]).toContain('2022, From 03/14');
    // The amount is the ledger's and opens that year's bonus lines.
    fireEvent.click(within(table).getByRole('button', { name: 'Bonuses in 2025: 5,000.00 - open the ledger lines' }));
    await waitFor(() => expect(lastLines()).toEqual({ from: '2025-01-01', to: '2025-12-31', employees: ['E-0112'], accounts: ['61908'] }));
    // Operations at Greens Storage: Jordan (4,000.00), Maya (2,500.00) and Rosa (none).
    expect(sect.textContent).toContain('Operations, 3 people: 2 with a bonus so far in 2026, from $2,500 to $4,000. The middle is $3,250.');
  });

  it('works a bonus out as it is typed: its share of base, the payroll taxes the company adds, and what the year would come to', async () => {
    await open();
    const sect = section('Bonus');
    const fact = (label) => within(sect).getByText(label, { exact: false, selector: '.acct-cp-fact > span:first-child' }).parentElement.lastChild.textContent;
    expect(within(sect).getByRole('heading', { name: 'Work Out a Bonus' })).toBeTruthy();
    expect(fact('Cost to the company')).toBe('$0.00');
    expect(within(sect).queryByText(/would come to/)).toBeNull();
    fireEvent.change(within(sect).getByRole('textbox', { name: 'Bonus amount' }), { target: { value: '2,500' } });
    expect(fact('Share of annualized base')).toBe('4.4%, about 2.3 weeks');
    // Jordan's own payroll taxes ran 4,000.00 on 50,000.00 of gross so far: 8 cents on the dollar.
    expect(within(sect).getByText("Payroll taxes the company adds, at Jordan's rate so far in 2026 (8%)")).toBeTruthy();
    expect(fact('Payroll taxes the company adds')).toBe('$200.00');
    expect(fact('Cost to the company')).toBe('$2,700.00');
    expect(fact('Bonuses so far in 2026 would come to')).toBe('$6,500, 11.4% of base');
    // All of last year is read once for it: 5,000.00.
    await waitFor(() => expect(fact('Against all of 2025')).toBe('$1,500 more'));
    expect(api.getCompensationReport).toHaveBeenCalledWith('2025-01', '2025-12');
    expect(fact('All in so far in 2026 would be')).toBe('$69,755');
    expect(sect.textContent).toContain("A scratchpad: nothing is saved to Jordan, sent or paid. What you type stays in this browser and shows in the Bonuses view. To pay it, add the bonus on Jordan's Time Sheet, as today.");
    noWrites();
  });

  it('switching how the bonus is entered never changes the bonus: 2,500 stays exactly 2,500 as a percent, as weeks, and in the Bonuses view', async () => {
    await open();
    const sect = section('Bonus');
    const fact = (label) => within(sect).getByText(label, { exact: false, selector: '.acct-cp-fact > span:first-child' }).parentElement.lastChild.textContent;
    const mode = (name) => within(within(sect).getByRole('group', { name: 'Enter the bonus as' })).getByRole('button', { name });
    fireEvent.change(within(sect).getByRole('textbox', { name: 'Bonus amount' }), { target: { value: '2500' } });
    // 2,500 of a 57,200 base reads 4.37% - and is still 2,500, not the 2,499.64 that 4.37% comes to.
    fireEvent.click(mode('% of Base'));
    expect(within(sect).getByRole('textbox', { name: 'Bonus as a percent of base pay' }).value).toBe('4.37');
    expect(fact('The bonus')).toBe('$2,500.00');
    expect(fact('Cost to the company')).toBe('$2,700.00');
    fireEvent.click(mode('Weeks of Pay'));
    expect(within(sect).getByRole('textbox', { name: 'Bonus as weeks of pay' }).value).toBe('2.27');
    expect(fact('The bonus')).toBe('$2,500.00');
    fireEvent.click(mode('Amount'));
    expect(within(sect).getByRole('textbox', { name: 'Bonus amount' }).value).toBe('2500');
    expect(JSON.parse(localStorage.getItem('nx-comp-bonus-draft:me'))).toEqual({ 'E-0112': 2500 });
    // It is the Bonuses view's own entry for the person.
    fireEvent.click(within(page()).getByRole('button', { name: 'Employee Compensation' }));
    fireEvent.click(viewButton('Bonuses'));
    expect(screen.getByRole('textbox', { name: 'Bonus to add for Jordan Avery' }).value).toBe('2500');
    expect(screen.getByTestId('comp-sentence').textContent).toContain('Typed here: $2,500 for 1 person, $2,700 with the payroll taxes the company adds.');
    // And the other way: what is typed on the sheet is what the person's worksheet opens with.
    fireEvent.change(screen.getByRole('textbox', { name: 'Bonus to add for Jordan Avery' }), { target: { value: '3000' } });
    fireEvent.click(screen.getByTitle('Open Jordan Avery - everything between the company and them (E-0112)'));
    expect(within(section('Bonus')).getByRole('textbox', { name: 'Bonus amount' }).value).toBe('3000');
    noWrites();
  });

  it('a percent or weeks typed is worked out once into an amount, and that amount is what is kept', async () => {
    await open();
    const sect = section('Bonus');
    const fact = (label) => within(sect).getByText(label, { exact: false, selector: '.acct-cp-fact > span:first-child' }).parentElement.lastChild.textContent;
    const mode = (name) => within(within(sect).getByRole('group', { name: 'Enter the bonus as' })).getByRole('button', { name });
    fireEvent.click(mode('% of Base'));
    fireEvent.change(within(sect).getByRole('textbox', { name: 'Bonus as a percent of base pay' }), { target: { value: '5' } });
    expect(fact('The bonus')).toBe('$2,860.00');
    fireEvent.click(mode('Weeks of Pay'));
    expect(within(sect).getByRole('textbox', { name: 'Bonus as weeks of pay' }).value).toBe('2.6');
    fireEvent.change(within(sect).getByRole('textbox', { name: 'Bonus as weeks of pay' }), { target: { value: '2' } });
    expect(fact('The bonus')).toBe('$2,200.00');
    expect(JSON.parse(localStorage.getItem('nx-comp-bonus-draft:me'))).toEqual({ 'E-0112': 2200 });
    // Emptied: nothing is kept for the person.
    fireEvent.change(within(sect).getByRole('textbox', { name: 'Bonus as weeks of pay' }), { target: { value: '' } });
    expect(localStorage.getItem('nx-comp-bonus-draft:me')).toBeNull();
  });
});

describe('CompensationPerson - a contractor', () => {
  it('reads as fees and the work: no Company Paid on Top column, no payroll tax on a bonus, and the vendor the fees went through', async () => {
    await open('Casey Contract', 'C-900');
    expect(page().textContent).toContain('Bookkeeper · Accounting · Greens Storage · Contractor, paid hourly');
    expect(page().textContent).toContain('Started 10/01/2024');
    expect(page().textContent).toContain('Casey has cost the company $38,760 so far in 2026, 29% more than the same days of 2025.');
    // Two parts, not three: nothing was paid on top of a contractor's fees.
    expect(within(page()).getByRole('img', { name: 'Paid to Casey 99%, company paid on top 0%, spent in support 1%' })).toBeTruthy();
    expect(within(page()).queryByRole('button', { name: /^Company paid on top/ })).toBeNull();
    expect(page().textContent).toContain('Spent in support of the work');
    const sect = section('Line by Line');
    expect(within(sect).getAllByRole('heading', { level: 3 }).map((h) => h.firstChild.textContent)).toEqual(['Paid to Casey', 'Spent in Support of the Work']);
    expect(sect.querySelector('.acct-cp-tri').className).toContain('duo');
    // Fees by account: the staffing vendor is named; Casey's own vendor record is not.
    const fees = within(sect).getByText('Fees - Professional Services - General').closest('.acct-cp-ln').textContent;
    expect(fees).toContain('61108 · paid through Acme Staffing');
    const own = within(sect).getByText('Fees - Professional Services - Bookkeeping').closest('.acct-cp-ln').textContent;
    expect(own).toContain('61107');
    expect(own).not.toMatch(/paid through/i);
    // A fee account opens its own lines, fees alone.
    fireEvent.click(within(sect).getByRole('button', { name: 'Fees - Professional Services - General, 2026 So Far: 8,400.00 - open the ledger lines' }));
    await waitFor(() => expect(lastLines()).toEqual({ from: '2026-01-01', to: '2026-12-17', employees: ['C-900'], accounts: ['61108'] }));
    fireEvent.keyDown(window, { key: 'Escape' });
    // No take-home line (there was no paycheck) and no hours line.
    expect(sect.textContent).not.toContain('Take-home');
    expect(page().textContent).not.toContain('hours worked');
    // A bonus to a contractor costs what it is.
    const bonus = section('Bonus');
    expect(within(bonus).getByText('No bonus has been paid to Casey.')).toBeTruthy();
    fireEvent.change(within(bonus).getByRole('textbox', { name: 'Bonus amount' }), { target: { value: '1000' } });
    expect(bonus.textContent).toContain('None for a contractor');
    expect(within(bonus).getByText('Cost to the company').parentElement.lastChild.textContent).toBe('$1,000.00');
    // The Year by Year total is worded for someone who was not hired.
    expect(within(section('Year by Year')).getByText('Since Start')).toBeTruthy();
  });
});

describe('CompensationPerson - when a read fails', () => {
  it('a failed read of the years keeps the period\'s figures on the page and says what could not be read', async () => {
    api.getCompensationPerson.mockImplementation(async () => { throw new Error('Intacct is not answering.'); });
    render(<CompensationReport />);
    fireEvent.click(await screen.findByTitle('Open Jordan Avery - everything between the company and them (E-0112)'));
    expect(await within(section('Year by Year')).findByText(/Intacct is not answering\./)).toBeTruthy();
    expect(within(section('Year by Year')).queryByRole('table')).toBeNull();
    // The period's figures are the list's own row, so they stand.
    expect(page().textContent).toContain('Jordan has cost the company $67,055 so far in 2026, 5% more than the same days of 2025.');
    expect(within(section('Line by Line')).getByRole('button', { name: 'Bonuses, 2026 So Far: 4,000.00 - open the ledger lines' })).toBeTruthy();
    expect(page().textContent).toContain('$27.50 per hour');
    // A failed read never reads as "nothing": no "no bonus" beside a 4,000.00 bonus, no "None" for what was not read.
    expect(section('Bonus').textContent).not.toContain('No bonus has been paid to Jordan.');
    expect(section('Bonus').textContent).toContain('Past bonuses could not be read.');
    expect(section('Open With Jordan').textContent).toContain('Could not be read.');
    expect(section('Open With Jordan').textContent).not.toContain('None');
    expect(within(page()).queryByRole('region', { name: 'Month by Month' })).toBeNull();
    // The worksheet still works from the period's own figures.
    fireEvent.change(within(section('Bonus')).getByRole('textbox', { name: 'Bonus amount' }), { target: { value: '2500' } });
    expect(within(section('Bonus')).getByText('Cost to the company').parentElement.lastChild.textContent).toBe('$2,700.00');
  });

  it('asks for a fresh identity check when the person\'s read wants one, and reads the person again once it is given', async () => {
    api.getCompensationPerson.mockImplementationOnce(async () => { throw Object.assign(new Error('stepup_required'), { status: 403 }); });
    render(<CompensationReport />);
    fireEvent.click(await screen.findByTitle('Open Jordan Avery - everything between the company and them (E-0112)'));
    fireEvent.click(await screen.findByRole('button', { name: /^Verify/ }));
    await waitFor(() => expect(api.getCompensationPerson).toHaveBeenCalledTimes(2));
    await within(await screen.findByRole('region', { name: 'Year by Year' })).findByRole('table');
    expect(page().textContent).toContain('Jordan has cost the company $67,055');
  });

  it('a failed list read says so on the person\'s page too, with the way to try again', async () => {
    await open();
    api.getCompensationReport.mockImplementation(async () => { throw new Error('The ledger could not be read.'); });
    fireEvent.click(within(screen.getByRole('group', { name: 'Period' })).getByRole('button', { name: 'Last Year' }));
    expect(await within(page()).findByText(/The ledger could not be read\./)).toBeTruthy();
    expect(within(page()).getByRole('button', { name: 'Retry' })).toBeTruthy();
    // The name and the way back are still there.
    expect(within(page()).getByRole('heading', { name: 'Jordan Avery' })).toBeTruthy();
    expect(within(page()).getByRole('button', { name: 'Employee Compensation' })).toBeTruthy();
  });
});
