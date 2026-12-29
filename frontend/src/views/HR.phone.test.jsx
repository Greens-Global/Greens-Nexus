import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

// People on a phone (round 4, Neil 12/28/2026: "I'm good with that"): the
// same sentence and the same rows as the computer - not the old Directory
// card with four filter boxes, Current / Inactive tabs, an Active pill a row
// and a paged table - one Filter button for the pickers, one way back on a
// person, and no icons on the module's tabs ("it looks tacky").

const person = (o) => ({ status: 'active', company: 'co1', identityType: 'internal', employmentType: 'full_time',
  compliance: {}, contractor: {}, personal: {}, jobTitle: '', department: '', managerEmail: '', ...o });
const PEOPLE = [
  person({ id: 'e1', firstName: 'Val', lastName: 'Top', workEmail: 'val@x.com', jobTitle: 'Director', department: 'Administration' }),
  person({ id: 'e2', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com', department: 'Operations', jobTitle: 'Area Manager' }),
  person({ id: 'e3', firstName: 'Cal', lastName: 'Con', workEmail: 'cal@x.com', employmentType: 'contractor', department: 'Operations',
    probation: { status: 'in_probation', endDate: '2027-01-09', ending: true } }),
  person({ id: 'e4', firstName: 'Ina', lastName: 'Gone', workEmail: 'ina@x.com', status: 'offboarded' }),
];

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: [], can: () => true, canAccessModule: () => true, myEmail: 'val@x.com',
    myRole: 'administrator', myGrantedModules: new Map([['hr', 'full']]), isExternal: false }),
}));
vi.mock('../api', () => {
  const data = { getEmployees: PEOPLE, getEntities: [{ id: 'co1', name: 'Greens Co' }, { id: 'co2', name: 'Other Co' }] };
  const api = new Proxy({}, { get: (_, key) => () => Promise.resolve(key in data ? data[key] : []) });
  return { api, default: api };
});

// A phone: every max-width question is answered yes.
const realMatchMedia = window.matchMedia;
beforeEach(() => {
  window.matchMedia = (q) => ({ matches: /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
});
afterEach(() => { cleanup(); window.matchMedia = realMatchMedia; try { localStorage.clear(); } catch { /* n/a */ } });

async function renderPeople() {
  const { default: HR } = await import('./HR');
  const view = render(<HR activeSub="hr-people" onSubChange={vi.fn()} />);
  await screen.findByRole('table', { name: 'People' });
  return view;
}
const rows = () => [...document.querySelectorAll('.ppl-reg-row')].map(r => r.querySelector('.ppl-reg-name').textContent);

describe('People on a phone', () => {
  it('is the same sentence and rows as the computer, with one Filter button', async () => {
    await renderPeople();
    expect(rows()).toEqual(['Cal Con', 'Mia Mid', 'Val Top']);
    // The sentence is the filter here too.
    expect(screen.getByRole('button', { name: '3 people' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '1 contractor' }));
    expect(rows()).toEqual(['Cal Con']);
    expect(within(document.querySelector('[data-person="e3"]')).getByText('Probation ends 01/09/2027')).toBeTruthy();
    // What the old phone list carried is gone.
    for (const t of ['Directory', 'Current', 'Inactive', 'All Statuses', 'Active']) expect(screen.queryByText(t)).toBeNull();
    expect(screen.queryByRole('group', { name: 'People summary' })).toBeNull();
    expect(document.querySelector('.ppl-table')).toBeNull();
    // The pickers the computer shows on its first line sit behind one button.
    expect(screen.queryByText('All Departments')).toBeNull();
    const filter = screen.getByRole('button', { name: /^Filter/ });
    expect(filter.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(filter);
    expect(filter.getAttribute('aria-expanded')).toBe('true');
    expect(within(document.getElementById('ppl-phone-filters')).getByText('All Departments')).toBeTruthy();
    expect(within(document.getElementById('ppl-phone-filters')).getByText('All Companies')).toBeTruthy();
    // The same "..." menu as the computer: export, the audit, removed people.
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    for (const t of ['Export as CSV', 'Records Audit', 'Removed People']) expect(screen.getByRole('menuitem', { name: t })).toBeTruthy();
  }, 20000);

  it('a person opens with one way back and no pill for the ordinary state', async () => {
    await renderPeople();
    fireEvent.click(document.querySelector('[data-person="e2"]'));
    expect(await screen.findByText('All People')).toBeTruthy();
    expect(screen.queryByText('Back to Directory')).toBeNull();
    expect(document.querySelector('.pr-record.is-page.nx-sheet')).toBeTruthy();
    expect(screen.queryByText('Active')).toBeNull();
    fireEvent.click(screen.getByText('All People'));
    expect(await screen.findByRole('table', { name: 'People' })).toBeTruthy();
  }, 20000);
});

describe('the People tabs carry no icons (Neil, 12/28/2026)', () => {
  it('none on the module tabs, on a phone or a computer', () => {
    const hr = fs.readFileSync(path.join(__dirname, 'HR.jsx'), 'utf8');
    const tabs = hr.slice(hr.indexOf("    { key: 'hr-people', label: 'People' },"), hr.indexOf('].filter(t => SUBS.includes(t.key))', hr.indexOf("    { key: 'hr-people', label: 'People' },")));
    expect(tabs).toContain("{ key: 'hr-time',   label: 'Time' }");
    expect(tabs).toContain("{ key: 'hr-hiring', label: 'Hiring' }");
    expect(tabs).not.toContain('Icon:');
    expect(hr).toContain("{ key: 'hr-people-menu', label: 'People', landing: 'hr-people', items: PEOPLE_ITEMS }");
  });
});
