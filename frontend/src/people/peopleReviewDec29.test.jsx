import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

// People review fixes (12/29/2026), a test or two per bug:
//   1. Pay: a salary is said with its real period, and the Base Amount box says what it asks for.
//   2. Pay: a failed workers' comp or paystub read is said, and a save cannot drop the class.
//   5. Change Status: no made-up manager, the date schedules nothing, nobody who left gets a mailbox.
//   6. Reports To and Backup Manager never offer someone who left.
//   7. Add Person: only what its kind shows is sent, the email is checked, a role that failed says "Added".
//   9. Access: company limits and shared groups are read only below Super Administrator.
//  10. The small ones: repeated labels, "in 1 day", No Company, a removed person's work mode, named controls.
// (3, 4 are in registerModel.test.js; 8 is useTabDraft.test.jsx.)

const calls = [];
const answers = {};
const fails = {};
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (...args) => {
      calls.push([key, args]);
      if (fails[key]) return Promise.reject(new Error(fails[key]));
      return Promise.resolve(key in answers ? (typeof answers[key] === 'function' ? answers[key](...args) : answers[key]) : []);
    },
  });
  return { api, default: api };
});
vi.mock('../stepup/StepUp', () => ({
  ensureStepUp: () => Promise.resolve({ ok: true }),
  isStepUpRequired: () => false,
  StepUpNeeded: () => null,
}));
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => (x) => x }));
vi.mock('../components/MealWaiverCard', () => ({ default: () => null }));
vi.mock('../components/RoleChangeRequests', () => ({ RoleChangeRequestCard: () => null, RoleHistory: () => null }));
vi.mock('../lib/queries', async (importOriginal) => ({ ...(await importOriginal()), usePeopleDirectory: () => ({ data: [] }) }));
const role = { level: 5, global: false };
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({
    hrTeam: false, canAccessModule: () => true, myEmail: 'hr@x.com', assignRole: vi.fn(),
    can: (r) => (r === 'owner' ? role.level >= 5 : true), myLevel: role.level, isGlobalAdmin: role.global,
  }),
}));

afterEach(() => {
  cleanup(); calls.length = 0; role.level = 5; role.global = false;
  for (const k of Object.keys(answers)) delete answers[k];
  for (const k of Object.keys(fails)) delete fails[k];
});
const sent = (key) => calls.filter(([k]) => k === key).map(([, a]) => a);
const saveBtn = () => screen.getAllByRole('button').find((b) => /^Save$/.test(b.textContent.trim()));

const ANA = { id: 'e1', firstName: 'Ana', lastName: 'Ray', workEmail: 'ana@x.com', identityType: 'internal', personal: {}, contractor: {} };
const person = (id, firstName, lastName, over = {}) => ({ id, firstName, lastName, workEmail: `${firstName.toLowerCase()}@x.com`, status: 'active', identityType: 'internal', ...over });
const IVY = person('p1', 'Ivy', 'Here');
const LOU = person('p2', 'Lou', 'Left', { status: 'offboarded' });
const MEL = person('p3', 'Mel', 'Gone', { status: 'offboarded' });
const NED = person('p4', 'Ned', 'Away', { status: 'inactive' });
const NOMAIL = { id: 'p5', firstName: 'No', lastName: 'Mail', workEmail: '', status: 'active' };

describe('1. Pay: a salary is said with its real period', () => {
  const salary = (frequency, base = '3000') => ({
    compensation: { base, payBasis: 'salary', currency: 'USD', frequency }, bank: [], payroll: {},
    // The server's history row: the MONTHLY figure, no frequency (rate_history_list).
    rateHistory: [{ id: 'h1', base: 6500, payBasis: 'salary', currency: 'USD', effectiveDate: '' }],
  });

  it.each([
    ['biweekly', '$3,000 every two weeks'],
    ['semimonthly', '$3,000 twice a month'],
    ['weekly', '$3,000 a week'],
    ['monthly', '$3,000 a month'],
  ])('a %s salary reads "%s"', async (frequency, words) => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = salary(frequency);
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const fact = (await screen.findByText('Base Pay')).parentElement;
    expect(fact.textContent).toBe(`Base Pay${words}`);
    // Pay History keeps the month: its figure is the monthly one.
    const table = screen.getByText('Pay History').closest('div').parentElement.querySelector('table');
    expect(table.querySelector('tbody tr').textContent).toContain('$6,500 a month - today');
  });

  it('hourly, daily and a fixed fee read as before, and a salary with no frequency is monthly', async () => {
    const { default: PayTab } = await import('./PayTab');
    const show = async (compensation) => {
      cleanup();
      answers.getCompensation = { compensation, bank: [], payroll: {}, rateHistory: [] };
      render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
      return (await screen.findByText('Base Pay')).parentElement.textContent;
    };
    expect(await show({ base: '24.5', payBasis: 'hourly', currency: 'USD', frequency: 'biweekly' })).toBe('Base Pay$24.50 an hour');
    expect(await show({ base: '300', payBasis: 'daily', currency: 'USD', frequency: 'biweekly' })).toBe('Base Pay$300 a day');
    expect(await show({ base: '5000', payBasis: 'fixed_fee', currency: 'USD', frequency: 'biweekly' })).toBe('Base Pay$5,000 fixed fee');
    expect(await show({ base: '7500', payBasis: 'salary', currency: 'USD' })).toBe('Base Pay$7,500 a month');
  });

  it('the Base Amount box says what it asks for, and follows the basis and frequency picked', async () => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = { compensation: {}, bank: [], payroll: {}, rateHistory: [] };
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Edit$/ }));
    const base = screen.getByLabelText('Base Amount');
    const hint = () => base.parentElement.textContent.replace('Base Amount', '');
    // No bare "e.g. 90000", which invited a yearly figure.
    expect(base.getAttribute('placeholder')).toBeNull();
    expect(hint()).toBe('Amount per pay period - every two weeks.');
    fireEvent.change(screen.getByLabelText('Pay Frequency'), { target: { value: 'semimonthly' } });
    expect(hint()).toBe('Amount per pay period - twice a month.');
    fireEvent.change(screen.getByLabelText('Pay Frequency'), { target: { value: 'monthly' } });
    expect(hint()).toBe('Amount per pay period - a month.');
    fireEvent.change(screen.getByLabelText('Pay Basis'), { target: { value: 'hourly' } });
    expect(hint()).toBe('Amount per hour.');
    fireEvent.change(screen.getByLabelText('Pay Basis'), { target: { value: 'daily' } });
    expect(hint()).toBe('Amount per day.');
  });
});

describe('2. Pay: a failed read is said, and a save cannot drop the class', () => {
  it('a failed workers\' comp read says so with Retry, never "No rate set yet."', async () => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = { compensation: {}, bank: [], payroll: {} };
    fails.getWorkersCompRates = 'timeout';
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const side = await screen.findByRole('complementary', { name: /time clock/i });
    expect(await within(side).findByText("Couldn't load workers' comp.")).toBeTruthy();
    expect(within(side).queryByText('No rate set yet.')).toBeNull();
    delete fails.getWorkersCompRates;
    answers.getWorkersCompRates = { rates: [{ year: 2026, ratePct: 0.84, state: 'CA', classCode: '8810', setAt: 'x' }], history: [] };
    fireEvent.click(within(side).getByRole('button', { name: 'Retry' }));
    expect(await within(side).findByText(/In force now: CA 8810 · \$0\.84 per \$100/)).toBeTruthy();
    expect(within(side).queryByText("Couldn't load workers' comp.")).toBeNull();
  });

  it('a failed paystub read says so with Retry, never "None uploaded."', async () => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = { compensation: {}, bank: [], payroll: {} };
    fails.hrPaystubs = 'timeout';
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const line = await screen.findByText("Couldn't load paystubs.");
    expect(screen.queryByText(/None uploaded/)).toBeNull();
    delete fails.hrPaystubs;
    answers.hrPaystubs = [{ id: 's1', fileName: 'stub.pdf', createdAt: '2026-11-17T20:00:00+00:00' }];
    fireEvent.click(within(line.parentElement).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('stub.pdf')).toBeTruthy();
    expect(screen.queryByText("Couldn't load paystubs.")).toBeNull();
  });

  it('while the rates could not be read a new rate is refused, and the pay itself still saves', async () => {
    const { default: PayTab } = await import('./PayTab');
    let base = '';
    answers.getCompensation = () => ({ compensation: base ? { base, payBasis: 'salary', currency: 'USD', frequency: 'biweekly' } : {}, bank: [], payroll: {} });
    answers.saveCompensation = (id, body) => { base = body.compensation.base; return { ok: true }; };
    fails.getWorkersCompRates = 'timeout';
    const toastErr = vi.fn(); const toastOk = vi.fn();
    render(<PayTab employee={ANA} toastOk={toastOk} toastErr={toastErr} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Edit$/ }));
    await screen.findByText("Couldn't load workers' comp.");
    // Only a rate typed: nothing is sent.
    fireEvent.change(screen.getByLabelText('Rate Per $100 of Wages'), { target: { value: '0.84' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith("Workers' comp could not be loaded - retry before changing it."));
    expect(sent('saveCompensation').length).toBe(0);
    // Pay typed too: the pay saves, the rate does not.
    fireEvent.change(screen.getByLabelText('Base Amount'), { target: { value: '3000' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(toastErr).toHaveBeenLastCalledWith("Pay saved. Workers' comp could not be loaded - retry before changing it."));
    expect(sent('saveCompensation').length).toBe(1);
    expect(sent('addWorkersCompRate').length).toBe(0);
    expect(toastOk).not.toHaveBeenCalled();
    // The pay is re-read under the open edit and the rate typed is still there.
    await waitFor(() => expect(screen.getByLabelText('Base Amount').disabled).toBe(true));
    expect(screen.getByLabelText('Rate Per $100 of Wages').value).toBe('0.84');
  });

  it('Remove says what it removes', async () => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = { compensation: {}, bank: [], payroll: {} };
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Edit$/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add Benefit/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add Bank Account/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add Bank Account/ }));
    expect(screen.getByRole('button', { name: 'Remove Health benefit' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove bank account 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove bank account 2' })).toBeTruthy();
  });
});

describe('5. Change Status', () => {
  const sheet = async (employee, employees) => {
    const { default: StatusChangeSheet } = await import('./StatusChangeSheet');
    render(<StatusChangeSheet employee={employee} employees={employees} onClose={() => {}} onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('New Status'), { target: { value: 'inactive' } });
  };

  it('someone with no manager gets no made-up default', async () => {
    // Two blank emails used to match: the first person with no work email was "their manager".
    await sheet({ ...ANA, managerEmail: '' }, [NOMAIL, ANA, IVY]);
    expect(screen.getByText('Mailbox While They Are Away')).toBeTruthy();
    expect(screen.queryByText(/Defaulted to their manager/)).toBeNull();
    expect(screen.getByText('No one selected yet.')).toBeTruthy();
  });

  it('a manager who is here is still the default, one who left is not', async () => {
    await sheet({ ...ANA, managerEmail: 'IVY@x.com' }, [ANA, IVY]);
    expect(screen.getByText(/Defaulted to their manager/).textContent).toContain('Ivy Here');
    cleanup();
    await sheet({ ...ANA, managerEmail: 'mel@x.com' }, [ANA, IVY, MEL]);
    expect(screen.queryByText(/Defaulted to their manager/)).toBeNull();
    expect(screen.getByText('No one selected yet.')).toBeTruthy();
  });

  it('says the date schedules nothing, and the date box has a name', async () => {
    await sheet(ANA, [ANA, IVY]);
    expect(screen.getByText('The status changes now. This date is recorded in their status history.')).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'Effective Date' })).getByTitle('Effective date')).toBeTruthy();
  });

  it('the mailbox picker never offers someone who left or is inactive', async () => {
    await sheet(ANA, [ANA, IVY, LOU, NED]);
    fireEvent.click(screen.getByRole('button', { name: /^Add a Colleague:/ }));
    const list = screen.getByRole('listbox').textContent;
    expect(list).toContain('Ivy Here');
    expect(list).not.toContain('Lou Left');
    expect(list).not.toContain('Ned Away');
  });
});

describe('6. Reports To and Backup Manager', () => {
  it('Overview: nobody who left is offered, and a manager who has left still shows as the current one', async () => {
    const { default: OverviewTab } = await import('./OverviewTab');
    const e = { ...ANA, managerEmail: 'mel@x.com' };
    render(<OverviewTab e={e} employees={[e, IVY, LOU, MEL, NED]} canEdit onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[0]);
    const reportsTo = screen.getByRole('button', { name: /^Reports To:/ });
    expect(reportsTo.getAttribute('aria-label')).toBe('Reports To: Mel Gone');
    fireEvent.click(reportsTo);
    let list = screen.getByRole('listbox').textContent;
    expect(list).toContain('Ivy Here');
    expect(list).toContain('Mel Gone');        // the one on the record, so the box can name them
    expect(list).not.toContain('Lou Left');
    expect(list).not.toContain('Ned Away');
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /^Backup Manager:/ }));
    list = screen.getAllByRole('listbox').pop().textContent;
    expect(list).toContain('Ivy Here');
    for (const gone of ['Lou Left', 'Mel Gone', 'Ned Away']) expect(list).not.toContain(gone);
  });

  it('Add Person: nobody who left is offered', async () => {
    const { default: AddPersonSheet } = await import('./AddPersonSheet');
    render(<AddPersonSheet employees={[IVY, LOU]} externals={[NED]} onClose={() => {}} onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Reports To:/ }));
    const list = screen.getByRole('listbox').textContent;
    expect(list).toContain('Ivy Here');
    expect(list).not.toContain('Lou Left');
    expect(list).not.toContain('Ned Away');
  });
});

describe('7. Add Person', () => {
  const open = async (props = {}) => {
    const { default: AddPersonSheet } = await import('./AddPersonSheet');
    const onSaved = vi.fn(); const toastErr = vi.fn(); const toastOk = vi.fn();
    render(<AddPersonSheet entities={[{ id: 'co1', name: 'Greens Co' }]} onClose={() => {}} onSaved={onSaved} toastOk={toastOk} toastErr={toastErr} {...props} />);
    return { onSaved, toastErr, toastOk };
  };

  it('a Guest is sent only what a Guest\'s form shows', async () => {
    answers.createEmployee = { id: 'n1', firstName: 'Gil', workEmail: 'gil@partner.com' };
    const { onSaved } = await open();
    // Filled as an Employee ...
    fireEvent.change(screen.getByLabelText('First Name *'), { target: { value: 'Gil' } });
    fireEvent.change(screen.getByLabelText('Work Email'), { target: { value: 'gil@partner.com' } });
    fireEvent.change(screen.getByLabelText('Personal Email'), { target: { value: 'gil@home.com' } });
    fireEvent.change(screen.getByLabelText('Job Title'), { target: { value: 'Advisor' } });
    fireEvent.change(screen.getByLabelText('Employment Type'), { target: { value: 'intern' } });
    fireEvent.click(screen.getByRole('button', { name: /Office, Address and Notes/ }));
    fireEvent.change(screen.getByLabelText('Office'), { target: { value: 'Vista' } });
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Vista' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Met at the yard.' } });
    // ... then switched to Guest, whose form draws none of those four.
    fireEvent.click(screen.getByRole('radio', { name: 'Guest' }));
    for (const hidden of ['Personal Email', 'Employment Type', 'Office', 'City']) expect(screen.queryByLabelText(hidden)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Add Guest/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [body] = sent('createEmployee')[0];
    expect(body).toMatchObject({ first_name: 'Gil', work_email: 'gil@partner.com', job_title: 'Advisor', notes: 'Met at the yard.',
      identity_type: 'guest', employment_type: 'full_time', personal_email: '', location: '', city: '', department: '', start_date: '', backup_manager_email: '' });
  });

  it('an Employee still sends everything typed', async () => {
    answers.createEmployee = { id: 'n1', firstName: 'Ana', workEmail: '' };
    const { onSaved } = await open();
    fireEvent.change(screen.getByLabelText('First Name *'), { target: { value: 'Ana' } });
    fireEvent.change(screen.getByLabelText('Personal Email'), { target: { value: 'ana@home.com' } });
    fireEvent.change(screen.getByLabelText('Employment Type'), { target: { value: 'intern' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sent('createEmployee')[0][0]).toMatchObject({ personal_email: 'ana@home.com', employment_type: 'intern', identity_type: 'internal' });
  });

  it('an email that is not whole is stopped before the add', async () => {
    answers.createEmployee = { id: 'n1', firstName: 'Jane', workEmail: 'jane@greens.com' };
    const { onSaved, toastErr } = await open();
    fireEvent.change(screen.getByLabelText('First Name *'), { target: { value: 'Jane' } });
    fireEvent.change(screen.getByLabelText('Work Email'), { target: { value: 'jane@greens' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/ }));
    expect(toastErr).toHaveBeenLastCalledWith('Enter a full work email, like name@company.com.');
    fireEvent.change(screen.getByLabelText('Work Email'), { target: { value: ' jane@greens.com ' } });
    fireEvent.change(screen.getByLabelText('Personal Email'), { target: { value: 'jane at home' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/ }));
    expect(toastErr).toHaveBeenLastCalledWith('Enter a full personal email, like name@example.com.');
    expect(sent('createEmployee').length).toBe(0);
    fireEvent.change(screen.getByLabelText('Personal Email'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sent('createEmployee').length).toBe(1);
  });

  it('a Guest\'s email box is called Email, and so is its refusal', async () => {
    const { toastErr } = await open({ initialKind: 'guest' });
    fireEvent.change(screen.getByLabelText('First Name *'), { target: { value: 'Gil' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'gil@' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Guest/ }));
    expect(toastErr).toHaveBeenLastCalledWith('Enter a full email, like name@company.com.');
    expect(sent('createEmployee').length).toBe(0);
  });

  it('a job role that was not assigned still says the person was added', async () => {
    answers.createEmployee = { id: 'n1', firstName: 'Jane', lastName: 'Roe', workEmail: 'jane@greens.com' };
    answers.getJobRoles = [{ id: 'r1', name: 'Site Lead', tier: 'manager', company_id: '' }];
    fails.assignJobRole = 'Only a Super Administrator can change a shared group - pick your company for it.';
    const { onSaved, toastErr, toastOk } = await open({ isAdmin: true });
    fireEvent.change(screen.getByLabelText('First Name *'), { target: { value: 'Jane' } });
    fireEvent.change(screen.getByLabelText('Work Email'), { target: { value: 'jane@greens.com' } });
    await screen.findByRole('option', { name: /Site Lead/ });
    fireEvent.change(screen.getByLabelText('Job Role'), { target: { value: 'r1' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(toastErr).toHaveBeenCalledWith('Added, but the job role was not assigned: Only a Super Administrator can change a shared group - pick your company for it. Set it on their Access tab.');
    expect(toastOk).not.toHaveBeenCalled();
    // No reason from the server: the lead alone.
    cleanup(); calls.length = 0;
    fails.assignJobRole = ' ';
    const two = await open({ isAdmin: true });
    fireEvent.change(screen.getByLabelText('First Name *'), { target: { value: 'Jane' } });
    fireEvent.change(screen.getByLabelText('Work Email'), { target: { value: 'jane@greens.com' } });
    await screen.findByRole('option', { name: /Site Lead/ });
    fireEvent.change(screen.getByLabelText('Job Role'), { target: { value: 'r1' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/ }));
    await waitFor(() => expect(two.onSaved).toHaveBeenCalled());
    expect(two.toastErr).toHaveBeenCalledWith('Added, but the job role was not assigned. Set it on their Access tab.');
  });

  it('the date boxes have names', async () => {
    await open({ initialKind: 'contractor' });
    for (const name of ['Start Date', 'Contract Start', 'Contract End']) expect(screen.getByRole('group', { name })).toBeTruthy();
  });
});

describe('9. Access: what the server always refuses is not offered', () => {
  const eff = {
    email: 'amy@x.com', tier: 'manager', tier_pinned: false,
    job_role: { id: 'r1', name: 'Site Lead', tier: 'manager', company_id: '' },
    extra_groups: [{ id: 'g1', name: 'Payroll Viewers' }, { id: 'g2', name: 'Fleet' }],
    modules: [],
  };
  const setUp = () => {
    answers.getEffectiveAccess = eff;
    answers.getEntities = [{ id: 'co1', name: 'Greens Co' }, { id: 'co2', name: 'Greens Two' }];
    answers.getAccessScopes = [{ id: 's1', email: 'amy@x.com', moduleId: 'hr', scopeType: 'entity', scopeId: 'co1' }];
    // g1 and g3 are shared (no company); g2 is one company's.
    answers.getGroups = [{ id: 'g1', name: 'Payroll Viewers', company_id: '' }, { id: 'g2', name: 'Fleet', company_id: 'co1' },
      { id: 'g3', name: 'Everyone Tools', company_id: '' }, { id: 'g4', name: 'Yard Crew', company_id: 'co1' }];
  };
  const show = async () => {
    const { default: AccessTab } = await import('./AccessTab');
    render(<AccessTab email="amy@x.com" toastOk={vi.fn()} toastErr={vi.fn()} />);
    await screen.findByText('Greens Co');
    await screen.findByRole('combobox', { name: 'Add to a Group' });
  };

  it('an Administrator reads the company limits: the names, no picker, no X, and why', async () => {
    setUp(); role.level = 4;
    await show();
    expect(screen.getByText('Only a Super Administrator changes company limits.')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Add a Company' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Limit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Greens Co' })).toBeNull();
  });

  it('a Super Administrator still adds and removes them', async () => {
    setUp();
    await show();
    expect(screen.getByRole('combobox', { name: 'Add a Company' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Greens Co' })).toBeTruthy();
    expect(screen.queryByText('Only a Super Administrator changes company limits.')).toBeNull();
    expect(screen.queryByText('Only a Super Administrator changes who is in a shared group.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove from Payroll Viewers, press and hold' })).toBeTruthy();
    expect(within(screen.getByRole('combobox', { name: 'Add to a Group' })).getAllByRole('option').map((o) => o.textContent))
      .toEqual(['Add to a group…', 'Everyone Tools', 'Yard Crew']);
  });

  it('so does an Administrator in a Super Administrators group (the server\'s is_global_admin)', async () => {
    setUp(); role.level = 4; role.global = true;
    await show();
    expect(screen.getByRole('combobox', { name: 'Add a Company' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Greens Co' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove from Payroll Viewers, press and hold' })).toBeTruthy();
  });

  it('an Administrator is not offered a shared group: no Remove, not in the picker, and why', async () => {
    setUp(); role.level = 4;
    await show();
    expect(screen.queryByRole('button', { name: 'Remove from Payroll Viewers, press and hold' })).toBeNull();
    expect(screen.getByText('Payroll Viewers')).toBeTruthy();
    // Their own company's group is theirs to change.
    expect(screen.getByRole('button', { name: 'Remove from Fleet, press and hold' })).toBeTruthy();
    expect(within(screen.getByRole('combobox', { name: 'Add to a Group' })).getAllByRole('option').map((o) => o.textContent))
      .toEqual(['Add to a group…', 'Yard Crew']);
    expect(screen.getByText('Only a Super Administrator changes who is in a shared group.')).toBeTruthy();
  });
});

describe('10. The small ones', () => {
  it('two numbers of the same kind do not share a React key', async () => {
    const { default: OverviewTab } = await import('./OverviewTab');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const e = { ...ANA, otherPhones: [{ kind: 'Work Mobile', number: '555-0101' }, { kind: 'Work Mobile', number: '555-0102' }] };
    render(<OverviewTab e={e} employees={[e]} onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
    expect(screen.getByText('555-0101')).toBeTruthy();
    expect(screen.getByText('555-0102')).toBeTruthy();
    expect(errors.mock.calls.filter((c) => /same key/.test(String(c[0])))).toEqual([]);
    errors.mockRestore();
  });

  it('a document that expires tomorrow reads "in 1 day"', async () => {
    const { default: ComplianceTab } = await import('./ComplianceTab');
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };
    render(<ComplianceTab e={{ ...ANA, compliance: { expiryDate: day(1) } }} onSaved={() => {}} toastErr={vi.fn()} />);
    expect(screen.getByText('Doc Expiry').parentElement.textContent).toMatch(/, in 1 day$/);
    cleanup();
    render(<ComplianceTab e={{ ...ANA, compliance: { expiryDate: day(3) } }} onSaved={() => {}} toastErr={vi.fn()} />);
    expect(screen.getByText('Doc Expiry').parentElement.textContent).toMatch(/, in 3 days$/);
  });

  it('Records Audit: people with no company can be picked, apart from All Companies', async () => {
    const { default: ToolsTab } = await import('./ToolsTab');
    const row = (id, name, company) => ({ id, name, jobTitle: 'Tech', company, gaps: ['No manager'], items: [{ kind: 'manager', words: 'No manager' }] });
    answers.getRecordsAudit = { checked: 9, people: [row('p1', 'Ana Ames', 'c1'), row('p2', 'Bo Banks', ''), row('p3', 'Cy Cole', '')] };
    render(<ToolsTab isMobile entityName={(id) => ({ c1: 'Greens Storage' }[id])} />);
    await screen.findByText('3 of 9 people');
    const pick = screen.getByRole('combobox', { name: 'Company' });
    const options = within(pick).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['All Companies', 'Greens Storage', 'No Company']);
    expect(new Set(options.map((o) => o.value)).size).toBe(3);
    fireEvent.change(pick, { target: { value: options[2].value } });
    expect(screen.getByText('2 of 9 people')).toBeTruthy();
    expect(screen.queryByText('Ana Ames')).toBeNull();
    expect(screen.getByText('Bo Banks')).toBeTruthy();
    expect(screen.getByText('Cy Cole')).toBeTruthy();
    fireEvent.change(pick, { target: { value: '' } });
    expect(screen.getByText('Ana Ames')).toBeTruthy();
  });

  it('Time: where a removed person works is read only, whatever the viewer\'s grant', async () => {
    const { default: TimeTab } = await import('./TimeTab');
    const sites = [{ id: 's1', name: 'North Yard', radiusM: 150 }];
    answers.getGeofence = { geofence: { mode: 'onsite', workSiteIds: ['s1'], exemptions: {} }, lastPunchLocation: null, workSites: sites };
    // The page says no (canEdit false) though the role would allow it.
    render(<TimeTab e={ANA} canEdit={false} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const group = await screen.findByRole('radiogroup', { name: 'Work mode' });
    for (const r of within(group).getAllByRole('radio')) expect(r.disabled).toBe(true);
    expect(screen.getByText('North Yard')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove North Yard' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Exempt From Time Tracking' }).disabled).toBe(true);
    fireEvent.click(within(group).getAllByRole('radio')[1]);
    expect(sent('setGeofence').length).toBe(0);
  });

  it('Picture ID: the expiry box has a name', async () => {
    const { default: PictureIdSheet } = await import('./PictureIdSheet');
    answers.getPictureIdFolder = { connected: false, seen: {} };
    render(<PictureIdSheet person={{ id: 'p1', name: 'Ana Ames' }} onClose={() => {}} />);
    expect(screen.getByRole('group', { name: 'Expires (read it off the ID)' })).toBeTruthy();
  });
});
