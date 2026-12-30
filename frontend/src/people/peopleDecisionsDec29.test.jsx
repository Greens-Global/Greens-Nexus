import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

// Neil's decisions of 12/29/2026 on a person's record:
//   A. Pay Basis, Pay Frequency and Currency lock with the amount once pay is on file.
//   B. Account Type is an Administrator's to change - a Super Administrator's
//      for an Administrator - and nobody's on their own record.
//   C. A national ID and a bank account number come as their last four; the
//      whole number only on Show, and a save never sends one nobody typed.
// The server's side is mocked to that contract (api.revealPersonSecret included).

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
const role = { level: 4, email: 'hr@x.com' };
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, canAccessModule: () => true, can: () => true, myLevel: role.level, myEmail: role.email }),
}));

afterEach(() => {
  cleanup(); calls.length = 0; role.level = 4; role.email = 'hr@x.com';
  for (const k of Object.keys(answers)) delete answers[k];
  for (const k of Object.keys(fails)) delete fails[k];
});
const sent = (key) => calls.filter(([k]) => k === key).map(([, a]) => a);
const saveBtn = () => screen.getAllByRole('button').find((b) => /^Save$/.test(b.textContent.trim()));
const edit = (n = 0) => fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[n]);

const ANA = { id: 'e1', firstName: 'Ana', lastName: 'Ray', workEmail: 'ana@x.com', identityType: 'internal', tier: '', personal: {}, contractor: {} };
const ON_FILE = 'On file - change it with Change Pay on their profile: they sign a letter and the history is kept.';

describe('A. Pay on file locks its basis, frequency and currency', () => {
  const pay = (compensation, bank = []) => ({ compensation, bank, payroll: { overtimeRule: 'ca', fullDayHours: 8 }, rateHistory: [] });
  const open = async (answer) => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = answer;
    answers.saveCompensation = { ok: true };
    const toastErr = vi.fn();
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={toastErr} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Edit$/ }));
    return { toastErr };
  };

  it('the four boxes are read only under ONE hint, and the rest still edits', async () => {
    await open(pay({ base: '3000', payBasis: 'salary', currency: 'USD', frequency: 'biweekly' }));
    for (const name of ['Base Amount', 'Currency', 'Pay Basis', 'Pay Frequency']) expect(screen.getByLabelText(name).disabled).toBe(true);
    expect(screen.getAllByText(ON_FILE).length).toBe(1);
    // Everything else on the tab is still theirs to change.
    expect(screen.getByTitle('Effective Date').disabled).toBe(false);
    expect(screen.getByLabelText('Overtime Rule').disabled).toBe(false);
    expect(screen.getByLabelText('Full Day Hours').disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Add Benefit/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add Bank Account/ }));
    expect(screen.getByLabelText('Plan / Provider').disabled).toBe(false);
    expect(screen.getByLabelText('Account Holder').disabled).toBe(false);
  });

  // style.css has no look for a disabled field, so the tab gives a locked box one (review pictures, 12/29/2026).
  const looksLocked = (el) => el.style.backgroundColor === 'var(--mist)' && el.style.color === 'var(--muted)' && el.style.cursor === 'not-allowed';

  it('the four locked boxes look locked, and the live ones beside them do not', async () => {
    await open(pay({ base: '3000', payBasis: 'salary', currency: 'USD', frequency: 'biweekly' }, [{ id: 'b1', bankName: 'First Bank', numberLast4: '6789' }]));
    for (const name of ['Base Amount', 'Currency', 'Pay Basis', 'Pay Frequency']) expect(looksLocked(screen.getByLabelText(name))).toBe(true);
    // The value still reads, and a select keeps its arrow (the color is set, not the whole background).
    expect(screen.getByLabelText('Base Amount').value).toBe('3000');
    expect(screen.getByLabelText('Currency').style.background).not.toMatch(/none/);
    for (const name of ['Overtime Rule', 'Full Day Hours', 'Rate Per $100 of Wages', 'Account Number', 'Bank Name']) expect(looksLocked(screen.getByLabelText(name))).toBe(false);
  });

  it('the lock on one\'s own pay reads the same way: pay, time clock and workers\' comp, never the bank', async () => {
    await open({ ...pay({}, [{ id: 'b1', bankName: 'First Bank', numberLast4: '6789' }]), ownPayLocked: true });
    for (const name of ['Base Amount', 'Currency', 'Pay Basis', 'Pay Frequency', 'Overtime Rule', 'Full Day Hours',
      'Effective Year', 'State', 'Class Code', 'Rate Per $100 of Wages', 'Description']) expect(looksLocked(screen.getByLabelText(name))).toBe(true);
    for (const name of ['Account Number', 'Bank Name', 'Account Holder']) expect(looksLocked(screen.getByLabelText(name))).toBe(false);
    expect(screen.getByTestId('comp-pay-fields').disabled).toBe(true);
  });

  it('the first pay ever entered has all four live, and no hint', async () => {
    await open(pay({}));
    for (const name of ['Base Amount', 'Currency', 'Pay Basis', 'Pay Frequency']) {
      expect(screen.getByLabelText(name).disabled).toBe(false);
      expect(looksLocked(screen.getByLabelText(name))).toBe(false);
    }
    expect(screen.queryByText(ON_FILE)).toBeNull();
    fireEvent.change(screen.getByLabelText('Pay Basis'), { target: { value: 'hourly' } });
    fireEvent.change(screen.getByLabelText('Base Amount'), { target: { value: '24.5' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('saveCompensation').length).toBe(1));
    expect(sent('saveCompensation')[0][1].compensation).toMatchObject({ base: '24.5', payBasis: 'hourly', frequency: 'biweekly', currency: 'USD' });
  });

  it('a salary on file with no frequency opens as Monthly, and saving something else never stores Bi-Weekly', async () => {
    // The server reads a salary with no frequency as monthly; the box used to open on Bi-Weekly.
    await open(pay({ base: '7500', payBasis: 'salary', currency: 'USD' }));
    expect(screen.getByLabelText('Pay Frequency').value).toBe('monthly');
    expect(saveBtn().disabled).toBe(true);   // nothing changed by opening it
    fireEvent.change(screen.getByLabelText('Full Day Hours'), { target: { value: '7.5' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('saveCompensation').length).toBe(1));
    const { compensation } = sent('saveCompensation')[0][1];
    expect(compensation.fullDayHours).toBe('7.5');
    // The locked three go back as they are stored: the frequency the record never had is left out.
    expect('frequency' in compensation).toBe(false);
    expect(compensation).toMatchObject({ base: '7500', payBasis: 'salary', currency: 'USD' });
  });

  it('a stored frequency goes back as it is stored', async () => {
    await open(pay({ base: '3000', payBasis: 'salary', currency: 'INR', frequency: 'semimonthly' }));
    expect(screen.getByLabelText('Pay Frequency').value).toBe('semimonthly');
    fireEvent.change(screen.getByLabelText('Full Day Hours'), { target: { value: '9' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('saveCompensation').length).toBe(1));
    expect(sent('saveCompensation')[0][1].compensation).toMatchObject({ base: '3000', payBasis: 'salary', currency: 'INR', frequency: 'semimonthly' });
  });

  it('a document that expires today says today', async () => {
    const { default: ComplianceTab } = await import('./ComplianceTab');
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    render(<ComplianceTab e={{ ...ANA, compliance: { expiryDate: today } }} onSaved={() => {}} toastErr={vi.fn()} />);
    const text = screen.getByText('Doc Expiry').parentElement.textContent;
    expect(text).toMatch(/, today$/);
    expect(text).not.toMatch(/in 0 days/);
  });
});

describe('B. Account Type', () => {
  const NOTE = 'External and guest people can be kept to specific companies on the Access tab.';
  const open = async (e = ANA) => {
    const { default: OverviewTab } = await import('./OverviewTab');
    answers.updateEmployee = { ...e };
    render(<OverviewTab e={e} employees={[e]} canEdit viewerEmail={role.email} onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
    edit(0);
    return screen.getByLabelText('Account Type');
  };

  it('an Administrator changes it for someone below them', async () => {
    const box = await open();
    expect(box.disabled).toBe(false);
    expect(screen.getByText(NOTE)).toBeTruthy();
  });

  it('below Administrator it is read only, with the current value and why', async () => {
    role.level = 3;
    const box = await open({ ...ANA, identityType: 'guest' });
    expect(box.disabled).toBe(true);
    expect(box.value).toBe('guest');
    expect(screen.getByText('Only an Administrator changes Account Type.')).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it.each(['admin', 'super'])('an Administrator may not change it for a person whose tier is %s; a Super Administrator may', async (tier) => {
    const box = await open({ ...ANA, tier });
    expect(box.disabled).toBe(true);
    expect(screen.getByText("Only a Super Administrator changes an Administrator's Account Type.")).toBeTruthy();
    cleanup();
    role.level = 5;
    expect((await open({ ...ANA, tier })).disabled).toBe(false);
  });

  it('nobody changes their own, a Super Administrator included', async () => {
    role.level = 5; role.email = 'ana@x.com';
    const box = await open({ ...ANA, workEmail: 'Ana@X.com', tier: 'super' });
    expect(box.disabled).toBe(true);
    expect(screen.getByText("You can't change your own Account Type.")).toBeTruthy();
  });

  it('is sent only when it changed', async () => {
    const box = await open();
    fireEvent.change(screen.getByLabelText('Job Title'), { target: { value: 'Analyst' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    expect(sent('updateEmployee')[0][1]).toEqual({ job_title: 'Analyst' });
    cleanup(); calls.length = 0;
    await open();
    fireEvent.change(screen.getByLabelText('Account Type'), { target: { value: 'guest' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    expect(sent('updateEmployee')[0][1]).toEqual({ identity_type: 'guest' });
    expect(box).toBeTruthy();
  });
});

describe('C. The national ID is its last four', () => {
  const RAY = { ...ANA, personal: { nationalIdLast4: '1234', gender: '' } };
  const show = async (e = RAY, props = {}) => {
    const { default: OverviewTab } = await import('./OverviewTab');
    answers.updateEmployee = { ...e };
    const toastErr = vi.fn();
    const view = render(<OverviewTab e={e} employees={[e]} canEdit onSaved={() => {}} toastOk={vi.fn()} toastErr={toastErr} {...props} />);
    return { toastErr, OverviewTab, ...view };
  };
  const idFact = () => screen.getByText('National ID').parentElement;

  it('reads masked, Show asks the server for the whole number and Hide puts the dots back', async () => {
    answers.revealPersonSecret = { value: '123-45-1234' };
    await show();
    expect(idFact().textContent).toContain('•••• 1234');
    expect(sent('revealPersonSecret').length).toBe(0);   // nothing is asked for until Show
    fireEvent.click(screen.getByRole('button', { name: 'Show National ID' }));
    expect(await within(idFact()).findByText('123-45-1234')).toBeTruthy();
    expect(sent('revealPersonSecret')).toEqual([['e1', { what: 'nationalId' }]]);
    expect(idFact().textContent).not.toContain('••••');
    fireEvent.click(screen.getByRole('button', { name: 'Hide National ID' }));
    expect(idFact().textContent).toContain('•••• 1234');
    expect(within(idFact()).queryByText('123-45-1234')).toBeNull();
    // Each Show is its own ask (the server records each one).
    fireEvent.click(screen.getByRole('button', { name: 'Show National ID' }));
    await within(idFact()).findByText('123-45-1234');
    expect(sent('revealPersonSecret').length).toBe(2);
  });

  it('a refusal is toasted in the server\'s words and the number stays masked', async () => {
    fails.revealPersonSecret = 'Not while acting as someone else.';
    const { toastErr } = await show();
    fireEvent.click(screen.getByRole('button', { name: 'Show National ID' }));
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Not while acting as someone else.'));
    expect(idFact().textContent).toContain('•••• 1234');
    expect(screen.getByRole('button', { name: 'Show National ID' })).toBeTruthy();
  });

  it('a number that is showing is hidden again when the page is drawn for another person', async () => {
    answers.revealPersonSecret = { value: '123-45-1234' };
    const { OverviewTab, rerender } = await show();
    fireEvent.click(screen.getByRole('button', { name: 'Show National ID' }));
    await within(idFact()).findByText('123-45-1234');
    const bo = { ...ANA, id: 'e2', firstName: 'Bo', workEmail: 'bo@x.com', personal: { nationalIdLast4: '9999' } };
    rerender(<OverviewTab e={bo} employees={[bo]} canEdit onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
    expect(idFact().textContent).toContain('•••• 9999');
    expect(screen.queryByText('123-45-1234')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show National ID' })).toBeTruthy();
  });

  it('none on file is said the usual way, with no Show', async () => {
    await show({ ...ANA, personal: { nationalIdLast4: '' } }, { compact: true });
    expect(screen.getByText(/^Nothing on file yet: .*national ID/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show National ID' })).toBeNull();
  });

  it('the box starts empty, and a save that never touched it sends no number', async () => {
    await show();
    edit(2);
    const box = screen.getByLabelText('National ID / SSN / Aadhaar');
    expect(box.value).toBe('');
    expect(box.getAttribute('placeholder')).toBe('Ending 1234 - type to replace');
    expect(saveBtn().disabled).toBe(true);   // an untouched empty box is no change
    fireEvent.change(screen.getByLabelText('Gender'), { target: { value: 'Female' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    expect(sent('updateEmployee')[0][1]).toEqual({ personal: { gender: 'Female' } });
  });

  it('a typed one is sent to replace it, and spaces alone are not', async () => {
    await show();
    edit(2);
    fireEvent.change(screen.getByLabelText('National ID / SSN / Aadhaar'), { target: { value: '   ' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(screen.queryByLabelText('National ID / SSN / Aadhaar')).toBeNull());
    expect(sent('updateEmployee').length).toBe(0);
    edit(2);
    fireEvent.change(screen.getByLabelText('National ID / SSN / Aadhaar'), { target: { value: '999-88-7777' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    expect(sent('updateEmployee')[0][1]).toEqual({ personal: { nationalId: '999-88-7777' } });
  });

  it('Remove marks it, Undo takes the mark back, and a marked save sends ""', async () => {
    await show();
    edit(2);
    const box = () => screen.getByLabelText('National ID / SSN / Aadhaar');
    fireEvent.change(box(), { target: { value: '999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove National ID' }));
    expect(box().disabled).toBe(true);
    expect(box().value).toBe('');
    expect(box().getAttribute('placeholder')).toBe('Will be removed on save');
    expect(saveBtn().disabled).toBe(false);
    const undo = screen.getByRole('button', { name: 'Undo Remove National ID' });
    expect(undo.textContent).toBe('Undo');
    fireEvent.click(undo);
    expect(box().disabled).toBe(false);
    expect(box().getAttribute('placeholder')).toBe('Ending 1234 - type to replace');
    expect(saveBtn().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Remove National ID' }));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    expect(sent('updateEmployee')[0][1]).toEqual({ personal: { nationalId: '' } });
  });

  it('with none on file the box keeps its old placeholder and has no Remove', async () => {
    await show({ ...ANA, personal: {} });
    edit(2);
    expect(screen.getByLabelText('National ID / SSN / Aadhaar').getAttribute('placeholder')).toBe('stored securely, shown masked');
    expect(screen.queryByRole('button', { name: 'Remove National ID' })).toBeNull();
  });
});

describe('C. A bank account number is its last four', () => {
  const B1 = { id: 'b1', bankName: 'First Bank', holder: 'Ana Ray', routingOrIfsc: '021000021', type: 'checking', numberLast4: '6789' };
  const B2 = { id: 'b2', bankName: 'Second Bank', holder: 'Ana Ray', routingOrIfsc: '011000015', type: 'savings', numberLast4: '4321' };
  const open = async (bank = [B1, B2]) => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = { compensation: {}, bank, payroll: {}, rateHistory: [] };
    answers.saveCompensation = { ok: true };
    const toastErr = vi.fn();
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={toastErr} />);
    await screen.findByText('Bank Accounts');
    return { toastErr };
  };
  const row = (name) => screen.getByText(name).parentElement;

  it('reads masked, and Show reveals that one account', async () => {
    answers.revealPersonSecret = (id, q) => ({ value: q.id === 'b1' ? '000111226789' : '999888774321' });
    await open();
    expect(row('First Bank').textContent).toBe('First BankAna Ray · •••• 6789Show · 021000021 · Checking');
    expect(row('Second Bank').textContent).toContain('•••• 4321');
    fireEvent.click(within(row('Second Bank')).getByRole('button', { name: 'Show account number' }));
    expect(await within(row('Second Bank')).findByText('999888774321')).toBeTruthy();
    expect(sent('revealPersonSecret')).toEqual([['e1', { what: 'bank', id: 'b2' }]]);
    // The other account is still its last four.
    expect(row('First Bank').textContent).toContain('•••• 6789');
    fireEvent.click(within(row('Second Bank')).getByRole('button', { name: 'Hide account number' }));
    expect(row('Second Bank').textContent).toContain('•••• 4321');
  });

  it('an account on file is saved by its id with no number', async () => {
    await open([B1]);
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    const number = screen.getByLabelText('Account Number');
    expect(number.value).toBe('');
    expect(number.getAttribute('placeholder')).toBe('Ending 6789 - type to replace');
    // Typed, then cleared: no change at all.
    fireEvent.change(number, { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Account Number'), { target: { value: '' } });
    expect(saveBtn().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Account Holder'), { target: { value: 'Ana M. Ray' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('saveCompensation').length).toBe(1));
    expect(sent('saveCompensation')[0][1].bank).toEqual([{ id: 'b1', bankName: 'First Bank', holder: 'Ana M. Ray', routingOrIfsc: '021000021', type: 'checking' }]);
  });

  it('a number typed over one on file is sent with its id', async () => {
    await open([B1]);
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    fireEvent.change(screen.getByLabelText('Account Number'), { target: { value: '555000111' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('saveCompensation').length).toBe(1));
    expect(sent('saveCompensation')[0][1].bank).toEqual([{ id: 'b1', bankName: 'First Bank', holder: 'Ana Ray', routingOrIfsc: '021000021', type: 'checking', number: '555000111' }]);
  });

  it('a new account needs its number', async () => {
    const { toastErr } = await open([B1]);
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add Bank Account/ }));
    const boxes = screen.getAllByLabelText('Account Number');
    expect(boxes[1].getAttribute('placeholder')).toBeNull();
    fireEvent.change(screen.getAllByLabelText('Bank Name')[1], { target: { value: 'Third Bank' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Enter the account number for the new bank account.'));
    expect(sent('saveCompensation').length).toBe(0);
    fireEvent.change(screen.getAllByLabelText('Account Number')[1], { target: { value: '777000222' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('saveCompensation').length).toBe(1));
    const { bank } = sent('saveCompensation')[0][1];
    expect(bank[0]).toEqual({ id: 'b1', bankName: 'First Bank', holder: 'Ana Ray', routingOrIfsc: '021000021', type: 'checking' });
    expect(bank[1]).toEqual({ holder: '', bankName: 'Third Bank', number: '777000222', routingOrIfsc: '', type: 'checking' });
  });

  it('removing an account works as before', async () => {
    await open([B1, B2]);
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove bank account 1' }));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('saveCompensation').length).toBe(1));
    expect(sent('saveCompensation')[0][1].bank).toEqual([{ id: 'b2', bankName: 'Second Bank', holder: 'Ana Ray', routingOrIfsc: '011000015', type: 'savings' }]);
  });
});
