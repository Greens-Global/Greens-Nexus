import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// Offboard's pickers (People review, 12/29/2026): a direct report picked to
// take the team is told where they will report themselves; the leaver is
// never offered their own mailbox; and a change to who gets the mail or the
// tasks clears the Review summary, like every other field.

vi.mock('../tasks/components', async (orig) => ({
  ...(await orig()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value || ''} onChange={e => onChange(e.target.value)} />,
}));

let reports = [];
vi.mock('../api', () => ({
  api: {
    offboardContext: () => Promise.resolve({ reports, rolesHeld: [], today: '2026-12-29', scheduled: null }),
    previewOffboard: (eid, body) => Promise.resolve({
      immediate: false, lastDay: body.inputs.last_day,
      package: true, documents: ['Separation Package'], sendTo: 'dana@x.com', why: 'they still have their work email until their last day',
      recipients: [{ order: 1, role: 'employee', name: 'Dana Lee', email: 'dana@x.com', isSubject: true }],
      unresolved: [], egnyteSubfolder: 'Separation Documents',
    }),
    offboard: () => Promise.resolve({}),
  },
}));
const PEOPLE = [
  { email: 'max@x.com', name: 'Max Stone' }, { email: 'ben@x.com', name: 'Ben Bell' }, { email: 'cy@x.com', name: 'Cy Cole' },
  { email: 'dana@x.com', name: 'Dana Lee' }, { email: 'ann@x.com', name: 'Ann Able' },
];
vi.mock('../lib/queries', () => ({ usePeopleDirectory: () => ({ data: PEOPLE }) }));
vi.mock('./ESign', () => ({ SignModal: () => null, AttachmentPlacer: () => null, MERGE_FIELDS: [['salary', 'Salary']] }));

const { OffboardModal } = await import('./HrPersonActions');
const dana = { id: 'e1', firstName: 'Dana', lastName: 'Lee', jobTitle: 'Controller', workEmail: 'Dana@x.com', personalEmail: 'dana@gmail.com', managerEmail: 'max@x.com' };
const TEAM = [
  { id: 'r1', email: 'ben@x.com', name: 'Ben Bell', kind: 'manager', jobTitle: 'Analyst' },
  { id: 'r2', email: 'cy@x.com', name: 'Cy Cole', kind: 'manager', jobTitle: 'Analyst' },
];

const mount = (employee = dana) => render(<OffboardModal employee={employee} companyName="Greens" onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
// Open a picker by its placeholder: its list is the newest one on the page
// (the form's other pickers and the reason's own <option>s are not it).
const optionsOf = (placeholder) => {
  fireEvent.focus(screen.getByPlaceholderText(placeholder));
  const list = [...document.querySelectorAll('[role="listbox"]:not(.is-closing)')].pop();
  return [...list.querySelectorAll('[role="option"]')];
};
// Who it offers (a person picked lately is listed twice, under Recent).
const offered = (placeholder) => [...new Set(optionsOf(placeholder).map(o => PEOPLE.find(p => o.textContent.startsWith(p.name))?.name))].sort();
const pick = (placeholder, name) => fireEvent.mouseDown(optionsOf(placeholder).find(o => o.textContent.startsWith(name)));

beforeEach(() => { cleanup(); localStorage.clear(); reports = []; });

describe('OffboardModal - who takes the team, the mail and the tasks', () => {
  it('a direct report picked as the new manager is told they will report to the leaver\'s manager', async () => {
    reports = TEAM;
    mount();
    await screen.findByText('2 direct reports: Ben Bell, Cy Cole');
    expect(offered('Who they report to from now on')).toEqual(['Ann Able', 'Ben Bell', 'Cy Cole', 'Max Stone']);   // never Dana herself
    pick('Who they report to from now on', 'Ben Bell');
    expect(screen.getByText('Ben Bell is one of their reports - Ben Bell will report to Max Stone.')).toBeTruthy();
    // Someone outside the team: nothing more to say.
    fireEvent.click(screen.getAllByRole('button', { name: 'Change' })[0]);
    pick('Who they report to from now on', 'Ann Able');
    expect(screen.queryByText(/is one of their reports/)).toBeNull();
  });

  it('says the picked report will have no manager when the leaver has none', async () => {
    reports = TEAM;
    mount({ ...dana, managerEmail: '' });
    await screen.findByText('2 direct reports: Ben Bell, Cy Cole');
    pick('Who they report to from now on', 'Cy Cole');
    expect(screen.getByText('Cy Cole is one of their reports - Cy Cole will have no manager until one is set.')).toBeTruthy();
  });

  it('never offers the leaver their own mailbox, and names the remove button on a trustee', async () => {
    mount();
    await waitFor(() => expect(screen.getByLabelText('Last day')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Remove Max Stone' })).toBeTruthy();
    expect(offered('+ who gets their mail')).toEqual(['Ann Able', 'Ben Bell', 'Cy Cole']);   // not Dana, and not Max who already has it
  });

  it('a change to who gets the mail or the tasks clears the Review summary', async () => {
    mount();
    fireEvent.change(await screen.findByLabelText('Last day'), { target: { value: '2099-01-31' } });
    fireEvent.change(screen.getByDisplayValue('- pick one -'), { target: { value: 'resignation' } });
    const review = async () => {
      await waitFor(() => expect(screen.getByText('Review').closest('button')).not.toBeDisabled());
      fireEvent.click(screen.getByText('Review'));
      await screen.findByText('Schedule Offboarding');
    };
    const cleared = () => { expect(screen.queryByText('Schedule Offboarding')).toBeNull(); expect(screen.getByText('Review')).toBeTruthy(); };

    await review();
    pick('+ who gets their mail', 'Ann Able');                                    // a trustee added
    cleared();
    await review();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ann Able' }));     // a trustee removed
    cleared();
    await review();
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));              // Their Tasks Go To, let go
    cleared();
    await review();
    pick('Blank = their supervisor', 'Cy Cole');                                  // and picked again
    cleared();
  });
});
