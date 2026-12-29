import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

// The People register and a person's own page (Neil, 12/27/2026: "build round
// 1, go with all your recommendations"): one row a person across the page, a
// sentence that is the filter, a person on a page with an address, a Back
// line and a walker that keeps the tab.

const person = (o) => ({ status: 'active', company: 'co1', identityType: 'internal', employmentType: 'full_time',
  compliance: {}, contractor: {}, personal: {}, jobTitle: '', department: '', managerEmail: '', ...o });
const PEOPLE = [
  person({ id: 'e1', firstName: 'Val', lastName: 'Top', workEmail: 'val@x.com', jobTitle: 'Director', department: 'Administration', startDate: '2015-02-28', location: 'San Clemente' }),
  person({ id: 'e2', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com', department: 'Operations', jobTitle: 'Area Manager' }),
  person({ id: 'e3', firstName: 'Cal', lastName: 'Con', workEmail: 'cal@x.com', managerEmail: 'mia@x.com', employmentType: 'contractor', department: 'Operations',
    probation: { status: 'in_probation', endDate: '2027-01-09', ending: true } }),
  person({ id: 'e4', firstName: 'Ina', lastName: 'Gone', workEmail: 'ina@x.com', status: 'offboarded', statusLog: [{ to: 'offboarded', effectiveDate: '2026-08-05' }] }),
  person({ id: 'x1', firstName: 'Jane', lastName: 'Doe', workEmail: 'jane@acme.com', identityType: 'guest', company: '', externalCompany: 'Acme', jobTitle: 'Advisor' }),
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

afterEach(() => { cleanup(); try { localStorage.clear(); } catch { /* n/a */ } });

async function renderPeople(props = {}) {
  const { default: HR } = await import('./HR');
  const onSubChange = vi.fn();
  const view = render(<HR activeSub="hr-people" onSubChange={onSubChange} {...props} />);
  if (!props.activeSub) await screen.findByRole('table', { name: 'People' });
  return { ...view, HR, onSubChange };
}
const rows = () => [...document.querySelectorAll('.ppl-reg-row')].map(r => r.querySelector('.ppl-reg-name').textContent);
const row = (id) => document.querySelector(`[data-person="${id}"]`);
const phrase = (name) => screen.getByRole('button', { name });

describe('the register', () => {
  it('lists everyone working here on one page, with where they sit and who they report to', async () => {
    await renderPeople();
    expect(rows()).toEqual(['Cal Con', 'Jane Doe', 'Mia Mid', 'Val Top']);   // nobody who left, no paging
    const mia = within(row('e2'));
    for (const t of ['Area Manager', 'Operations', 'Greens Co', 'Val Top']) expect(mia.getByText(t)).toBeTruthy();
    expect(within(row('e1')).getByText('02/28/2015')).toBeTruthy();
    expect(within(row('x1')).getByText('Advisor, external')).toBeTruthy();   // words, no tag
    expect(within(row('e3')).getByText('Probation ends 01/09/2027')).toBeTruthy();
    expect(row('e2').querySelector('.ppl-reg-state').textContent).toBe('');   // nothing going on, nothing said
    expect(screen.queryByText('Directory')).toBeNull();
    expect(screen.queryByText('Pick a Person')).toBeNull();
  }, 20000);

  it('a heading sorts its column, and the order is kept in this browser', async () => {
    await renderPeople();
    fireEvent.click(screen.getByRole('button', { name: 'Department' }));
    expect(rows()).toEqual(['Val Top', 'Cal Con', 'Mia Mid', 'Jane Doe']);   // Administration, Operations x2, then the blank
    fireEvent.click(screen.getByRole('button', { name: 'Department' }));
    expect(rows()[0]).toBe('Cal Con');
    expect(screen.getByRole('columnheader', { name: 'Department' }).getAttribute('aria-sort')).toBe('descending');
    expect(JSON.parse(localStorage.getItem('nx-people-sort'))).toEqual({ key: 'department', dir: -1 });
  }, 20000);

  it('the sentence is the filter: a phrase narrows the list, pressed again it lets go, and a count at zero is not said', async () => {
    await renderPeople();
    expect(phrase('4 people').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(phrase('1 contractor'));
    expect(rows()).toEqual(['Cal Con']);
    expect(phrase('1 contractor').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(phrase('1 contractor'));
    expect(rows().length).toBe(4);
    fireEvent.click(phrase('1 who left or are inactive'));
    expect(rows()).toEqual(['Ina Gone']);
    expect(within(row('e4')).getByText('Left 08/05/2026')).toBeTruthy();
    for (const zero of [/onboarding/, /leaving/, /paperwork/]) expect(screen.queryByRole('button', { name: zero })).toBeNull();
    // The old boxes and tabs are gone.
    expect(screen.queryByLabelText('Filter by Status')).toBeNull();
    expect(screen.queryByLabelText('Filter by Worker Type')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Current/ })).toBeNull();
  }, 20000);

  it("the probation lenses (Neil, Oct 29 2026) are said once On Probation is pressed", async () => {
    await renderPeople();
    expect(screen.queryByRole('button', { name: '1 ending soon' })).toBeNull();
    fireEvent.click(phrase('1 on probation'));
    expect(rows()).toEqual(['Cal Con']);
    fireEvent.click(phrase('1 ending soon'));
    expect(rows()).toEqual(['Cal Con']);
    expect(phrase('1 ending soon').getAttribute('aria-pressed')).toBe('true');
  }, 20000);

  it('the counts follow the search, and Clear Filters takes it off', async () => {
    await renderPeople();
    fireEvent.change(screen.getByPlaceholderText('Search people…'), { target: { value: 'mia' } });
    expect(rows()).toEqual(['Mia Mid']);
    expect(phrase('1 person')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /contractor/ })).toBeNull();
    fireEvent.click(phrase('Clear Filters'));
    expect(rows().length).toBe(4);
  }, 20000);

  it('"..." holds Export as CSV, Records Audit and Removed People', async () => {
    const { onSubChange } = await renderPeople();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getAllByRole('menuitem').map(m => m.textContent.trim())).toEqual(['Export as CSV', 'Records Audit', 'Removed People']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Records Audit' }));
    expect(onSubChange).toHaveBeenCalledWith('hr-tools');
  }, 20000);
});

describe("a person's own page", () => {
  it('opens from a row with its own address, with no list beside it', async () => {
    const { onSubChange } = await renderPeople();
    fireEvent.click(row('e2'));
    expect(onSubChange).toHaveBeenCalledWith('hr-p:e2');
    expect(await screen.findByRole('button', { name: 'Time & Scheduling' })).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'People' })).toBeNull();
    expect(screen.queryByPlaceholderText('Search people…')).toBeNull();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  }, 20000);

  it('the address opens the person, and Back from it returns to the list', async () => {
    const { rerender, HR, onSubChange } = await renderPeople({ activeSub: 'hr-p:e2' });
    expect(await screen.findByText('Reports to Val Top')).toBeTruthy();   // Mia's page, straight from the link
    rerender(<HR activeSub="hr-people" onSubChange={onSubChange} />);
    expect(await screen.findByRole('table', { name: 'People' })).toBeTruthy();
    rerender(<HR activeSub="hr-p:e1" onSubChange={onSubChange} />);   // Forward
    expect(await screen.findByText('1 direct report')).toBeTruthy();
  }, 20000);

  it('an address that names nobody says so and shows the list', async () => {
    const { onSubChange } = await renderPeople({ activeSub: 'hr-p:nobody' });
    expect(await screen.findByText('That person is not in People.')).toBeTruthy();
    expect(onSubChange).toHaveBeenCalledWith('hr-people');
    expect(await screen.findByRole('table', { name: 'People' })).toBeTruthy();
  }, 20000);

  it('walks the list it was opened from - in the order it was sorted - and keeps the tab', async () => {
    const { onSubChange } = await renderPeople();
    fireEvent.click(row('x1'));                                       // Jane Doe, 2 of 4 by name
    expect(await screen.findByRole('group', { name: 'Person 2 of 4' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Access' }));
    fireEvent.click(screen.getByRole('button', { name: /^Next Person/ }));
    expect(onSubChange).toHaveBeenLastCalledWith('hr-p:e2');          // Mia Mid is next
    await screen.findByRole('group', { name: 'Person 3 of 4' });
    expect(screen.getByRole('button', { name: 'Access' }).getAttribute('aria-current')).toBe('page');
    fireEvent.keyDown(window, { key: 'k' });                          // K goes back one
    await screen.findByRole('group', { name: 'Person 2 of 4' });
    fireEvent.keyDown(window, { key: 'j' }); fireEvent.keyDown(window, { key: 'j' });
    const last = await screen.findByRole('group', { name: 'Person 4 of 4' });
    expect(within(last).getByRole('button', { name: /^Next Person/ }).disabled).toBe(true);
  }, 30000);

  it('a row opens on Overview whatever tab the last person was left on', async () => {
    const { rerender, HR, onSubChange } = await renderPeople();
    fireEvent.click(row('e2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Access' }));
    rerender(<HR activeSub="hr-p:e2" onSubChange={onSubChange} />); rerender(<HR activeSub="hr-people" onSubChange={onSubChange} />);
    fireEvent.click(await waitFor(() => row('e1')));
    expect((await screen.findByRole('button', { name: 'Overview' })).getAttribute('aria-current')).toBe('page');
  }, 20000);

  it('J and K never fire while typing', async () => {
    const { onSubChange } = await renderPeople();
    fireEvent.click(row('x1'));
    await screen.findByRole('group', { name: 'Person 2 of 4' });
    const input = document.createElement('input'); document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'j' });
    expect(onSubChange).toHaveBeenLastCalledWith('hr-p:x1');
    input.remove();
  }, 20000);

  it('says what is not on file in one line a section, and draws no empty section', async () => {
    await renderPeople();
    fireEvent.click(row('e2'));
    expect(await screen.findByText('Nothing on file yet: date of birth, gender, national ID, emergency contact, current address, permanent address.')).toBeTruthy();
    expect(screen.queryByText('Not set')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'More Details' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Role History' })).toBeNull();
    expect(screen.queryByText('Active')).toBeNull();                   // no pill for the ordinary state
    // Green on the page too (Neil, 12/28/2026) - it was a quiet outline for round 1.
    expect(screen.getByRole('button', { name: /^Actions/ }).className).toBe('primary-btn');
  }, 20000);
});

describe('the 11/17 look', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'people', 'peopleRegister.css'), 'utf8');
  it('no capital-letter labels, no colored side bar, no pill', () => {
    expect(css).not.toMatch(/text-transform:\s*uppercase/);
    expect(css).not.toMatch(/border-(left|top):\s*\d+px solid (?!var\(--line\))/);
    expect(css).not.toMatch(/border-radius:\s*(999|20)px/);
  });
});
