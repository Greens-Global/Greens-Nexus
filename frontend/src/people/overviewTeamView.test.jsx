import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// A manager's team view (Neil, 12/29/2026): the server sends a trimmed person -
// `personal` holds only the emergency contact, `personalEmail` and `notes`
// are "", and a status history entry carries no `reason`. Overview leaves the
// withheld fields out; it never says they are missing.

vi.mock('../api', () => {
  const api = new Proxy({}, { get: () => () => Promise.resolve([]) });
  return { api, default: api };
});
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: true, canAccessModule: () => true, can: () => true, myLevel: 3, myEmail: 'lead@x.com' }),
}));

const { default: OverviewTab } = await import('./OverviewTab');
const { default: StatusChangeSheet } = await import('./StatusChangeSheet');
afterEach(cleanup);

// What a manager is sent for one of their people.
const TRIMMED = {
  id: 'e1', firstName: 'Ana', lastName: 'Ray', workEmail: 'ana@x.com', identityType: 'internal', workCountry: 'US', contractor: {},
  jobTitle: 'Analyst', phone: '9494003330', personalEmail: '', notes: '',
  personal: { emergency: { name: 'Bo Ray', relationship: 'Brother', phone: '9494003333', email: '' } },
};
const WITHHELD = /date of birth|gender|national id|current address|permanent address|personal email/i;
const show = (e, props = {}) => render(<OverviewTab e={e} employees={[e]} compact onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} {...props} />);
const section = (name) => screen.getByRole('region', { name });

describe('Overview for a manager', () => {
  it('Personal Details is the emergency contact, and nothing withheld is said to be missing', () => {
    show(TRIMMED, { teamView: true });
    const personal = section('Personal Details');
    expect(personal.textContent).toBe('Personal DetailsEmergency ContactBo Ray (Brother) - +1 (949) 400-3333');
    expect(document.body.textContent).not.toMatch(WITHHELD);
    expect(document.body.textContent).not.toMatch(/undefined|null/);
  });

  it('Contact leaves Personal Email out altogether', () => {
    show(TRIMMED, { teamView: true });
    const contact = section('Contact');
    expect(contact.textContent).toContain('Work Emailana@x.com');
    expect(contact.textContent).toContain('+1 (949) 400-3330');
    expect(contact.textContent).not.toMatch(/personal email/i);
    // What a manager IS sent and is truly not on file is still said.
    expect(contact.textContent).toContain('Not on file: work phone, office, work address.');
  });

  it('no emergency contact is one line of its own, and still no withheld field', () => {
    show({ ...TRIMMED, personal: {} }, { teamView: true });
    expect(section('Personal Details').textContent).toBe('Personal DetailsNothing on file yet: emergency contact.');
    expect(document.body.textContent).not.toMatch(WITHHELD);
  });

  it('reads the same without the compact page: one cell, the emergency contact', () => {
    show(TRIMMED, { teamView: true, compact: false });
    expect(section('Personal Details').textContent).toBe('Personal DetailsEmergency ContactBo Ray (Brother) - +1 (949) 400-3333');
    expect(section('Contact').textContent).not.toMatch(/personal email/i);
  });

  it('offers a manager no Edit, as before', () => {
    show(TRIMMED, { teamView: true });
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull();
  });
});

describe('Overview for HR is unchanged', () => {
  const FULL = { ...TRIMMED, personalEmail: 'ana@home.com', notes: 'Starts on the 5th.',
    personal: { ...TRIMMED.personal, dob: '1990-02-03', gender: 'Female', nationalIdLast4: '1234', currentAddress: '1 Elm St' } };

  it('shows the whole personal record and the personal email', () => {
    show(FULL, { canEdit: true });
    const personal = section('Personal Details').textContent;
    for (const words of ['Date of Birth02/03/1990', 'GenderFemale', '•••• 1234', 'Bo Ray (Brother)', 'Current Address1 Elm St', 'Not on file: permanent address.']) {
      expect(personal).toContain(words);
    }
    expect(section('Contact').textContent).toContain('Personal Emailana@home.com');
    expect(section('Job').textContent).toContain('NotesStarts on the 5th.');
    expect(screen.getAllByRole('button', { name: /^Edit$/ }).length).toBe(3);
  });

  it('still names what is truly not on file', () => {
    show(TRIMMED, { canEdit: true });
    expect(section('Personal Details').textContent).toContain('Not on file: date of birth, gender, national ID, current address, permanent address.');
    expect(section('Contact').textContent).toContain('Not on file: personal email, work phone, office, work address.');
  });
});

describe('a status history with no reasons', () => {
  it('Recent Changes reads the change and its day, with nothing after them', () => {
    const employee = { ...TRIMMED, status: 'active', statusLog: [
      { from: 'onboarding', to: 'active', effectiveDate: '2026-11-02' },
      { from: 'active', to: 'inactive', effectiveDate: '2026-06-01', reason: 'Leave' },
    ] };
    render(<StatusChangeSheet employee={employee} employees={[employee]} onClose={() => {}} onSaved={() => {}} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const rows = screen.getByText('Recent Changes').parentElement.textContent;
    expect(rows).toBe('Recent ChangesOnboarding to Active · 11/02/2026Active to Inactive · 06/01/2026 · Leave');
    expect(rows).not.toMatch(/undefined/);
    fireEvent.change(screen.getByLabelText('New Status'), { target: { value: 'inactive' } });
    expect(document.body.textContent).not.toMatch(/undefined/);
  });
});
