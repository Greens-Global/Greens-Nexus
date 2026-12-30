import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

// The People review (12/29/2026), the Organizational Chart: a save made on
// the chart stays on the chart (it used to open the person's page), a People
// viewer's chart is read only, and two people who report to each other - or
// someone who reports to themselves - are still drawn.

const person = (o) => ({ status: 'active', company: 'co1', identityType: 'internal', employmentType: 'full_time',
  compliance: {}, contractor: {}, personal: {}, jobTitle: '', department: '', managerEmail: '', ...o });
const MIA = person({ id: 'e2', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com' });
const PEOPLE = [
  person({ id: 'e1', firstName: 'Val', lastName: 'Top', workEmail: 'val@x.com', jobTitle: 'Director' }),
  MIA,
  person({ id: 'e4', firstName: 'Nora', lastName: 'None', workEmail: 'nora@x.com' }),
];
const LOOPS = [
  ...PEOPLE,
  // Bob and Ann report to each other; Cy reports into the loop; Sol reports to Sol.
  person({ id: 'l1', firstName: 'Bob', lastName: 'Loop', workEmail: 'bob@x.com', managerEmail: 'ann@x.com' }),
  person({ id: 'l2', firstName: 'Ann', lastName: 'Loop', workEmail: 'ann@x.com', managerEmail: 'bob@x.com' }),
  person({ id: 'l3', firstName: 'Cy', lastName: 'Under', workEmail: 'cy@x.com', managerEmail: 'bob@x.com' }),
  person({ id: 'l4', firstName: 'Sol', lastName: 'Self', workEmail: 'sol@x.com', managerEmail: 'sol@x.com' }),
];

const EDITOR = { can: () => true, canAccessModule: () => true };
const VIEWER = { can: () => false, canAccessModule: (m, _role, lvl = 'viewer') => m === 'hr' && lvl === 'viewer' };
const role = { ...EDITOR };

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: [], myEmail: 'val@x.com', myRole: 'administrator',
    myGrantedModules: new Map([['hr', 'full']]), isExternal: false, ...role }),
}));
const calls = [];
const data = { getEmployees: PEOPLE, getEntities: [{ id: 'co1', name: 'Greens Co' }] };
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (...args) => { calls.push([key, args]); return Promise.resolve(key in data ? data[key] : []); },
  });
  return { api, default: api };
});

afterEach(() => {
  cleanup(); calls.length = 0; Object.assign(role, EDITOR);
  data.getEmployees = PEOPLE; delete data.updateEmployee;
  try { localStorage.clear(); } catch { /* n/a */ }
});

const count = (key) => calls.filter(([k]) => k === key).length;
async function renderChart() {
  const { default: HR } = await import('./HR');
  const onSubChange = vi.fn();
  render(<HR activeSub="hr-org" onSubChange={onSubChange} />);
  await screen.findByText('Val Top');
  return onSubChange;
}
const cardOf = (name) => screen.getByText(name).closest('[data-orgtile]');
const chart = () => screen.getByRole('region', { name: 'Organizational Chart' });

describe('the Organizational Chart after a move', () => {
  it('stays on the chart: the row is saved and the people re-read, nobody is opened', async () => {
    data.updateEmployee = { ...MIA, managerEmail: '' };
    const onSubChange = await renderChart();
    const reads = count('getEmployees');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Mia Mid from the reporting line' }));
    await waitFor(() => expect(calls.some(([k, a]) => k === 'updateEmployee' && a[0] === 'e2' && a[1].manager_email === '')).toBe(true));
    await waitFor(() => expect(count('getEmployees')).toBeGreaterThan(reads));
    expect(chart()).toBeTruthy();                                                         // still the chart
    expect(document.querySelector('.pr-page-name')).toBeNull();                           // nobody's page
    expect(onSubChange.mock.calls.some(([s]) => /^hr-p:/.test(String(s)))).toBe(false);
  }, 20000);
});

describe("a People viewer's chart", () => {
  it('is read only: no Reports To picker, no x on a card, nothing drags - and a card still opens', async () => {
    Object.assign(role, VIEWER);
    await renderChart();
    expect(document.querySelector('[aria-label^="Reports To for Nora None:"]')).toBeNull();
    expect(screen.getByText('Nora None')).toBeTruthy();                                   // still listed under No Manager
    expect(screen.queryByText(/Pick who they report to/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Mia Mid from the reporting line' })).toBeNull();
    // A press that moves is not a drag and not a tap.
    fireEvent.pointerDown(cardOf('Mia Mid'), { clientX: 10, clientY: 10, button: 0 });
    fireEvent.pointerMove(window, { clientX: 220, clientY: 160 });
    fireEvent.pointerUp(window, { clientX: 220, clientY: 160 });
    expect(screen.queryByRole('button', { name: /Open Record/ })).toBeNull();
    expect(count('updateEmployee')).toBe(0);
    // A tap opens the person's panel, without the "drag their card" line.
    fireEvent.pointerDown(cardOf('Mia Mid'), { clientX: 10, clientY: 10, button: 0 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    expect(screen.getByRole('button', { name: /Open Record/ })).toBeTruthy();
    expect(screen.queryByText(/drag their card onto that manager/)).toBeNull();
  }, 20000);

  it('an editor still has the picker and the x', async () => {
    await renderChart();
    expect(document.querySelector('[aria-label^="Reports To for Nora None:"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Mia Mid from the reporting line' })).toBeTruthy();
  }, 20000);
});

describe('a loop in the reporting line', () => {
  it('two people who report to each other, and one who reports to themselves, stay on the chart', async () => {
    data.getEmployees = LOOPS;
    await renderChart();
    const on = within(chart());
    for (const name of ['Ann Loop', 'Bob Loop', 'Cy Under', 'Sol Self', 'Val Top', 'Mia Mid']) expect(on.getByText(name)).toBeTruthy();
    for (const name of ['Ann Loop', 'Bob Loop', 'Cy Under', 'Sol Self']) expect(on.getAllByText(name)).toHaveLength(1);   // once each
    // Ann (first by name) stands at the top of the loop, with Bob and Cy under her.
    expect(cardOf('Ann Loop').getAttribute('aria-label')).toContain('1 direct report');
    expect(cardOf('Bob Loop').getAttribute('aria-label')).toContain('1 direct report');
    // The way out of a loop is on the card: its x takes the person out of the line.
    expect(screen.getByRole('button', { name: 'Remove Sol Self from the reporting line' })).toBeTruthy();
    expect(screen.getByText(/1 with no manager/)).toBeTruthy();                           // Nora only - nobody in a loop
  }, 20000);
});
