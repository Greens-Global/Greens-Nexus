import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, within, fireEvent, waitFor } from '@testing-library/react';

// Who stands on the chart and who is listed beside it (Neil, 12/24/2026): the
// top of any tree and a principal with no team in sight are ON the chart, so
// No Manager lists only people who are not. (12/23/2026 listed the tree tops
// too, so four principals showed twice.)

const base = { status: 'active', department: '', company: 'co1', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} };
const PEOPLE = [
  { ...base, id: 'e1', firstName: 'Val', lastName: 'Top', workEmail: 'val@x.com', managerEmail: '', jobTitle: 'CEO', identityType: 'internal' },
  { ...base, id: 'e2', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com', jobTitle: 'Lead', identityType: 'internal' },
  { ...base, id: 'e3', firstName: 'Mo', lastName: 'Low', workEmail: 'mo@x.com', managerEmail: 'mia@x.com', jobTitle: 'Tech', identityType: 'internal' },
  { ...base, id: 's1', firstName: 'Shivani', lastName: 'Hawkins', workEmail: 'shivani@x.com', managerEmail: '', jobTitle: 'Managing Principal', photoUrl: 'https://x/s.jpg', identityType: 'internal' },
  { ...base, id: 'p1', firstName: 'Pat', lastName: 'New', workEmail: 'pat@x.com', managerEmail: '', jobTitle: 'Associate', identityType: 'internal' },
  { ...base, id: 't1', firstName: 'Ty', lastName: 'Lead', workEmail: 'ty@x.com', managerEmail: '', jobTitle: 'Superintendent', identityType: 'internal' },
  { ...base, id: 't2', firstName: 'Lou', lastName: 'Crew', workEmail: 'lou@x.com', managerEmail: 'ty@x.com', jobTitle: 'Tech', identityType: 'internal' },
  { ...base, id: 'g1', firstName: 'Nick', lastName: 'Guest', workEmail: 'nick@out.com', managerEmail: 'shivani@x.com', jobTitle: 'Agent', company: '', identityType: 'guest' },
];

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: [], can: () => true, canAccessModule: () => true, myEmail: 'val@x.com',
    myRole: 'administrator', myGrantedModules: new Map([['hr', 'full']]), isExternal: false }),
}));
const save = vi.fn((id, d) => Promise.resolve({ ...PEOPLE.find(p => p.id === id), managerEmail: d.manager_email }));
vi.mock('../api', () => {
  const data = { getEmployees: PEOPLE, getEntities: [{ id: 'co1', name: 'Greens Co' }] };
  const api = new Proxy({}, { get: (_, key) => (key === 'updateEmployee' ? save : () => Promise.resolve(key in data ? data[key] : [])) });
  return { api, default: api };
});

afterEach(() => { cleanup(); try { localStorage.clear(); } catch { /* n/a */ } });

describe('Org chart: on it, or beside it', () => {
  it.each([['off', 'false'], ['on', 'true']])('nobody is in both places, External Users %s', async (_, externals) => {
    localStorage.setItem('nx-orgchart-externals', externals);
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-org" onSubChange={() => {}} />);
    await screen.findAllByText('Val Top');
    const dock = screen.getByRole('complementary', { name: 'No manager' });
    const chart = screen.getByRole('region', { name: 'Organizational Chart' });
    for (const name of ['Val Top', 'Shivani Hawkins', 'Ty Lead']) {
      expect(within(chart).getByText(name)).toBeTruthy();
      expect(within(dock).queryByText(name)).toBeNull();
    }
    expect(within(dock).getByLabelText(/^Reports To for Pat New/)).toBeTruthy();
    expect(within(chart).queryByText('Pat New')).toBeNull();
    // The photo never starts the browser's own picture drag.
    expect(within(chart).getByLabelText(/^Shivani Hawkins/).querySelector('img').getAttribute('draggable')).toBe('false');
  }, 20000);
});

// Neil, 12/24/2026: "it shouldn't clutter the screen but it's important that
// they are available".
describe('Org chart: external users', () => {
  it('a card says how many it has, shows just theirs, and the panel moves one', async () => {
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-org" onSubChange={() => {}} />);
    await screen.findAllByText('Val Top');
    const chart = screen.getByRole('region', { name: 'Organizational Chart' });
    expect(within(chart).queryByText('Nick Guest')).toBeNull();
    fireEvent.click(within(chart).getByRole('button', { name: 'Show 1 external user who reports to Shivani Hawkins' }));
    expect(within(chart).getByText('Nick Guest')).toBeTruthy();
    fireEvent.click(within(chart).getByRole('button', { name: 'Hide 1 external user who reports to Shivani Hawkins' }));
    expect(within(chart).queryByText('Nick Guest')).toBeNull();
    // The panel: only when asked for, and picking a manager saves it.
    expect(screen.queryByRole('complementary', { name: 'External users' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^External Users/ }));
    const panel = screen.getByRole('complementary', { name: 'External users' });
    expect(within(panel).getByText('Nick Guest')).toBeTruthy();
    expect(within(screen.getByRole('complementary', { name: 'No manager' })).queryByText('Nick Guest')).toBeNull();
    fireEvent.click(within(panel).getByLabelText(/^Reports To for Nick Guest/));
    fireEvent.click(await screen.findByRole('option', { name: /Mia Mid/ }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('g1', { manager_email: 'mia@x.com' }));
  }, 20000);
});
