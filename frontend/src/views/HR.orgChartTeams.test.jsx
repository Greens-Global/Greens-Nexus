import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';

// A team that never joined the company's tree (Neil, 12/23/2026): Shivani has
// no manager and her reports are external users, so with External Users on
// she was the top of a tree of her own - left out of No Manager, with no
// Reports To picker, and a drag snapped to her own report and was refused.

const base = { status: 'active', department: '', company: 'co1', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} };
const PEOPLE = [
  { ...base, id: 'e1', firstName: 'Val', lastName: 'Top', workEmail: 'val@x.com', managerEmail: '', jobTitle: 'CEO', identityType: 'internal' },
  { ...base, id: 'e2', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com', jobTitle: 'Lead', identityType: 'internal' },
  { ...base, id: 'e3', firstName: 'Mo', lastName: 'Low', workEmail: 'mo@x.com', managerEmail: 'mia@x.com', jobTitle: 'Tech', identityType: 'internal' },
  { ...base, id: 's1', firstName: 'Shivani', lastName: 'Hawkins', workEmail: 'shivani@x.com', managerEmail: '', jobTitle: 'Manager', identityType: 'internal' },
  { ...base, id: 'g1', firstName: 'Nick', lastName: 'Guest', workEmail: 'nick@out.com', managerEmail: 'shivani@x.com', jobTitle: 'Agent', company: '', identityType: 'guest' },
];

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: [], can: () => true, canAccessModule: () => true, myEmail: 'val@x.com',
    myRole: 'administrator', myGrantedModules: new Map([['hr', 'full']]), isExternal: false }),
}));
vi.mock('../api', () => {
  const data = { getEmployees: PEOPLE, getEntities: [{ id: 'co1', name: 'Greens Co' }] };
  const api = new Proxy({}, { get: (_, key) => () => Promise.resolve(key in data ? data[key] : []) });
  return { api, default: api };
});

afterEach(() => { cleanup(); try { localStorage.clear(); } catch { /* n/a */ } });

describe('Org chart: a team outside the company tree', () => {
  it('its top is under No Manager with a Reports To picker; the company top is not', async () => {
    localStorage.setItem('nx-orgchart-externals', 'true');
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-org" onSubChange={() => {}} />);
    await screen.findAllByText('Val Top');
    const dock = screen.getByRole('complementary', { name: 'No manager' });
    expect(within(dock).getByText('Shivani Hawkins')).toBeTruthy();
    expect(within(dock).getByLabelText(/^Reports To for Shivani Hawkins/)).toBeTruthy();
    expect(within(dock).queryByText('Val Top')).toBeNull();
  }, 20000);
});
