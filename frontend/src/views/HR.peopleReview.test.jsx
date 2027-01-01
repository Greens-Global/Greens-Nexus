import { useState, useEffect } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// The People review (12/29/2026), the list and a person's page: a failed
// load is not an empty company; the Access tab is not blank for HR below
// Administrator; buttons follow what the server allows (Remove From Nexus is
// a Super Administrator's, a viewer is offered no writes); every jump opens a
// person through openPerson, an open page included; all nine tabs show; the
// two whole-company lists are not re-read on every step; Provision cannot
// lose the one-time password; a pay document asks for the fresh sign-in; and
// the sentence counts what a More Details filter leaves.

const person = (o) => ({ status: 'active', company: 'co1', identityType: 'internal', employmentType: 'full_time',
  compliance: {}, contractor: {}, personal: {}, jobTitle: '', department: '', managerEmail: '', ...o });
const MIA = person({ id: 'e2', firstName: 'Mia', lastName: 'Mid', workEmail: 'mia@x.com', managerEmail: 'val@x.com',
  customFields: { shirt: 'Large' }, probation: { status: 'in_probation', endDate: '2027-03-01' } });
const PEOPLE = [
  person({ id: 'e1', firstName: 'Val', lastName: 'Top', workEmail: 'val@x.com', jobTitle: 'Director' }),
  MIA,
  person({ id: 'e3', firstName: 'Ned', lastName: 'Nomail', workEmail: '', status: 'onboarding' }),
];

// Who is looking. A test picks one before it renders.
const SUPER = { can: () => true, canAccessModule: () => true };
const ADMIN = { can: (r) => r !== 'owner', canAccessModule: () => true };
// Below Manager, with a People grant: what the grant reaches and no more.
const RANK = { viewer: 1, editor: 2, full: 3 };
const grant = (top) => ({ can: () => false, canAccessModule: (m, _role, lvl = 'viewer') => m === 'hr' && RANK[lvl] <= RANK[top] });
const EDITOR = grant('editor');
const VIEWER = grant('viewer');
const role = { ...SUPER };
const as = (who) => Object.assign(role, who);

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: [], myEmail: 'val@x.com', myRole: 'administrator',
    myGrantedModules: new Map([['hr', 'editor']]), isExternal: false, ...role }),
}));
vi.mock('../people/AccessTab', () => ({
  default: ({ onChanged }) => <button type="button" onClick={() => onChanged?.()}>Fake Access Change</button>,
}));
vi.mock('../people/MicrosoftAccount', () => ({
  default: ({ onProvision }) => <button type="button" onClick={onProvision}>Fake Provision</button>,
  startLink: vi.fn(),
}));
vi.mock('../components/RoleChangeRequests', async (importOriginal) => ({
  ...(await importOriginal()),
  RoleChangeDecisionModal: ({ onDecided }) => <button type="button" onClick={() => onDecided({ employeeId: 'e2' })}>Fake Decide</button>,
}));
vi.mock('../components/HrProbation', async (importOriginal) => ({
  ...(await importOriginal()),
  ProbationCard: ({ focus }) => <div data-testid="prob" data-focus={String(!!focus)} />,
}));
vi.mock('../performance/PersonPerformanceSection', () => ({ default: () => <div>PERF MOUNTED</div> }));
// The Checklists tab stands in for any write made on it (a tick, a start, a
// cancel): components/HrChecklists.test.jsx pins that each one calls onChanged.
vi.mock('../components/HrChecklists', async (importOriginal) => ({
  ...(await importOriginal()),
  ChecklistSection: ({ onChanged }) => <button type="button" onClick={() => onChanged?.()}>Fake Step Tick</button>,
}));
const stepUp = vi.fn();
vi.mock('../stepup/StepUp', async (importOriginal) => ({ ...(await importOriginal()), ensureStepUp: (...a) => stepUp(...a) }));

const calls = [];
const fail = new Set();
const data = {};
const fn = {};
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (...args) => {
      calls.push(key);
      if (fn[key]) return fn[key](...args);
      if (fail.has(key)) return Promise.reject(new Error(`${key} failed`));
      return Promise.resolve(key in data ? data[key] : []);
    },
  });
  return { api, default: api };
});
const reset = () => {
  for (const k of Object.keys(data)) delete data[k];
  for (const k of Object.keys(fn)) delete fn[k];
  Object.assign(data, { getEmployees: PEOPLE, getEntities: [{ id: 'co1', name: 'Greens Co' }] });
};
reset();

afterEach(() => { cleanup(); calls.length = 0; fail.clear(); reset(); as(SUPER); stepUp.mockReset(); vi.restoreAllMocks(); try { localStorage.clear(); } catch { /* n/a */ } });

const count = (key) => calls.filter(k => k === key).length;
const pageName = () => document.querySelector('.pr-page-name')?.textContent || '';
// A tab of the person's page (the module's own bar has a Performance too).
const tab = (name) => [...document.querySelectorAll('.pr-tab')].find(b => b.textContent === name);
const openRow = (name) => fireEvent.click(screen.getAllByText(name)[0]);

async function renderPeople() {
  const { default: HR } = await import('./HR');
  const onSubChange = vi.fn();
  render(<HR activeSub="hr-people" onSubChange={onSubChange} />);
  await screen.findAllByText('Mia Mid');
  return { onSubChange };
}
// People with a real address: the sub is state, as the app keeps it.
// `go` moves the address from outside, as a link or the browser's Back does.
const go = (sub) => window.dispatchEvent(new CustomEvent('test:go', { detail: sub }));
function Host({ HR, spy }) {
  const [sub, setSub] = useState('hr-people');
  useEffect(() => {
    const h = (e) => setSub(e.detail);
    window.addEventListener('test:go', h);
    return () => window.removeEventListener('test:go', h);
  }, []);
  return <HR activeSub={sub} onSubChange={(s) => { spy(s); setSub(s); }} />;
}
async function renderHost() {
  const { default: HR } = await import('./HR');
  const spy = vi.fn();
  render(<Host HR={HR} spy={spy} />);
  await screen.findAllByText('Mia Mid');
  return spy;
}

describe('a failed People load', () => {
  it('shows the error with Retry - not "0 people", not "No people yet"', async () => {
    fail.add('getEmployees');
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-people" onSubChange={() => {}} />);
    expect(await screen.findByText('getEmployees failed')).toBeTruthy();
    expect(screen.getAllByText('getEmployees failed')).toHaveLength(1);
    expect(screen.queryByText('No people yet.')).toBeNull();
    expect(screen.queryByText(/\b0 people\b/)).toBeNull();
    fail.clear();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('Mia Mid')).length).toBeGreaterThan(0);
    expect(screen.queryByText('getEmployees failed')).toBeNull();
  }, 20000);

  it('a company with nobody in it still says so', async () => {
    data.getEmployees = [];
    const { default: HR } = await import('./HR');
    render(<HR activeSub="hr-people" onSubChange={() => {}} />);
    expect(await screen.findByText('No people yet.')).toBeTruthy();
  }, 20000);
});

describe('what the server allows', () => {
  it('HR below Administrator reads the Access tab instead of a blank one', async () => {
    as(EDITOR);
    data.getEmployeeAccessRead = { tier: 'employee', job_role: { name: 'Technician' }, extra_groups: [],
      modules: [{ module: 'timeclock', level: 'viewer', source: 'Technician', manual: false }] };
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(tab('Access'));
    expect(await screen.findByText(/Read only - administrators change access/)).toBeTruthy();
    expect(screen.getByText('Technician', { selector: 'td' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Fake Access Change' })).toBeNull();   // the editor stays an Administrator's
    expect(calls).toContain('getEmployeeAccessRead');
  }, 20000);

  it('with no work email the Access tab says so and reads nothing', async () => {
    as(EDITOR);
    await renderPeople();
    openRow('Ned Nomail');
    fireEvent.click(tab('Access'));
    expect(screen.getByText('No work email yet - access starts once they have an account.')).toBeTruthy();
    expect(calls).not.toContain('getEmployeeAccessRead');
  }, 20000);

  it('Remove From Nexus is offered to a Super Administrator only; an Administrator keeps the Access editor', async () => {
    as(ADMIN);
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    expect(screen.getByRole('menuitem', { name: 'Offboard' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Remove From Nexus' })).toBeNull();
    fireEvent.click(tab('Access'));
    expect(screen.getByRole('button', { name: 'Fake Access Change' })).toBeTruthy();
    cleanup();
    as(SUPER);
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    expect(screen.getByRole('menuitem', { name: 'Remove From Nexus' })).toBeTruthy();
  }, 20000);

  it('a People viewer is offered no writes: no + New, no Actions, no status or photo to change', async () => {
    as(VIEWER);
    await renderPeople();
    expect(screen.queryByTestId('hr-new')).toBeNull();
    openRow('Ned Nomail');   // Onboarding: an editor's status is a button
    expect(pageName()).toBe('Ned Nomail');
    expect(screen.queryByRole('button', { name: /^Actions/ })).toBeNull();
    expect(document.querySelector('.pr-status-btn')).toBeNull();
    expect(screen.getByText('Onboarding')).toBeTruthy();   // still said, in words
    expect(screen.getByTitle('Ned Nomail').disabled).toBe(true);   // the photo opens no editor
  }, 20000);

  it('a People editor still has them', async () => {
    as(EDITOR);
    await renderPeople();
    expect(screen.getByTestId('hr-new')).toBeTruthy();
    openRow('Ned Nomail');
    expect(document.querySelector('.pr-status-btn')).toBeTruthy();
    expect(screen.getByTitle('View or change profile photo').disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    expect(screen.getByRole('menuitem', { name: 'Change Status' })).toBeTruthy();
  }, 20000);
});

describe('opening a person goes through openPerson', () => {
  const jumpTo = (email, tabKey) => act(() => { window.dispatchEvent(new CustomEvent('nexus:person', { detail: { email, tab: tabKey } })); });

  it('a jump after the list was re-read still gives the person their address', async () => {
    const spy = await renderHost();
    openRow('Mia Mid');
    fireEvent.click(tab('Access'));
    const before = count('getEmployees');
    fireEvent.click(screen.getByRole('button', { name: 'Fake Access Change' }));   // the people are read again while Mia is open
    await waitFor(() => expect(count('getEmployees')).toBeGreaterThan(before));
    await screen.findByRole('button', { name: 'Fake Access Change' });
    act(() => go('hr-people'));                                                     // Back to the list
    await waitFor(() => expect(pageName()).toBe(''));
    spy.mockClear();
    jumpTo('mia@x.com');
    await waitFor(() => expect(pageName()).toBe('Mia Mid'));
    expect(spy).toHaveBeenCalledWith('hr-p:e2');
  }, 20000);

  it('a link to a tab of the person already open lands on that tab, under their own address', async () => {
    const spy = await renderHost();
    openRow('Mia Mid');
    expect(tab('Overview').getAttribute('aria-current')).toBe('page');
    spy.mockClear();
    act(() => go('hr-documents-e2'));   // the bell's "W-4 Signed" link
    await waitFor(() => expect(tab('Documents').getAttribute('aria-current')).toBe('page'));
    expect(pageName()).toBe('Mia Mid');
    expect(spy).toHaveBeenLastCalledWith('hr-p:e2');
  }, 20000);

  it('a role change decided opens the person on Access', async () => {
    const spy = await renderHost();
    act(() => go('hr-role-change-r1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Fake Decide' }));
    await waitFor(() => expect(pageName()).toBe('Mia Mid'));
    expect(tab('Access').getAttribute('aria-current')).toBe('page');
    expect(spy).toHaveBeenLastCalledWith('hr-p:e2');
  }, 20000);

  it('a jump to someone working here leaves Removed People first', async () => {
    await renderHost();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Removed People' }));
    expect(await screen.findByText(/^Nobody has been removed\./)).toBeTruthy();
    jumpTo('mia@x.com');
    await waitFor(() => expect(pageName()).toBe('Mia Mid'));
  }, 20000);

  it('the probation link scrolls to Probation once, not on every later open', async () => {
    await renderHost();
    act(() => go('hr-probation-e2'));
    await waitFor(() => expect(screen.getByTestId('prob').getAttribute('data-focus')).toBe('true'));
    act(() => go('hr-people'));
    await waitFor(() => expect(pageName()).toBe(''));
    openRow('Mia Mid');
    expect(screen.getByTestId('prob').getAttribute('data-focus')).toBe('false');
  }, 20000);
});

describe("a person's page", () => {
  it('Performance always shows: with no work email it says so and loads nothing', async () => {
    await renderPeople();
    openRow('Ned Nomail');
    fireEvent.click(tab('Performance'));
    expect(screen.getByText('No work email yet - performance starts once they have an account.')).toBeTruthy();
    expect(screen.queryByText('PERF MOUNTED')).toBeNull();
    cleanup();
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(tab('Performance'));
    expect(await screen.findByText('PERF MOUNTED')).toBeTruthy();
  }, 20000);

  it('stepping with J does not read the checklists or the role requests again', async () => {
    await renderPeople();
    openRow('Mia Mid');
    await waitFor(() => expect(count('getChecklistProgress')).toBeGreaterThan(0));
    const lists = count('getChecklistProgress'), roles = count('getRoleChangeRequests');
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => expect(pageName()).not.toBe('Mia Mid'));
    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => expect(pageName()).toBe('Mia Mid'));
    expect(count('getChecklistProgress')).toBe(lists);
    expect(count('getRoleChangeRequests')).toBe(roles);
  }, 20000);

  it('a tick on the Checklists tab re-reads the progress once; opening and closing the page does not', async () => {
    await renderHost();
    await waitFor(() => expect(count('getChecklistProgress')).toBeGreaterThan(0));
    const lists = count('getChecklistProgress'), people = count('getEmployees');
    openRow('Mia Mid');
    expect(pageName()).toBe('Mia Mid');
    fireEvent.click(tab('Checklists'));
    await act(async () => {});
    expect(count('getChecklistProgress')).toBe(lists);                     // opening read nothing
    fireEvent.click(screen.getByRole('button', { name: 'Fake Step Tick' }));
    await waitFor(() => expect(count('getChecklistProgress')).toBe(lists + 1));
    expect(count('getEmployees')).toBe(people);                            // the progress alone
    act(() => go('hr-people'));
    await waitFor(() => expect(pageName()).toBe(''));
    await act(async () => {});
    expect(count('getChecklistProgress')).toBe(lists + 1);                 // closing read nothing
  }, 20000);

  it('a file added on Documents re-reads the progress too (an ID on file ticks a step by itself)', async () => {
    data.uploadEmployeeDoc = { id: 'd9', fileName: 'license.pdf', kind: 'id', sizeBytes: 4096 };
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(tab('Documents'));
    fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(count('getChecklistProgress')).toBeGreaterThan(0));
    const lists = count('getChecklistProgress');
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'license.pdf', { type: 'application/pdf' })] } });
    expect(await screen.findByRole('button', { name: 'license.pdf' })).toBeTruthy();
    await waitFor(() => expect(count('getChecklistProgress')).toBe(lists + 1));
  }, 20000);

  it('Provision keeps the one-time password on screen: J and a click outside do not close it, Done does', async () => {
    data.provisionEmployee = { employee: MIA, steps: [{ step: 'm365_user', status: 'ok' }], tempPassword: 'Temp-4821' };
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(screen.getByRole('button', { name: 'Fake Provision' }));
    const scrim = () => document.querySelector('[data-prov-popup]');
    fireEvent.keyDown(window, { key: 'j' });
    expect(pageName()).toBe('Mia Mid');                      // the walker stands still under the popup
    expect(scrim()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Provision Now/ }));
    expect(await screen.findByText('Temp-4821')).toBeTruthy();
    fireEvent.click(scrim());
    fireEvent.keyDown(window, { key: 'j' });
    expect(screen.getByText('Temp-4821')).toBeTruthy();
    expect(pageName()).toBe('Mia Mid');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(scrim()).toBeNull();
  }, 20000);

  it('before a run, a click outside still closes Provision', async () => {
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(screen.getByRole('button', { name: 'Fake Provision' }));
    fireEvent.click(document.querySelector('[data-prov-popup]'));
    expect(document.querySelector('[data-prov-popup]')).toBeNull();
  }, 20000);
});

describe('a pay document on the Documents tab', () => {
  const needsCheck = () => Promise.reject(Object.assign(new Error('Fresh sign-in needed'), { status: 403, detail: { code: 'stepup_required' } }));
  async function openDoc() {
    data.getEmployeeDocs = [{ id: 'd1', fileName: 'paystub.pdf', kind: 'other', sizeBytes: 2048 }];
    const tabs = [];            // the tab each press opened: pointed at the file, or closed again
    vi.spyOn(window, 'open').mockImplementation(() => { const t = { location: { href: '' }, close: vi.fn() }; tabs.push(t); return t; });
    await renderPeople();
    openRow('Mia Mid');
    fireEvent.click(tab('Documents'));
    fireEvent.click(await screen.findByRole('button', { name: 'paystub.pdf' }));
    return tabs;
  }

  it('asks for the fresh sign-in, then opens the file', async () => {
    let asked = 0;
    fn.getDocUrl = () => (asked++ ? Promise.resolve({ url: 'https://files.example/paystub' }) : needsCheck());
    stepUp.mockResolvedValue({ ok: true });
    const tabs = await openDoc();
    await waitFor(() => expect(tabs.at(-1).location.href).toBe('https://files.example/paystub'));
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  }, 20000);

  it('a canceled check does nothing', async () => {
    fn.getDocUrl = needsCheck;
    stepUp.mockResolvedValue({ ok: false, cancelled: true });
    const tabs = await openDoc();
    await waitFor(() => expect(stepUp).toHaveBeenCalledTimes(1));
    expect(tabs.map((t) => t.location.href)).toEqual(['']);
    expect(tabs[0].close).toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  }, 20000);

  it('a check that did not complete says so', async () => {
    fn.getDocUrl = needsCheck;
    stepUp.mockResolvedValue({ ok: false });
    const tabs = await openDoc();
    expect((await screen.findByRole('alert')).textContent).toContain('Identity check did not complete.');
    expect(tabs.map((t) => t.location.href)).toEqual(['']);
  }, 20000);
});

describe('the sentence', () => {
  it('counts what a More Details filter leaves, like the list under it', async () => {
    data.hrCustomFields = [{ fieldKey: 'shirt', label: 'Shirt Size', fieldType: 'text' }];
    await renderPeople();
    expect(screen.getByRole('button', { name: '3 people' })).toBeTruthy();
    fireEvent.change(await screen.findByLabelText('Show a More Details field'), { target: { value: 'shirt' } });
    fireEvent.change(screen.getByLabelText('Filter by Shirt Size'), { target: { value: 'large' } });
    expect(screen.getByRole('button', { name: '1 person' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '3 people' })).toBeNull();
  }, 20000);
});
