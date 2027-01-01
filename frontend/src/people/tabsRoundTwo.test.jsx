import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

// A person's tabs, round 2 (Neil, 12/27-28/2026): Pay, Time & Scheduling and
// Documents' Right to Work read in Overview's language. Looks only - what is stored and who may see it did
// not change - so these pin the words and the one new control.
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
vi.mock('../stepup/StepUp', () => ({ ensureStepUp: () => Promise.resolve({ ok: true }), isStepUpRequired: () => false, StepUpNeeded: () => null }));
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => (x) => x }));
vi.mock('../components/MealWaiverCard', () => ({ default: () => null }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: () => Promise.resolve(true), alert: () => Promise.resolve() } }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, canAccessModule: () => true, can: () => true, myEmail: 'hr@x.com' }),
}));

afterEach(() => { cleanup(); calls.length = 0; for (const k of Object.keys(answers)) delete answers[k]; });
const sent = (key) => calls.filter(([k]) => k === key).map(([, a]) => a);
const ANA = { id: 'e1', firstName: 'Ana', lastName: 'Ray', workEmail: 'ana@x.com', identityType: 'internal', onSchedule: true, personal: {}, contractor: {} };

describe('Pay, as read', () => {
  const pay = (over = {}) => ({
    compensation: { base: '24.5', payBasis: 'hourly', currency: 'USD', frequency: 'biweekly', effectiveDate: '2026-06-01' },
    bank: [], payroll: { overtimeRule: 'ca', fullDayHours: 8 },
    rateHistory: [
      { id: 'h2', base: 24.5, payBasis: 'hourly', currency: 'USD', effectiveDate: '2026-06-01', changedBy: 'hr@x.com', changedAt: '2026-05-28T18:00:00+00:00' },
      { id: 'h1', base: 21, payBasis: 'hourly', currency: 'USD', effectiveDate: '' },
    ],
    ...over,
  });

  it('says the pay the way a person would, cents included', async () => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = pay();
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const label = await screen.findByText('Base Pay');
    expect(label.parentElement.textContent).toContain('$24.50 an hour');
    expect(screen.queryByText(/\$24\.5 /)).toBeNull();
    // A whole amount stays whole, and a salary says its period.
    cleanup();
    answers.getCompensation = pay({ compensation: { base: '7500', payBasis: 'salary', currency: 'USD', frequency: 'monthly' }, rateHistory: [] });
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    expect((await screen.findByText('Base Pay')).parentElement.textContent).toContain('$7,500 a month');
  });

  it('pay history is three plain columns, the rate in force marked today', async () => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = pay();
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const table = (await screen.findByText('Pay History')).closest('div').parentElement.querySelector('table');
    expect([...table.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['Pay', 'From', 'Changed By']);
    const rows = [...table.querySelectorAll('tbody tr')];
    expect(rows[0].textContent).toContain('$24.50 an hour - today');
    expect(rows[0].textContent).toContain('06/01/2026');
    expect(rows[1].textContent).toContain('$21 an hour');
    expect(rows[1].textContent).toContain('The start');
    // No heading in capitals (the 11/17 rule).
    for (const th of table.querySelectorAll('th')) expect(th.style.textTransform).not.toBe('uppercase');
  });

  it('the pay rules are facts beside the pay, and the upload row waits for Upload', async () => {
    const { default: PayTab } = await import('./PayTab');
    answers.getCompensation = pay();
    render(<PayTab employee={ANA} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const side = await screen.findByRole('complementary', { name: /time clock/i });
    expect(within(side).getByText('Overtime Rule')).toBeTruthy();
    expect(within(side).getByText('Full Day Hours')).toBeTruthy();
    expect(within(side).getByText('Time Tracking')).toBeTruthy();
    expect(within(side).getByText('No rate set yet.')).toBeTruthy();
    expect(screen.queryByLabelText('Pay Period')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Upload/ }));
    expect(screen.getByLabelText('Pay Period')).toBeTruthy();
  });
});

describe('Time & Scheduling, as read', () => {
  const sites = [{ id: 's1', name: 'North Yard', radiusM: 150 }, { id: 's2', name: 'South Yard', radiusM: 150 }];
  const gf = (over = {}) => ({ geofence: { mode: 'onsite', workSiteIds: ['s1'], exemptions: {}, ...over }, lastPunchLocation: null, workSites: sites });

  it('work mode is one choice of three, and a pick saves it', async () => {
    const { default: TimeTab } = await import('./TimeTab');
    answers.getGeofence = gf();
    answers.setGeofence = (id, body) => ({ geofence: { ...gf().geofence, ...body } });
    render(<TimeTab e={ANA} canEdit toastOk={vi.fn()} toastErr={vi.fn()} />);
    const group = await screen.findByRole('radiogroup', { name: 'Work mode' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['On-Site', 'Remote', 'Hybrid']);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    // One sentence for the mode picked - not three paragraphs.
    expect(screen.getByText(/Punches are expected at a company location/)).toBeTruthy();
    expect(screen.queryByText(/May punch from anywhere/)).toBeNull();
    fireEvent.click(radios[2]);
    await waitFor(() => expect(sent('setGeofence').length).toBe(1));
    expect(sent('setGeofence')[0]).toEqual(['e1', { mode: 'hybrid' }]);
  });

  it('their locations are plain rows, and a remote person has none listed', async () => {
    const { default: TimeTab } = await import('./TimeTab');
    answers.getGeofence = gf();
    render(<TimeTab e={ANA} canEdit toastOk={vi.fn()} toastErr={vi.fn()} />);
    expect(await screen.findByText("Ana's Locations")).toBeTruthy();
    expect(screen.getByText('North Yard')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove North Yard' })).toBeTruthy();
    // Several in one go (Neil, 12/28/2026): the list stays open and closing it saves once.
    answers.setGeofence = (id, body) => ({ ...gf().geofence, workSiteIds: body.work_site_ids });
    fireEvent.click(screen.getByRole('button', { name: "Ana's locations: 1 of 2 locations" }));
    fireEvent.click(screen.getByRole('option', { name: /South Yard/ }));
    expect(sent('setGeofence').length).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(sent('setGeofence')).toEqual([['e1', { work_site_ids: ['s1', 's2'] }]]));
    expect(await screen.findByRole('button', { name: 'Remove South Yard' })).toBeTruthy();
    cleanup();
    answers.getGeofence = gf({ mode: 'remote' });
    render(<TimeTab e={ANA} canEdit toastOk={vi.fn()} toastErr={vi.fn()} />);
    await screen.findByRole('radiogroup', { name: 'Work mode' });
    expect(screen.queryByText("Ana's Locations")).toBeNull();
  });

  it('the sections are Where They Work, Schedule, Time Clock, with Time Off beside them', async () => {
    const { default: TimeTab } = await import('./TimeTab');
    answers.getGeofence = gf();
    const { container } = render(<TimeTab e={ANA} canEdit toastOk={vi.fn()} toastErr={vi.fn()} />);
    await screen.findByRole('radiogroup', { name: 'Work mode' });
    const main = container.querySelector('.pr-ov-main');
    expect([...main.querySelectorAll('.pr-ov-head h3')].map((h) => h.textContent)).toEqual(['Where They Work', 'Schedule', 'Time Clock']);
    expect(within(screen.getByRole('complementary', { name: 'Time off' })).getByText('Time Off')).toBeTruthy();
    // No label in capitals, no boxed tile for a mode.
    expect(container.querySelector('.acc-grid')).toBeNull();
    for (const el of container.querySelectorAll('*')) expect(el.style.textTransform).not.toBe('uppercase');
  });
});

describe('Right to Work and Consents, as read', () => {
  it('nothing on file is one line each, never rows of Not set', async () => {
    const { default: ComplianceTab } = await import('./ComplianceTab');
    render(<ComplianceTab e={{ ...ANA, compliance: {} }} canEdit onSaved={() => {}} toastErr={vi.fn()} />);
    expect(screen.getByText('Nothing on file yet: work authorization, document, issued, doc expiry.')).toBeTruthy();
    expect(screen.getByText('Not on file: background check, data processing, handbook.')).toBeTruthy();
    expect(screen.queryByText('Not set')).toBeNull();
    expect(screen.getByRole('button', { name: /^Edit$/ })).toBeTruthy();
  });

  it('what is on file reads as facts, and the consents as two sentences', async () => {
    const { default: ComplianceTab } = await import('./ComplianceTab');
    const e = { ...ANA, compliance: { workAuth: 'work_visa', docType: 'visa', docNumberLast4: '1B22', issueDate: '2024-02-01', status: 'verified',
      consents: { bgCheck: true, dataProcessing: true, handbook: false } } };
    render(<ComplianceTab e={e} canEdit onSaved={() => {}} toastErr={vi.fn()} />);
    expect(screen.getByText('Work Authorization').parentElement.textContent).toContain('Work Visa - verified');
    expect(screen.getByText('Document').parentElement.textContent).toMatch(/Visa ·•••• 1B22Show$/);   // never the whole number
    expect(screen.getByText('Issued').parentElement.textContent).toContain('02/01/2024');
    expect(screen.getByText('Not on file: doc expiry.')).toBeTruthy();
    expect(screen.getByText('On file: background check, data processing.')).toBeTruthy();
    expect(screen.getByText('Not on file: handbook.')).toBeTruthy();
  });

  it('Edit still opens the same six fields and three tick boxes', async () => {
    const { default: ComplianceTab } = await import('./ComplianceTab');
    render(<ComplianceTab e={{ ...ANA, compliance: {} }} canEdit onSaved={() => {}} toastErr={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    for (const name of ['Work Authorization', 'Document Type', 'Document Number', 'Issue Date', 'Expiry Date', 'Verification Status']) expect(screen.getByText(name)).toBeTruthy();
    for (const name of ['Background check consent', 'Data processing consent', 'Handbook acknowledgment']) expect(screen.getByLabelText(name)).toBeTruthy();
  });
});
