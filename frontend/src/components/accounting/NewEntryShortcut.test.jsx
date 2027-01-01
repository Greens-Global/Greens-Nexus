import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// + Entry in the top bar, the bolt and C then J (Neil, 12/30/2026): only
// for the people who may write to Intacct, and one way to start behind all three.
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [{ name: 'Pat Lee', username: 'pat@example.com' }] }) }));
vi.mock('../../bffAuth', () => ({ BFF_MODE: false, bffLogout: vi.fn() }));
vi.mock('../NotificationBell', () => ({ default: () => null }));
vi.mock('../../support/HelpMenu', () => ({ default: () => null }));
vi.mock('../MyProfileModal', () => ({ default: () => null }));
vi.mock('./entryEditor/EntryEditor', () => ({ EntryEditorSheet: ({ fresh, onClose }) => <div role="dialog" aria-label="New Journal Entry">{JSON.stringify(fresh)}<button onClick={onClose}>Leave</button></div> }));
const alert = vi.hoisted(() => vi.fn());
vi.mock('../../ui/dialog', async (orig) => ({ ...(await orig()), dialog: { alert } }));
const entryDrafts = vi.fn();
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => (k === 'entryDrafts' ? entryDrafts : () => Promise.resolve({})) }) }));
let ROLE = {};
vi.mock('../../contexts/RoleContext', async (orig) => ({ ...(await orig()), useRole: () => ROLE }));
vi.mock('../../contexts/InventoryContext', () => ({ useInventory: () => ({ items: [], checkouts: [] }) }));
vi.mock('../../contexts/RequisitionContext', () => ({ useRequisitions: () => ({ requisitions: [] }) }));
const { default: TopHeader } = await import('../TopHeader');
const { HeaderTabsProvider } = await import('../ModuleTabs');

// The highest tier, Accounting at Full: everything but the access itself.
const person = (canPostEntries) => ({ myRole: 'owner', myEmail: 'pat@example.com', isExternal: false, actingAs: null, can: () => true, canPostEntries,
  myGrantedModules: new Map([['accounting', 'full'], ['tasks', 'full']]), canAccessModule: () => true });
const bar = (view) => render(<HeaderTabsProvider><TopHeader title="x" activeView={view} theme="light" onThemeToggle={() => {}} onNavigate={() => {}} /></HeaderTabsProvider>);
const button = () => screen.queryByRole('button', { name: 'New Journal Entry' });
const keys = (...ks) => ks.forEach((key) => fireEvent.keyDown(document.body, { key }));
const DRAFT = { id: 'd7', description: 'Rent accrual', date: '2026-12-31', state: 'editing', cents: 125000 };

beforeEach(() => { entryDrafts.mockReset().mockResolvedValue({ may: true, drafts: [] }); alert.mockReset(); });
afterEach(cleanup);

describe('New Journal Entry from the top bar', () => {
  it('is nowhere for somebody without the access, whatever their tier', async () => {
    ROLE = person(false);
    bar('accounting');
    expect(button()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Quick Actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Journal Entry' })).toBeNull();
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    keys('c', 'j');
    window.dispatchEvent(new CustomEvent('nexus:new-journal-entry'));
    await act(async () => {});
    expect(entryDrafts).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is one click in Accounting, and not in the bar anywhere else', async () => {
    ROLE = person(true);
    bar('tasks');
    expect(button()).toBeNull();
    cleanup();
    bar('accounting');
    expect(button().textContent).toBe('Entry');
    fireEvent.click(button());
    expect((await screen.findByRole('dialog', { name: 'New Journal Entry' })).textContent).toContain('{"journal":""}');
    fireEvent.click(screen.getByText('Leave'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('starts from the bolt and from C then J on any screen', async () => {
    ROLE = person(true);
    bar('tasks');
    fireEvent.click(screen.getByRole('button', { name: 'Quick Actions' }));
    expect(document.querySelector('.qc-tile').textContent).toBe('Journal Entry');
    fireEvent.click(document.querySelector('.qc-tile'));
    fireEvent.click(await screen.findByText('Leave'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    keys('c', 'j');
    expect(await screen.findByRole('dialog', { name: 'New Journal Entry' })).toBeTruthy();
    keys('c', 'j');                                            // never a second one over it
    await act(async () => {});
    expect(entryDrafts).toHaveBeenCalledTimes(2);
  });

  it('shows what they have not finished first', async () => {
    ROLE = person(true);
    entryDrafts.mockResolvedValue({ may: true, drafts: [DRAFT] });
    bar('accounting');
    fireEvent.click(button());
    fireEvent.click(await screen.findByText('Rent accrual'));
    expect(screen.getByRole('dialog', { name: 'New Journal Entry' }).textContent).toContain('{"draftId":"d7"}');
    fireEvent.click(screen.getByText('Leave'));
    fireEvent.click(button());
    fireEvent.click(await screen.findByRole('button', { name: 'Start a New One' }));
    expect(screen.getByRole('dialog', { name: 'New Journal Entry' }).textContent).toContain('{"journal":""}');
  });

  it('opens nothing when the server says the access is gone, and says so', async () => {
    ROLE = person(true);
    entryDrafts.mockResolvedValue({ may: false, drafts: [] });
    bar('accounting');
    fireEvent.click(button());
    await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringContaining('Post To Intacct'), { title: 'You Cannot Post Entries' }));
    expect(screen.queryByRole('dialog', { name: 'New Journal Entry' })).toBeNull();
  });
});
