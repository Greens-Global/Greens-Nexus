import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Settings > Operations > Cubby Tasks (Neil, Oct 30 2026): both switches start
// off, each facility picks a project that saves on change, the last run is
// summarized, and only people the server says may edit can change anything.

const api = { getCubbyTaskSettings: vi.fn(), saveCubbyTaskSettings: vi.fn(), runCubbyTaskSync: vi.fn(),
  getPeopleDirectory: vi.fn() };
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => api[k](...a) }) }));

const { default: CubbyTasksSettings } = await import('./CubbyTasksSettings');
const { dialog } = await import('../ui/dialog');

const BASE = {
  on: false, closeInCubby: false, projects: {}, updatedBy: '', updatedAt: '',
  facilities: [{ id: 'fac_a', name: 'Greens Storage Temecula', internalName: '01 - GS Temecula' },
    { id: 'fac_b', name: 'Greens Storage Valley Center', internalName: '02 - GS Valley' }],
  projectOptions: [{ id: 'p1', name: 'GS Temecula Operations', ownerEmail: 'v@x.com' }, { id: 'p2', name: 'GS Valley Operations', ownerEmail: '' }],
  warehouseConfigured: true, writeConfigured: false, writeKeyEnv: 'CUBBY_MANAGER_API_KEY',
  linked: 0, linkedOpen: 0, pending: 0, pendingErrors: [], stuck: 0, lastRun: {}, canEdit: true,
};

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.getPeopleDirectory.mockResolvedValue([{ email: 'miranda@x.com', name: 'Miranda Cole', status: 'active' }]);
});

describe('Cubby Tasks settings', () => {
  it('starts off, lists the facilities with a project picker each, and has no run yet', async () => {
    api.getCubbyTaskSettings.mockResolvedValue(BASE);
    render(<CubbyTasksSettings />);
    const on = await screen.findByRole('switch', { name: 'Bring Cubby Tasks Into Nexus' });
    expect(on.checked).toBe(false);
    expect(screen.getByRole('switch', { name: 'Close Tasks in Cubby' }).checked).toBe(false);
    expect(screen.getByRole('combobox', { name: 'Project for 01 - GS Temecula' }).value).toBe('');
    expect(screen.getByRole('combobox', { name: 'Project for 02 - GS Valley' })).toBeTruthy();
    expect(screen.getByText(/No run yet/)).toBeTruthy();
  });

  it('a facility project saves on change and the switch turns on with a toast', async () => {
    api.getCubbyTaskSettings.mockResolvedValue(BASE);
    api.saveCubbyTaskSettings.mockImplementation(async (patch) => ({ ...BASE, ...patch }));
    const ok = vi.fn();
    render(<CubbyTasksSettings toastOk={ok} />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Project for 01 - GS Temecula' }), { target: { value: 'p1' } });
    await waitFor(() => expect(api.saveCubbyTaskSettings).toHaveBeenCalledWith({ projectsFor: { fac_a: 'p1' } }));
    expect(ok).toHaveBeenCalledWith('01 - GS Temecula tasks go to GS Temecula Operations');
    fireEvent.click(screen.getByRole('switch', { name: 'Bring Cubby Tasks Into Nexus' }));
    await waitFor(() => expect(api.saveCubbyTaskSettings).toHaveBeenCalledWith({ on: true }));
    expect(ok).toHaveBeenCalledWith('Cubby Tasks is on');
  });

  it('two quick picks both stay: each sends its own facility, one after the other', async () => {
    api.getCubbyTaskSettings.mockResolvedValue(BASE);
    const held = [];
    const stored = {};
    api.saveCubbyTaskSettings.mockImplementation((patch) => new Promise((done) => {
      held.push(() => { Object.assign(stored, patch.projectsFor); done({ ...BASE, projects: { ...stored } }); });
    }));
    render(<CubbyTasksSettings />);
    const a = await screen.findByRole('combobox', { name: 'Project for 01 - GS Temecula' });
    const b = screen.getByRole('combobox', { name: 'Project for 02 - GS Valley' });
    fireEvent.change(a, { target: { value: 'p1' } });
    fireEvent.change(b, { target: { value: 'p2' } });
    await waitFor(() => expect(held.length).toBe(1));
    expect(a.disabled && b.disabled).toBe(true);
    held[0]();
    await waitFor(() => expect(held.length).toBe(2));
    held[1]();
    await waitFor(() => expect(b.disabled).toBe(false));
    expect(api.saveCubbyTaskSettings.mock.calls.map(([p]) => p)).toEqual([{ projectsFor: { fac_a: 'p1' } }, { projectsFor: { fac_b: 'p2' } }]);
    expect([a.value, b.value]).toEqual(['p1', 'p2']);
  });

  it('closing in Cubby asks first and warns when the Manager key is missing', async () => {
    api.getCubbyTaskSettings.mockResolvedValue({ ...BASE, on: true });
    api.saveCubbyTaskSettings.mockResolvedValue({ ...BASE, on: true, closeInCubby: true });
    const confirm = vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    render(<CubbyTasksSettings />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Close Tasks in Cubby' }));
    await waitFor(() => expect(api.saveCubbyTaskSettings).toHaveBeenCalledWith({ closeInCubby: true }));
    expect(await screen.findByText(/no Cubby key \(CUBBY_MANAGER_API_KEY or CUBBY_API_KEY\)/)).toBeTruthy();
    expect(confirm).toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('sending edits starts off, asks first, and says when this copy of Nexus sends nothing', async () => {
    api.getCubbyTaskSettings.mockResolvedValue({ ...BASE, on: true });
    api.saveCubbyTaskSettings.mockResolvedValue({ ...BASE, on: true, editInCubby: true, writesHere: false });
    const confirm = vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    render(<CubbyTasksSettings />);
    const edit = await screen.findByRole('switch', { name: 'Send Edits to Cubby' });
    expect(edit.checked).toBe(false);
    fireEvent.click(edit);
    await waitFor(() => expect(api.saveCubbyTaskSettings).toHaveBeenCalledWith({ editInCubby: true }));
    expect(await screen.findByText(/no edits are sent from here/)).toBeTruthy();
    expect(confirm).toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('summarizes the last run, what was skipped, and the queue', async () => {
    api.getCubbyTaskSettings.mockResolvedValue({
      ...BASE, on: true, projects: { fac_a: 'p1' }, linked: 12, linkedOpen: 9, pending: 2,
      pendingErrors: [{ title: 'B306 mislocked', error: 'Cubby returned 500', attempts: 3 }],
      lastRun: { at: '2026-10-31T01:00:00Z', status: 'partial', open: 52, created: 5, updated: 1, reassigned: 0,
        completedFromCubby: 2, reopenedFromCubby: 0, unmapped: { fac_b: 7 }, unmatchedPeople: { 'Vicki Hale': 2 },
        errors: ['Move-out (Greens Storage Valley Center): boom'], warehouse: 'ok', noCreator: [] },
    });
    render(<CubbyTasksSettings />);
    const run = await screen.findByTestId('cubby-tasks-run');
    expect(run.textContent).toContain('finished with errors');
    expect(run.textContent).toContain('52 open in Cubby');
    expect(run.textContent).toContain('5 new in Nexus');
    expect(run.textContent).toContain('Skipped, no project picked: 02 - GS Valley (7)');
    expect(run.textContent).toContain('Vicki Hale (2)');
    expect(run.textContent).toContain('12 Cubby tasks linked, 9 open.');
    expect(run.textContent).toContain('2 changes waiting to go to Cubby (Close Tasks in Cubby is off)');
    expect(screen.getByTestId('cubby-tasks-push-errors').textContent).toContain('B306 mislocked: Cubby returned 500 (tried 3×)');
  });

  it('Sync Now runs the sync and reports what it did', async () => {
    api.getCubbyTaskSettings.mockResolvedValue({ ...BASE, on: true });
    api.runCubbyTaskSync.mockResolvedValue({ ...BASE, on: true, run: { status: 'ok', created: 3, updated: 0, completedFromCubby: 1 } });
    const ok = vi.fn();
    render(<CubbyTasksSettings toastOk={ok} />);
    fireEvent.click(await screen.findByRole('button', { name: /Sync Now/ }));
    await waitFor(() => expect(ok).toHaveBeenCalledWith('Synced: 3 new, 0 updated, 1 completed from Cubby'));
  });

  it('a viewer sees everything disabled', async () => {
    api.getCubbyTaskSettings.mockResolvedValue({ ...BASE, canEdit: false });
    render(<CubbyTasksSettings />);
    expect((await screen.findByRole('switch', { name: 'Bring Cubby Tasks Into Nexus' })).disabled).toBe(true);
    expect(screen.getByRole('combobox', { name: 'Project for 01 - GS Temecula' }).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Sync Now/ })).toBeNull();
    expect(screen.getByText(/Only a Super Administrator/)).toBeTruthy();
  });

  it('a facility store manager saves on change, picked from People (Neil, 12/09/2026)', async () => {
    api.getCubbyTaskSettings.mockResolvedValue(BASE);
    api.saveCubbyTaskSettings.mockResolvedValue({ ...BASE, managers: { fac_a: 'miranda@x.com' } });
    const toastOk = vi.fn();
    render(<CubbyTasksSettings toastOk={toastOk} />);
    const pick = await screen.findByRole('combobox', { name: 'Store manager for 01 - GS Temecula' });
    await waitFor(() => expect(pick.querySelector('option[value="miranda@x.com"]')).toBeTruthy());
    fireEvent.change(pick, { target: { value: 'miranda@x.com' } });
    await waitFor(() => expect(api.saveCubbyTaskSettings).toHaveBeenCalledWith({ managersFor: { fac_a: 'miranda@x.com' } }));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('01 - GS Temecula store manager is Miranda Cole'));
  });

  it('says who is on each Cubby team, and when the teams could not be read (Neil, 12/14/2026)', async () => {
    api.getCubbyTaskSettings.mockResolvedValue({ ...BASE, on: true,
      lastRun: { at: '2026-12-15T10:00:00Z', status: 'ok', toTeam: 37, teamsWarehouse: 'BigQuery did not answer',
        teams: { Operations: { people: 8, noAccount: ['Denise'] } } } });
    render(<CubbyTasksSettings />);
    expect(await screen.findByText(/Operations team in Cubby: 8 people in Nexus, no Nexus account for Denise\./)).toBeTruthy();
    expect(screen.getByText(/37 given to a whole team/)).toBeTruthy();
    expect(screen.getByText(/Teams not read: BigQuery did not answer/)).toBeTruthy();
  });

  it('says which facilities have tasks waiting for a store manager', async () => {
    api.getCubbyTaskSettings.mockResolvedValue({ ...BASE, on: true,
      lastRun: { at: '2026-12-09T10:00:00Z', status: 'ok', noStoreManager: { fac_b: 3 }, toStoreManager: 2, creatorsFixed: 40 } });
    render(<CubbyTasksSettings />);
    expect(await screen.findByText(/Waiting, no store manager picked: 02 - GS Valley \(3\)/)).toBeTruthy();
    expect(screen.getByText(/40 older tasks now name who made them in Cubby/)).toBeTruthy();
  });
});
