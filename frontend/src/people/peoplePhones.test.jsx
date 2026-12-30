import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { peopleCsv } from './registerModel';

// Telephone numbers read and type one way (Neil, 12/29/2026: "standardize
// telephone numbers everywhere"): the person page and Add Person are the first
// slice. A number is SHOWN as "+1 (555) 123-4567" / "+91 98765 43210" however
// it is stored, typed in the one phone box (components/PhoneField.jsx), and
// what is stored changes only for a number somebody typed.

const calls = [];
const answers = {};
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (...args) => {
      calls.push([key, args]);
      return Promise.resolve(key in answers ? (typeof answers[key] === 'function' ? answers[key](...args) : answers[key]) : []);
    },
  });
  return { api, default: api };
});
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, canAccessModule: () => true, can: () => true, myLevel: 4, myEmail: 'hr@x.com' }),
}));

afterEach(() => { cleanup(); calls.length = 0; for (const k of Object.keys(answers)) delete answers[k]; });
const sent = (key) => calls.filter(([k]) => k === key).map(([, a]) => a);
const saveBtn = () => screen.getAllByRole('button').find((b) => /^Save$/.test(b.textContent.trim()));
const edit = (n) => fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[n]);
const fact = (label) => screen.getByText(label).parentElement;

// As production holds them: ten bare digits, a "+" and digits, typed marks.
const ANA = {
  id: 'e1', firstName: 'Ana', lastName: 'Ray', workEmail: 'ana@x.com', identityType: 'internal', workCountry: 'US', contractor: {},
  phone: '9494003330', officePhone: '+19494003331',
  otherPhones: [{ kind: 'Work Mobile', number: '949.400.3332', hrOnly: false }, { kind: 'Home', number: '949-400-3334 x12', hrOnly: true }],
  personal: { emergency: { name: 'Bo Ray', relationship: 'Brother', phone: '(949) 400-3333', email: '' } },
};

describe('the person page shows every number the one way', () => {
  const show = async (e = ANA) => {
    const { default: OverviewTab } = await import('./OverviewTab');
    answers.updateEmployee = { ...e };
    render(<OverviewTab e={e} employees={[e]} canEdit onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
  };

  it('Mobile, Work, Other Numbers and the emergency contact, however each is stored', async () => {
    await show();
    expect(fact('Mobile Phone').textContent).toBe('Mobile Phone+1 (949) 400-3330');
    expect(fact('Work Phone').textContent).toBe('Work Phone+1 (949) 400-3331');
    expect(fact('Work Mobile').textContent).toContain('+1 (949) 400-3332');
    expect(fact('Emergency Contact').textContent).toBe('Emergency ContactBo Ray (Brother) - +1 (949) 400-3333');
    // A number it does not understand (an extension) is shown exactly as stored.
    expect(fact('Home').textContent).toContain('949-400-3334 x12');
    // The link dials the number with its code.
    expect(within(fact('Mobile Phone')).getByRole('link').getAttribute('href')).toBe('tel:+19494003330');
    expect(within(fact('Work Mobile')).getByRole('link').getAttribute('href')).toBe('tel:+19494003332');
  });

  it('ten bare digits read as an Indian number for a person in India', async () => {
    await show({ ...ANA, workCountry: 'IN', phone: '9876543210', officePhone: '', otherPhones: [], personal: {} });
    expect(fact('Mobile Phone').textContent).toBe('Mobile Phone+91 98765 43210');
  });

  it('opening Edit changes nothing: each number stands in its box with its code, and Save waits', async () => {
    await show();
    edit(1);
    expect(screen.getByLabelText('Mobile Phone').value).toBe('(949) 400-3330');
    expect(screen.getByLabelText('Mobile Phone Country Code').value).toBe('+1');
    expect(screen.getByLabelText('Work Phone').value).toBe('(949) 400-3331');
    expect(screen.getByLabelText('Work Mobile Number').value).toBe('(949) 400-3332');
    // The label still reaches the number box.
    expect(screen.getByLabelText('Mobile Phone').id).toBe('ov-phone');
    expect(screen.getByText('Mobile Phone', { selector: 'label' }).getAttribute('for')).toBe('ov-phone');
    fireEvent.focus(screen.getByLabelText('Mobile Phone')); fireEvent.blur(screen.getByLabelText('Mobile Phone'));
    expect(saveBtn().disabled).toBe(true);
  });

  it('a save sends the standard form for the number that was typed, and no other', async () => {
    await show();
    edit(1);
    fireEvent.change(screen.getByLabelText('Work Phone'), { target: { value: '9494003339' } });
    expect(screen.getByLabelText('Work Phone').value).toBe('(949) 400-3339');
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    // The mobile, still ten bare digits in the record, is not sent.
    expect(sent('updateEmployee')[0][1]).toEqual({ office_phone: '+1 (949) 400-3339' });
  });

  it('a person in India starts an empty number, and a new Other Number, at +91', async () => {
    await show({ ...ANA, workCountry: 'IN', phone: '', officePhone: '', otherPhones: [], personal: {} });
    edit(1);
    expect(screen.getByLabelText('Mobile Phone Country Code').value).toBe('+91');
    expect(screen.getByLabelText('Work Phone Country Code').value).toBe('+91');
    fireEvent.click(screen.getByRole('button', { name: /Add Number/ }));
    expect(screen.getByLabelText('Work Mobile Number Country Code').value).toBe('+91');
    fireEvent.change(screen.getByLabelText('Mobile Phone'), { target: { value: '9876543210' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove Work Mobile' }));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    expect(sent('updateEmployee')[0][1]).toEqual({ phone: '+91 98765 43210' });
  });

  it('the emergency phone is the same box, and only it is sent when it is typed', async () => {
    await show();
    edit(2);
    expect(screen.getByLabelText('Emergency Phone').value).toBe('(949) 400-3333');
    expect(saveBtn().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Emergency Phone'), { target: { value: '9494003344' } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    expect(sent('updateEmployee')[0][1]).toEqual({ personal: { emergency: { phone: '+1 (949) 400-3344' } } });
  });
});

describe('Add Person takes a phone the same way', () => {
  const open = async () => {
    const { default: AddPersonSheet } = await import('./AddPersonSheet');
    answers.createEmployee = { id: 'n1', firstName: 'Cy', workEmail: '' };
    const onSaved = vi.fn();
    render(<AddPersonSheet entities={[{ id: 'co1', name: 'Greens Co', country: 'US' }, { id: 'co2', name: 'Greens India', country: 'IN' }]}
      onClose={() => {}} onSaved={onSaved} toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('First Name *'), { target: { value: 'Cy' } });
    return { onSaved };
  };
  const add = async (onSaved) => {
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    return sent('createEmployee')[0][0];
  };

  it('the number is grouped as it is typed and kept with its code; one left alone stays empty', async () => {
    const { onSaved } = await open();
    expect(screen.getByLabelText('Mobile Phone Country Code').value).toBe('+1');
    fireEvent.change(screen.getByLabelText('Mobile Phone'), { target: { value: '5551234567' } });
    expect(screen.getByLabelText('Mobile Phone').value).toBe('(555) 123-4567');
    fireEvent.click(screen.getByRole('button', { name: /Office, Address and Notes/ }));
    expect(screen.getByLabelText('Work Phone').value).toBe('');
    const body = await add(onSaved);
    expect(body.phone).toBe('+1 (555) 123-4567');
    expect(body.office_phone).toBe('');
  });

  it('the code starts at the company\'s country, and the person\'s own country wins over it', async () => {
    const { onSaved } = await open();
    fireEvent.change(screen.getByLabelText('Company'), { target: { value: 'co2' } });
    expect(screen.getByLabelText('Mobile Phone Country Code').value).toBe('+91');
    fireEvent.change(screen.getByLabelText('Mobile Phone'), { target: { value: '9876543210' } });
    // The person is in the US: a number not typed yet follows that, the one typed keeps its code.
    fireEvent.click(screen.getByRole('button', { name: /Office, Address and Notes/ }));
    fireEvent.change(screen.getByLabelText('Country or Region'), { target: { value: 'US' } });
    expect(screen.getByLabelText('Work Phone Country Code').value).toBe('+1');
    expect(screen.getByLabelText('Mobile Phone Country Code').value).toBe('+91');
    const body = await add(onSaved);
    expect(body.phone).toBe('+91 98765 43210');
  });
});

describe('the list\'s export', () => {
  it('writes the mobile the one way, behind the apostrophe that stops a spreadsheet running it', () => {
    const x = { companyOf: () => 'Greens Co', managerOf: () => '' };
    const row = (e) => peopleCsv([{ firstName: 'Bo', lastName: 'Birch', ...e }], x, () => 'Active').split('\n')[1].split(',')[6];
    expect(row({ phone: '9494003330' })).toBe('"\'+1 (949) 400-3330"');
    expect(row({ phone: '9876543210', workCountry: 'IN' })).toBe('"\'+91 98765 43210"');
    expect(row({ phone: '+19494003330' })).toBe('"\'+1 (949) 400-3330"');
    // Not understood: as stored, and no apostrophe on a cell that does not start a formula.
    expect(row({ phone: '949-400-3330 x12' })).toBe('"949-400-3330 x12"');
    expect(row({ phone: '' })).toBe('""');
  });

  it('guards any cell that starts a formula, and leaves a plain one alone', () => {
    const x = { companyOf: () => '=cmd', managerOf: () => '' };
    const cells = peopleCsv([{ firstName: 'Bo', lastName: 'Birch', jobTitle: '-5', department: '@ops' }], x, () => 'Active').split('\n')[1];
    expect(cells).toBe('"Bo Birch","-5","\'@ops","\'=cmd","","","","","","Active"');
  });
});
