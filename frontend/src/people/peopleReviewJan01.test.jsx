import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';

// People review fixes (01/01/2027), the screens:
//   - a right-to-work document number comes as its last four, with Show; a save never sends one nobody typed
//   - Work Email is read only, and says why, where the server refuses it
//   - limits that could not be read are never "Every company"
//   - what Change Status did not do is the toast that stays
//   - a touch the system took back drops nobody on the Organizational Chart
//   - Provision is off where the site may not write to Microsoft
const calls = [];
const answers = {};
const fails = {};
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (...args) => {
      calls.push([key, args]);
      if (fails[key]) return Promise.reject(new Error(fails[key]));
      return Promise.resolve(key in answers ? answers[key] : []);
    },
  });
  return { api, default: api };
});
vi.mock('../components/RoleChangeRequests', () => ({ RoleChangeRequestCard: () => null, RoleHistory: () => null }));
vi.mock('../components/HiringPacket', () => ({ PaperworkStatus: () => null }));
const role = { level: 4, email: 'hr@x.com' };
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ canAccessModule: () => true, can: () => role.level >= 5, myLevel: role.level, myEmail: role.email, assignRole: vi.fn() }),
}));

afterEach(() => {
  cleanup(); calls.length = 0; role.level = 4; role.email = 'hr@x.com';
  for (const o of [answers, fails]) for (const k of Object.keys(o)) delete o[k];
});
const sent = (key) => calls.filter(([k]) => k === key).map(([, a]) => a);
const ANA = { id: 'e1', firstName: 'Ana', lastName: 'Ray', workEmail: 'ana@x.com', status: 'active', identityType: 'internal', tier: '', personal: {}, contractor: {} };

describe('the right-to-work document number', () => {
  const e = { ...ANA, compliance: { docType: 'national_id', docNumberLast4: '6789', status: 'verified' } };
  const draw = async (props = {}) => {
    const { default: ComplianceTab } = await import('./ComplianceTab');
    answers.updateEmployee = e;
    render(<ComplianceTab e={e} canEdit toastErr={vi.fn()} {...props} />);
  };
  const save = async () => {
    fireEvent.click(screen.getAllByRole('button').find((b) => /^Save$/.test(b.textContent.trim())));
    await waitFor(() => expect(sent('updateEmployee').length).toBe(1));
    return sent('updateEmployee')[0][1].compliance;
  };

  it('shows its last four, and the whole of it only on Show', async () => {
    answers.revealPersonSecret = { value: '123-45-6789' };
    await draw();
    expect(screen.getByText('•••• 6789')).toBeTruthy();
    expect(sent('revealPersonSecret').length).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Show Document Number' }));
    expect(await screen.findByText('123-45-6789')).toBeTruthy();
    expect(sent('revealPersonSecret')).toEqual([['e1', { what: 'docNumber' }]]);
  });

  it('offers no Show to someone who cannot edit', async () => {
    await draw({ canEdit: false });
    expect(screen.getByText('•••• 6789')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Show/ })).toBeNull();
  });

  it('a save of something else leaves the number out', async () => {
    await draw();
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    expect(screen.getByLabelText('Document Number').value).toBe('');
    fireEvent.change(screen.getByLabelText('Verification Status'), { target: { value: 'rejected' } });
    expect(await save()).toEqual({ status: 'rejected' });
  });

  it('a typed one replaces it, and Remove takes it off', async () => {
    await draw();
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    fireEvent.change(screen.getByLabelText('Document Number'), { target: { value: 'P99' } });
    expect(await save()).toEqual({ docNumber: 'P99' });
    cleanup(); calls.length = 0;
    await draw();
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Document Number' }));
    expect(await save()).toEqual({ docNumber: '' });
  });
});

describe('Work Email', () => {
  const box = async (e) => {
    const { default: OverviewTab } = await import('./OverviewTab');
    render(<OverviewTab e={e} canEdit toastOk={vi.fn()} toastErr={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[1]);
    return screen.getByLabelText('Work Email');
  };
  it('is theirs to change for someone at or below their tier, and for a first address', async () => {
    expect((await box(ANA)).disabled).toBe(false);
    cleanup();
    expect((await box({ ...ANA, workEmail: '', tier: '' })).disabled).toBe(false);
  });
  it('is read only, with the reason, for an Administrator and for yourself', async () => {
    expect((await box({ ...ANA, tier: 'admin' })).disabled).toBe(true);
    expect(screen.getByText(/Only a Super Administrator changes the work email/)).toBeTruthy();
    cleanup(); role.email = 'ana@x.com';
    expect((await box(ANA)).disabled).toBe(true);
    expect(screen.getByText(/You can't change your own work email/)).toBeTruthy();
    cleanup(); role.email = 'hr@x.com'; role.level = 5;
    expect((await box({ ...ANA, tier: 'admin' })).disabled).toBe(false);
  });
});

describe('company limits that could not be read', () => {
  it('are said, with Retry, and never read as Every company', async () => {
    const { default: AccessTab } = await import('./AccessTab');
    role.level = 5;
    answers.getEffectiveAccess = { email: ANA.workEmail, tier: 'employee', extra_groups: [], modules: [] };
    fails.getAccessScopes = 'The server did not answer.';
    render(<AccessTab email={ANA.workEmail} toastOk={vi.fn()} toastErr={vi.fn()} />);
    expect(await screen.findByText('Could not load')).toBeTruthy();
    expect(screen.getByText('The server did not answer.')).toBeTruthy();
    expect(screen.queryByText('Every company')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Add a Company' })).toBeNull();
    delete fails.getAccessScopes;
    fireEvent.click(screen.getByRole('button', { name: /Retry|Try Again/i }));
    expect(await screen.findByText('Every company')).toBeTruthy();
  });
});

describe('Change Status', () => {
  const apply = async () => {
    const { default: StatusChangeSheet } = await import('./StatusChangeSheet');
    const shown = [];
    render(<StatusChangeSheet employee={ANA} employees={[]} onClose={() => {}} onSaved={() => {}}
      toastOk={(m) => shown.push(['ok', m])} toastErr={(m) => shown.push(['err', m])} />);
    fireEvent.change(screen.getByLabelText('New Status'), { target: { value: 'inactive' } });
    await screen.findByText(/Also Start/i);
    fireEvent.click(screen.getByRole('button', { name: /Apply/ }));
    await waitFor(() => expect(shown.length).toBeGreaterThan(0));
    return shown;
  };
  it('ends with what did not happen when the checklist did not start', async () => {
    answers.changeEmployeeStatus = { ...ANA, status: 'inactive', problems: ['Their sessions were not ended - press Revoke Sessions in Entra'] };
    answers.getEmployeeChecklists = { checklists: [] };
    fails.startChecklist = 'No template';
    const shown = await apply();
    expect(shown.length).toBe(1);                       // People shows one toast: a second would hide it
    expect(shown[0][0]).toBe('err');
    expect(shown[0][1]).toMatch(/^Status set to Inactive\..*Revoke Sessions in Entra\. The checklist did not start: No template\.$/);
  });
  it('says it once, in green, when everything worked', async () => {
    answers.changeEmployeeStatus = { ...ANA, status: 'inactive', problems: [] };
    answers.getEmployeeChecklists = { checklists: [] };
    answers.startChecklist = { kindLabel: 'Leave', total: 6, done: 1, overdue: 0 };
    expect(await apply()).toEqual([['ok', 'Status set to Inactive. Leave checklist started - 5 steps, 0 already due.']]);
  });
});

describe('a drag on the Organizational Chart', () => {
  it('that the system took back changes nobody, then or on the next touch', async () => {
    const { OrgChartTab } = await import('./OrgChartTab');
    document.elementFromPoint = () => null;
    const BO = { ...ANA, id: 'e2', firstName: 'Bo', workEmail: 'bo@x.com' };
    const { container } = render(<OrgChartTab employees={[BO, { ...ANA, managerEmail: 'bo@x.com' }]} onUpdated={vi.fn()} toastOk={vi.fn()} toastErr={vi.fn()} />);
    const all = () => [...container.querySelectorAll('[data-email="ana@x.com"] *')];
    await waitFor(() => expect(all().length).toBeGreaterThan(0));
    const point = (type, x, y) => Object.assign(new Event(type, { bubbles: true }), { clientX: x, clientY: y, button: 0 });
    const live = new Set();
    const [add, remove] = [window.addEventListener, window.removeEventListener];
    const spyAdd = vi.spyOn(window, 'addEventListener').mockImplementation(function on(t, f, o) { if (/^pointer/.test(t)) live.add(f); return add.call(window, t, f, o); });
    const spyRemove = vi.spyOn(window, 'removeEventListener').mockImplementation(function off(t, f, o) { live.delete(f); return remove.call(window, t, f, o); });
    try {
      const before = live.size;
      for (const el of all()) { act(() => { el.dispatchEvent(point('pointerdown', 10, 10)); }); if (live.size > before) break; }
      expect(live.size).toBeGreaterThan(before);        // the card is held
      act(() => { window.dispatchEvent(point('pointermove', 60, 60)); });
      act(() => { window.dispatchEvent(point('pointercancel', 60, 60)); });
      expect(live.size).toBe(before);                   // nothing is left waiting for the next touch
      act(() => { window.dispatchEvent(point('pointerup', 300, 300)); });
      expect(sent('updateEmployee')).toEqual([]);
    } finally { spyAdd.mockRestore(); spyRemove.mockRestore(); }
  });
});

describe('Provision', () => {
  it('is off, and says why, where the site may not write to Microsoft', async () => {
    const { default: MicrosoftAccountButton } = await import('./MicrosoftAccount');
    answers.getM365Account = { state: 'none', email: ANA.workEmail, reason: '', canProvision: false };
    render(<MicrosoftAccountButton e={ANA} canEdit onProvision={vi.fn()} />);
    const b = await screen.findByRole('button', { name: 'Provision' });
    expect(b.disabled).toBe(true);
    expect(b.title).toMatch(/only on the live site/);
  });
});
