import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

// The person record rebuilt (Neil, 11/03/2026): each tab edits its own fields
// in place - Edit turns them on, one Save row at the foot saves them through
// the existing routes, Discard Changes puts the record back - and leaving a
// tab with unsaved edits asks first. Time & Scheduling carries the On the
// Schedule switch; the PAN is read only on Pay (Compliance, on Documents, is its
// one editable home). A manager sees the same read-only strip as before.

const LEO = { id: 'e2', firstName: 'Leo', lastName: 'Low', workEmail: 'leo@x.com', managerEmail: 'mia@x.com', status: 'active',
  jobTitle: 'Tech', company: 'co1', department: 'Ops', identityType: 'internal', employmentType: 'full_time', startDate: '2025-01-06',
  compliance: { workAuth: 'citizen', pan: 'ABCDE1234F' }, contractor: {}, personal: {}, onSchedule: true };
const MIA = { id: 'e1', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com', status: 'active',
  jobTitle: 'Lead', company: 'co1', identityType: 'internal', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} };

// Left, and still carrying Mia as the manager on record.
const GIL = { ...LEO, id: 'e3', firstName: 'Gil', lastName: 'Gone', workEmail: 'gil@x.com', status: 'offboarded' };

const role = { team: false };
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => (role.team
    ? { hrTeam: true, hrScope: [], can: () => false, canAccessModule: () => true, myEmail: 'val@x.com',
      myRole: 'supervisor', myGrantedModules: new Map([['hr', 'editor']]), isExternal: false }
    : { hrTeam: false, hrScope: null, can: () => true, canAccessModule: () => true, myEmail: 'hr@x.com',
      myRole: 'administrator', myGrantedModules: new Map([['hr', 'owner']]), isExternal: false }),
}));
// The person's PAN and country on Pay (GSTIN / PAN are India-only, 11/12/2026).
const pay = vi.hoisted(() => ({ pan: 'ABCDE1234F', country: '' }));
const confirm = vi.fn(() => Promise.resolve(true));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: (...a) => confirm(...a), alert: () => Promise.resolve(), prompt: () => Promise.resolve(null), undo: () => {} } }));

const updateEmployee = vi.fn((id, body) => Promise.resolve({ ...LEO, ...(body.job_title ? { jobTitle: body.job_title } : {}) }));
const setOnSchedule = vi.fn((email, on) => Promise.resolve({ email, on, openedShiftIds: ['s1', 's2'], openedCount: 2 }));
vi.mock('../api', () => {
  const data = {
    getEmployees: [LEO, MIA, GIL], getEntities: [{ id: 'co1', name: 'Greens Co' }],
    get getCompensation() {
      return { compensation: { base: 5200, currency: 'USD', payBasis: 'salary', frequency: 'monthly', benefits: [] },
        bank: [], payroll: { country: pay.country }, rateHistory: [], gstin: '', pan: pay.pan };
    },
    getWorkersCompRates: { rates: [], history: [] },
    getGeofence: { geofence: { mode: 'onsite' }, lastPunchLocation: null, workSites: [] },
    timeSchedule: { usual: {}, shifts: [], groups: [] },
  };
  const api = new Proxy({}, {
    get: (_, key) => {
      if (key === 'updateEmployee') return updateEmployee;
      if (key === 'setOnSchedule') return setOnSchedule;
      if (key === 'perfMe') return () => Promise.reject(new Error('403'));
      return () => Promise.resolve(key in data ? data[key] : []);
    },
  });
  return { api, default: api };
});

beforeEach(() => { role.team = false; pay.pan = 'ABCDE1234F'; pay.country = ''; });
afterEach(() => { cleanup(); updateEmployee.mockClear(); setOnSchedule.mockClear(); confirm.mockClear(); confirm.mockImplementation(() => Promise.resolve(true)); });

const rowOf = (name) => screen.getAllByText(name).find(el => el.closest('.ppl-reg-name'));
async function openLeo() {
  const { default: HR } = await import('../views/HR');
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  render(<QueryClientProvider client={new QueryClient()}><HR activeSub="hr-people" onSubChange={() => {}} /></QueryClientProvider>);
  await screen.findAllByText('Leo Low');
  fireEvent.click(rowOf('Leo Low'));
  await screen.findByRole('button', { name: 'Time & Scheduling' });
}
const tabNames = () => [...screen.getByRole('button', { name: 'Time & Scheduling' }).parentElement.querySelectorAll(':scope > button')].map(b => b.textContent.trim());
// The record's own tab, not the module's header tab of the same name
// (Performance is both since 12/23/2026).
const tab = (name) => fireEvent.click(screen.getAllByRole('button', { name }).find(b => !b.classList.contains('module-tab-inline-btn')));

describe('Person record - HR', () => {
  it('shows the tabs in the new order, with no More Details or Work Mode tab', async () => {
    await openLeo();
    // Neil, 12/10/2026: Pay before Time, Performance its own tab, Documents last.
    // Neil, 12/16/2026: Job is part of Overview; Work Logs and Checklists are tabs of their own.
    expect(tabNames()).toEqual(['Overview', 'Pay', 'Time & Scheduling', 'Work Logs', 'Access', 'Performance', 'Assets', 'Checklists', 'Documents']);
    // One page: Job, Contact and Personal Details. More Details is drawn only when the
    // company has extra fields (Neil, 12/27/2026: an empty section is not drawn).
    for (const t of ['Job', 'Contact', 'Personal Details']) expect(screen.getByRole('heading', { name: t })).toBeTruthy();
    // The heading stands while the fields load, then goes: wait for it.
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'More Details' })).toBeNull());
    expect(screen.queryByText('Office & Contact')).toBeNull();
  }, 30000);

  it('opens Performance as its own tab, a refusal reading as one plain line (Neil, 12/10/2026)', async () => {
    await openLeo();
    tab('Performance');
    expect(await screen.findByText('Their performance is open to their reporting line and HR.')).toBeTruthy();
  }, 30000);

  it("the module's top bar reads People, Time, Hiring, Incidents, Performance, Offboarding, Checklists, Analytics, Reports (Neil, 12/10/2026 and 12/23/2026)", async () => {
    await openLeo();
    const order = ['People', 'Time', 'Hiring', 'Incidents', 'Performance', 'Offboarding', 'Checklists', 'Analytics', 'Reports', 'Tools'];
    const seen = screen.getAllByRole('button').map(b => b.textContent.trim()).filter(x => order.includes(x));
    expect([...new Set(seen)]).toEqual(order);
  }, 30000);

  it('Job: Edit, change a field, Save calls the update once with only that field', async () => {
    await openLeo();
    expect(screen.queryByLabelText('Status')).toBeNull();   // status is the header's Change Status, never typed
    // Overview edits per section: the first Edit is Job's.
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[0]);
    expect(screen.getByRole('button', { name: /^Save$/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Job Title'), { target: { value: 'Senior Tech' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(updateEmployee).toHaveBeenCalledTimes(1));
    expect(updateEmployee).toHaveBeenCalledWith('e2', { job_title: 'Senior Tech' });
    await waitFor(() => expect(screen.queryByLabelText('Job Title')).toBeNull());   // back to reading
  }, 30000);

  it('Discard Changes puts the record back and saves nothing', async () => {
    await openLeo();
    // Overview edits per section: Job, Contact, Personal Details.
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[1]);
    fireEvent.change(screen.getByLabelText('Personal Email'), { target: { value: 'leo.new@gmail.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }));
    expect(screen.queryByLabelText('Personal Email')).toBeNull();
    expect(screen.queryByText('leo.new@gmail.com')).toBeNull();
    expect(updateEmployee).not.toHaveBeenCalled();
  }, 30000);

  it('asks before leaving a tab with unsaved edits, and stays when told to', async () => {
    await openLeo();
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[0]);
    fireEvent.change(screen.getByLabelText('Designation'), { target: { value: 'Field' } });
    confirm.mockImplementation(() => Promise.resolve(false));
    tab('Pay');
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toMatch(/unsaved changes on Overview/);
    expect(screen.getByLabelText('Designation').value).toBe('Field');
  }, 30000);

  it('On the Schedule: turning it off asks, calls setOnSchedule and says how many shifts opened', async () => {
    await openLeo();
    tab('Time & Scheduling');
    const sw = screen.getByRole('switch', { name: 'On the Schedule' });
    expect(sw.checked).toBe(true);
    expect(screen.getByText('Shows on the shift planner, can be given shifts and is checked for Late.')).toBeTruthy();
    fireEvent.click(sw);
    await waitFor(() => expect(setOnSchedule).toHaveBeenCalledWith('leo@x.com', false));
    expect(confirm.mock.calls[0][0]).toBe('Take Leo Low off the schedule? Their upcoming shifts become open slots. You can put them back any time.');
    expect(await screen.findByText('Leo Low is off the schedule - 2 shifts are now open slots')).toBeTruthy();
    expect(screen.getByText('Off the Schedule')).toBeTruthy();   // the header says so, plain text
    expect(screen.getByRole('switch', { name: 'On the Schedule' }).checked).toBe(false);
  }, 30000);

  it('Pay shows the PAN read only, with Edit in Compliance', async () => {
    await openLeo();
    tab('Pay');
    const pan = await screen.findByTestId('pay-pan');
    expect(within(pan).getByText('••••••234F')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    expect(screen.queryByLabelText(/^PAN/)).toBeNull();   // no PAN box on Pay
    fireEvent.click(within(pan).getByRole('button', { name: 'Edit in Compliance' }));
    // Untouched edit: no question, straight to Compliance.
    fireEvent.click(await screen.findByRole('button', { name: /^Edit$/ }));
    expect(screen.getByLabelText('PAN (India)').value).toBe('ABCDE1234F');
  }, 30000);

  it('Pay offers no GSTIN or PAN to a person in the US with none on file', async () => {
    pay.pan = ''; pay.country = 'US';
    await openLeo();
    tab('Pay');
    await screen.findByText('Bank Accounts');
    expect(screen.queryByTestId('pay-pan')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    expect(screen.queryByLabelText('GSTIN')).toBeNull();
  }, 30000);

  it('Pay offers the GSTIN to a person in India', async () => {
    pay.pan = ''; pay.country = 'IN';
    await openLeo();
    tab('Pay');
    expect(await screen.findByTestId('pay-pan')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    expect(screen.getByLabelText('GSTIN')).toBeTruthy();
  }, 30000);

  it('Actions opens for a person not yet provisioned (no M365 id), with one divider before the red items', async () => {
    await openLeo();   // LEO has no m365Id: the Push / Resend items drop out, nothing crashes
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    const menu = await screen.findByRole('menu', { name: 'Actions' });
    expect(within(menu).getByRole('menuitem', { name: 'Change Status' })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /Microsoft 365/ })).toBeNull();
    expect(within(menu).getAllByRole('separator').length).toBe(1);
    expect(within(menu).getByRole('menuitem', { name: 'Offboard' })).toBeTruthy();
  }, 30000);
});

describe('Person record - a manager on their team', () => {
  it('sees the same read-only strip, Job read only, the switch off limits', async () => {
    role.team = true;
    await openLeo();
    expect(tabNames()).toEqual(['Overview', 'Time & Scheduling', 'Work Logs', 'Access', 'Performance', 'Assets']);
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull();
    expect(screen.getAllByText('Tech').length).toBeGreaterThan(0);   // the job reads on Overview
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change Status' })).toBeNull();
    tab('Time & Scheduling');
    expect(screen.getByRole('switch', { name: 'On the Schedule' }).disabled).toBe(true);
  }, 30000);
});

describe('People list and direct reports (Neil, 12/23/2026)', () => {
  beforeEach(() => localStorage.clear());

  it('leaves people who left out of Direct Reports, on the Overview and in the summary line', async () => {
    await openLeo();
    fireEvent.click(screen.getByRole('button', { name: /^Next Person/ }));   // Leo Low, then Mia Mid, by name
    const value = (await screen.findByText('Direct Reports')).nextElementSibling;
    expect(value.textContent).toBe('Leo Low');
    expect(screen.getByText('1 direct report')).toBeTruthy();
  }, 60000);

  // The list is a page of its own since 12/27/2026 (Neil: "build round 1"): the
  // strip beside the record and its fold to pictures are gone.
  it('a search nobody matches says so and keeps the words; a person opens on a page of their own', async () => {
    const { default: HR } = await import('../views/HR');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    render(<QueryClientProvider client={new QueryClient()}><HR activeSub="hr-people" onSubChange={() => {}} /></QueryClientProvider>);
    await screen.findAllByText('Leo Low');
    const box = () => screen.queryByPlaceholderText('Search people…');
    fireEvent.change(box(), { target: { value: 'zzz' } });
    expect(await screen.findByText(/^Nobody matches\./)).toBeTruthy();
    expect(box().value).toBe('zzz');
    fireEvent.click(screen.getByRole('button', { name: 'Clear Filters' }));
    fireEvent.click(rowOf('Mia Mid'));
    expect(await screen.findByText('1 direct report')).toBeTruthy();
    expect(box()).toBeNull();                                        // the list is not on a person's page
    expect(screen.queryByRole('table', { name: 'People' })).toBeNull();
  }, 60000);
});
