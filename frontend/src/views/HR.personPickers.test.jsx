import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';

// HR's people fields use the Tasks people picker (Oct 25 2026): type to
// search, pick, and the field saves exactly what the old dropdown saved -
// the lowercased email for Reports To.

const PEOPLE = [
  { id: 'e1', firstName: 'Val', lastName: 'Top', workEmail: 'Val@X.com', managerEmail: '', status: 'active',
    jobTitle: 'Director', department: 'Operations', company: 'co1', identityType: 'internal', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} },
  { id: 'e2', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com', status: 'active',
    jobTitle: 'Lead', department: 'Maintenance', company: 'co1', identityType: 'internal', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} },
  { id: 'e3', firstName: 'Sam', lastName: 'Field', workEmail: '', managerEmail: 'mia@x.com', status: 'active',
    jobTitle: 'Technician', department: 'Maintenance', company: 'co1', identityType: 'internal', employmentType: 'full_time', compliance: {}, contractor: {}, personal: {} },
];

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: [], can: () => true, canAccessModule: () => true, myEmail: 'val@x.com',
    myRole: 'administrator', myGrantedModules: new Map([['hr', 'full']]), isExternal: false }),
}));
const calls = [];
vi.mock('../api', () => {
  const data = { getEmployees: PEOPLE, getEntities: [{ id: 'co1', name: 'Greens Co' }] };
  const api = new Proxy({}, {
    get: (_, key) => (...args) => { calls.push([key, args]); return Promise.resolve(key in data ? data[key] : []); },
  });
  return { api, default: api };
});

afterEach(() => { cleanup(); calls.length = 0; try { localStorage.clear(); } catch { /* n/a */ } });

describe('HR people pickers', () => {
  // The People > Leave tab is retired (Oct 27 2026): an old link lands on
  // Time > Time Off, and nothing offers the legacy Log on Behalf form.
  it('an old Leave link lands on Time Off and the Leave tab is gone', async () => {
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-leave" onSubChange={() => {}} />);
    // The Time Off view's own controls: Mark Someone Out (12/13/2026, was
    // Request on Behalf), and the calendar behind its own section tab
    // (11/03/2026: sections, not a stack).
    expect(await screen.findByRole('button', { name: /Mark Someone Out/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Calendar' }));
    expect(await screen.findByRole('region', { name: 'Team Leave Calendar' })).toBeTruthy();   // its own lazy chunk
    expect(screen.queryByRole('button', { name: /Log on Behalf/ })).toBeNull();
    expect(calls.some(([k]) => k === 'createLeave' || k === 'getLeave')).toBe(false);
  }, 20000);

  // The org chart's side panel no longer edits (Neil, 11/03/2026): Reports To
  // is shown, and the record (Open Record) or a drag on the chart changes it.
  it('Reports To on the org chart shows the manager and offers Open Record, no picker', async () => {
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-org" onSubChange={() => {}} />);
    await screen.findByText('Val Top');
    fireEvent.click(screen.getByRole('button', { name: 'Expand all teams' }));
    fireEvent.pointerDown(screen.getByText('Sam Field').closest('[data-orgtile]'), { clientX: 10, clientY: 10, button: 0 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    expect(screen.queryByRole('button', { name: /^Reports To:/ })).toBeNull();
    expect(screen.getByText('Reports To', { selector: 'span' }).nextElementSibling.textContent).toContain('Mia Mid');
    expect(screen.getByRole('button', { name: /Open Record/ })).toBeTruthy();
  }, 20000);
});
