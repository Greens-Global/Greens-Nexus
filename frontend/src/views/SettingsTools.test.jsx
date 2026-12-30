import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, within } from '@testing-library/react';

// Settings -> Tools: each card is gated like its backend route (hidden, never
// disabled). Act As lives in the profile menu (components/ToolsMenu.jsx).

// Every call answers {} unless a test says what it answers.
const answers = {};
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_, key) => (...args) => (answers[key] ? answers[key](...args) : Promise.resolve({})) }),
}));
const openPersonProfile = vi.fn();
vi.mock('../lib/personNav', () => ({ openPersonProfile: (...a) => openPersonProfile(...a) }));

const roleState = { value: null };
vi.mock('../contexts/RoleContext', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, useRole: () => roleState.value };
});

const LEVEL = { employee: 1, supervisor: 2, manager: 3, administrator: 4, owner: 5 };
function makeRole(myRole, { grants = {}, hrScope = null, actingAs = null } = {}) {
  const myGrantedModules = new Map(Object.entries(grants));
  const can = (min) => LEVEL[myRole] >= (LEVEL[min] ?? 1);
  const RANK = { viewer: 1, editor: 2, full: 3, owner: 4 };
  return {
    myRole, hrScope, actingAs, can, myGrantedModules,
    canAccessModule: (id, minRole, lvl = 'viewer') => (!minRole || can(minRole)) || (RANK[myGrantedModules.get(id)] ?? 0) >= RANK[lvl],
    startActAs: vi.fn(), stopActAs: vi.fn(() => Promise.resolve()),
  };
}

const SettingsTools = (await import('./SettingsTools')).default;

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); openPersonProfile.mockClear(); for (const k of Object.keys(answers)) delete answers[k]; });

describe('SettingsTools', () => {
  it('has no troubleshooting card', () => {
    roleState.value = makeRole('administrator');
    render(<SettingsTools />);
    expect(screen.queryByText('Troubleshooting')).not.toBeInTheDocument();
    expect(screen.queryByText(/Diagnostic/)).not.toBeInTheDocument();
  });

  it('has no Act As card - it moved to the profile menu', () => {
    roleState.value = makeRole('manager');
    render(<SettingsTools />);
    expect(screen.queryByTestId('tool-act-as')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tool-m365')).not.toBeInTheDocument();
    expect(screen.getByText('No tools here for your access.')).toBeInTheDocument();
  });

  it('gives an Administrator the directory sync, unless their People access is company-limited', () => {
    roleState.value = makeRole('administrator');
    render(<SettingsTools />);
    expect(screen.getByRole('button', { name: /Sync Now/ })).toBeEnabled();
    cleanup();
    roleState.value = makeRole('administrator', { hrScope: ['ent-a'] });
    render(<SettingsTools />);
    expect(screen.queryByTestId('tool-m365')).not.toBeInTheDocument();
  });
});

// The directory sync lists, it does not link or remove (Neil, 12/29/2026): it
// never links people in bulk and never deletes a person. It says who it
// found, and each is confirmed on that person's own page in People.
describe('SettingsTools - what the directory sync found', () => {
  // Press Sync Now and let the run end with this status (the poll waits 2.5 s).
  async function runSync(status) {
    answers.syncM365TwoWayStatus = () => Promise.resolve(status);
    roleState.value = makeRole('administrator');
    vi.useFakeTimers();
    render(<SettingsTools />);
    fireEvent.click(screen.getByRole('button', { name: /Sync Now/ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    vi.useRealTimers();
    return screen.findByText(/^Last run/);
  }
  const done = (pull) => ({ phase: 'done', pushedOk: 2, pull });

  it('lists who can be linked and who looks like a mailbox or a room, and says no count of linked or removed', async () => {
    const line = await runSync(done({ created: 1, linked: 0, updated: 3, removed: [],
      canLink: [{ id: 'e1', name: 'Ana Ruiz', workEmail: 'ana@x.com' }, { id: 'e2', name: 'Bo Li', workEmail: 'bo@x.com' }],
      notPeople: [{ id: 'e9', name: 'Front Desk', workEmail: 'frontdesk@x.com', why: 'A shared mailbox, not a person' }] }));
    expect(line.textContent).toContain('Complete: 1 added · 3 updated · 2 sent to Microsoft 365.');
    expect(line.textContent).not.toMatch(/linked|removed/);

    const link = within(screen.getByTestId('sync-can-link'));
    expect(link.getByText('2 can be linked to their Microsoft 365 account')).toBeInTheDocument();
    expect(link.getByText('Open a person and press Link Microsoft Account - it asks first what the first sync will move.')).toBeInTheDocument();
    expect(link.getByText('ana@x.com')).toBeInTheDocument();
    expect(link.getByText('bo@x.com')).toBeInTheDocument();
    fireEvent.click(link.getByRole('button', { name: 'Ana Ruiz' }));
    expect(openPersonProfile).toHaveBeenCalledWith('ana@x.com');            // their page in People, where linking is a press

    const not = within(screen.getByTestId('sync-not-people'));
    expect(not.getByText('1 looks like a shared mailbox or a room in Microsoft 365')).toBeInTheDocument();
    expect(not.getByText('Nothing was removed. Remove one from Nexus on their page if they are not a person.')).toBeInTheDocument();
    expect(not.getByText('A shared mailbox, not a person')).toBeInTheDocument();
    fireEvent.click(not.getByRole('button', { name: 'Front Desk' }));
    expect(openPersonProfile).toHaveBeenLastCalledWith('frontdesk@x.com');
    // Nothing on this screen links or removes anyone.
    expect(screen.queryByRole('button', { name: /^Link|^Remove/ })).not.toBeInTheDocument();
  });

  it('says "look" for several, and draws only the group that has someone', async () => {
    await runSync(done({ updated: 0, canLink: [],
      notPeople: [{ id: 'r1', name: 'Board Room', workEmail: 'boardroom@x.com', why: 'A room' }, { id: 'r2', name: 'Info', workEmail: 'info@x.com', why: 'A shared mailbox' }] }));
    expect(screen.getByText('2 look like a shared mailbox or a room in Microsoft 365')).toBeInTheDocument();
    expect(screen.queryByTestId('sync-can-link')).not.toBeInTheDocument();
  });

  it('draws neither group when the sync found nobody', async () => {
    const line = await runSync(done({ updated: 4, linked: 0, removed: [], canLink: [], notPeople: [] }));
    expect(line.textContent).toContain('Complete: 4 updated · 2 sent to Microsoft 365.');
    expect(screen.queryByTestId('sync-can-link')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sync-not-people')).not.toBeInTheDocument();
  });

  it('reads an older answer without the two lists as nobody found, and still says no linked count', async () => {
    const line = await runSync(done({ created: 0, linked: 7, updated: 2 }));
    expect(line.textContent).toContain('Complete: 2 updated · 2 sent to Microsoft 365.');
    expect(line.textContent).not.toMatch(/linked/);
    expect(screen.queryByTestId('sync-can-link')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sync-not-people')).not.toBeInTheDocument();
  });

  it('a run that failed lists nobody', async () => {
    const line = await runSync({ phase: 'failed', errors: [{ error: 'Microsoft 365 did not answer' }] });
    expect(line.textContent).toContain('Failed: Microsoft 365 did not answer.');
    expect(screen.queryByTestId('sync-can-link')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sync-not-people')).not.toBeInTheDocument();
  });
});
