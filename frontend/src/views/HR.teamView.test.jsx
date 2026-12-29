import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';

// Managers see their own team in People (Pranshu, 10/06): the Manager tier
// with the People grant sees People, Hiring (in full since 12/08/2026) and
// Time - no Org Chart / Leave / Checklists, no Add Person - and each person's
// profile has read-only tabs (Overview, Job, Time & Scheduling, Access, Assets - seven
// tabs since 11/08/2026): no Pay, Compliance, Documents or Checklist, no Edit. The
// server enforces all of it; this is the matching screen.

const PEOPLE = [
  { id: 'e1', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com', status: 'active',
    jobTitle: 'Lead', company: 'co1', identityType: 'internal', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} },
  { id: 'e2', firstName: 'Leo', lastName: 'Low', workEmail: 'leo@x.com', managerEmail: 'mia@x.com', status: 'active',
    jobTitle: 'Tech', company: 'co1', identityType: 'internal', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} },
];
const ACCESS = { email: 'leo@x.com', tier: 'employee', job_role: { name: 'Technician' }, extra_groups: [],
  modules: [{ module: 'timeclock', level: 'viewer', source: 'Technician', manual: false }] };

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: true, myLevel: 3, hrScope: [], can: () => false, canAccessModule: () => true, myEmail: 'val@x.com',
    myRole: 'supervisor', myGrantedModules: new Map([['hr', 'editor']]), isExternal: false }),
}));
const calls = [];
vi.mock('../api', () => {
  const data = { getEmployees: PEOPLE, getEntities: [{ id: 'co1', name: 'Greens Co' }], getEmployeeAccessRead: ACCESS,
    getCompensation: { compensation: { base: 5200, currency: 'USD', payBasis: 'salary', frequency: 'monthly', benefits: [] },
      bank: [], payroll: {}, rateHistory: [], readOnly: true } };
  const api = new Proxy({}, {
    get: (_, key) => (...args) => { calls.push(key); return Promise.resolve(key in data ? data[key] : []); },
  });
  return { api, default: api };
});

afterEach(() => { cleanup(); calls.length = 0; });

async function renderPeople(activeSub = 'hr-people') {
  const { default: HR } = await import('./HR');
  render(<HR activeSub={activeSub} onSubChange={() => {}} />);
  await screen.findAllByText('Mia Mid');
}

const rowOf = (name) => screen.getAllByText(name).find(el => el.closest('.ppl-reg-name'));

describe('People limited to my team', () => {
  it('shows People and Time only, says it is the team, and no Add Person', async () => {
    await renderPeople();
    expect(screen.getByText('your team only')).toBeTruthy();   // words in the sentence, no chip (12/27/2026)
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();   // no export, audit or removed people for a manager
    expect(screen.queryByRole('button', { name: /Add Person/ })).toBeNull();
    expect(screen.getAllByText('Time').length).toBeGreaterThan(0);   // the strip is there...
    expect(screen.getByRole('button', { name: 'Hiring' })).toBeTruthy();   // Hiring in full (Pranshu, 12/08/2026)
    // In the top bar's order (Neil, 12/10/2026: People, Time, Hiring, Incidents, Offboarding, ...).
    const tabs = ['People', 'Time', 'Hiring', 'Incidents', 'Offboarding'];
    const seen = screen.getAllByRole('button').map(b => b.textContent.trim()).filter(x => tabs.includes(x));
    expect([...new Set(seen)]).toEqual(tabs);
    for (const gone of ['Organizational Chart', 'Leave', 'Checklists', 'Analytics']) {   // ...without these
      expect(screen.queryByRole('button', { name: gone })).toBeNull();
    }
    expect(calls).not.toContain('getChecklistProgress');
  }, 20000);

  it('draws no page title of its own - the module bar names the open tab (Neil, 11/06/2026)', async () => {
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-time" onSubChange={() => {}} />);
    expect(screen.getAllByText('Time').length).toBeGreaterThan(0);   // the tab strip is there
    expect(screen.queryByRole('heading', { level: 2, name: 'Time' })).toBeNull();
    expect(screen.queryByText('Time sheets, time off and punch fixes to review')).toBeNull();
  }, 20000);

  it('falls back to People when a deep link points at a hidden section', async () => {
    await renderPeople('hr-org');
    expect(screen.getByText('your team only')).toBeTruthy();
  }, 20000);

  it('names the manager themself as "you", not "no manager"', async () => {
    await renderPeople();
    fireEvent.click(rowOf('Mia Mid'));   // reports to val@x.com - the viewer, not in their own list
    expect(screen.getByText('Reports To')).toBeTruthy(); expect(screen.getByText('You')).toBeTruthy();   // the facts line under the name
    expect(screen.queryByText(/no manager/i)).toBeNull();
  }, 20000);

  it("shows a DIRECT report's Pay & Benefits read only - no Edit, no bank, no upload", async () => {
    await renderPeople();
    fireEvent.click(rowOf('Mia Mid'));   // reports to val@x.com, the viewer
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    expect(await screen.findByText(/\$5,200/)).toBeTruthy();
    expect(screen.getByText(/Read only · your direct report/)).toBeTruthy();
    expect(screen.queryByText('Bank accounts')).toBeNull();
    expect(screen.queryByRole('button', { name: /Upload PDF/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull();
  }, 20000);

  it('opens a profile with read-only tabs and the Access tab as a list', async () => {
    await renderPeople();
    fireEvent.click(screen.getAllByText('Leo Low')[0]);
    const tabNames = ['Overview', 'Time & Scheduling', 'Work Logs', 'Access', 'Assets'];
    for (const t of tabNames) expect(screen.getByRole('button', { name: t })).toBeTruthy();
    for (const t of ['Role', 'Work Mode', 'More Details']) expect(screen.queryByRole('button', { name: t })).toBeNull();
    for (const t of ['Pay', 'Reimbursements', 'Compliance', 'Documents', 'Checklist', 'Interviews']) {
      expect(screen.queryByRole('button', { name: t })).toBeNull();
    }
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Access' }));
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Time Clock')).toBeTruthy();
    expect(within(table).getByText('Viewer')).toBeTruthy();
    expect(screen.getByText(/Read only - administrators change access/)).toBeTruthy();
    expect(calls).toContain('getEmployeeAccessRead');
  }, 20000);
});
