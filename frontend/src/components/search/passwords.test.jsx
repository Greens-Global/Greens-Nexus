// Passwords in the Nexus search (Neil, 12/11/2026, change 1 of
// https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s): the logins I can OPEN
// come first, by name, username, site or department, never a password; Enter
// opens a login the way its Open button does - the username copied, the site
// opened, Passwords asked for the sign-in card. A login I cannot open, one in
// the trash, or someone the left menu does not give Passwords to finds nothing.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';

const state = vi.hoisted(() => ({ passwords: true, external: false }));
const calls = vi.hoisted(() => ({
  cvCredentials: vi.fn(() => Promise.resolve([
    { id: 'c1', name: 'Unifi', username: 'it@x.com', url: 'https://unifi.ui.com/', dept: 'IT', canReveal: true, deletedAt: null },
    { id: 'c2', name: 'account.ui.com', username: 'it@x.com', url: 'https://account.ui.com', dept: 'IT', canReveal: true, deletedAt: null },
    { id: 'c3', name: 'Unifi Gate Keypad', username: '', url: '', dept: 'Operations', canReveal: true, deletedAt: null },
    { id: 'c4', name: 'Unifi Admin (not mine)', username: 'root', url: 'https://unifi.ui.com/', dept: 'IT', canReveal: false, deletedAt: null },
    { id: 'c5', name: 'Old Unifi', username: 'old', url: 'https://unifi.ui.com/', dept: 'IT', canReveal: true, deletedAt: '2026-12-01' },
  ])),
}));
vi.mock('../../api', () => ({
  api: new Proxy({}, {
    get: (_, k) => {
      if (k in calls) return calls[k];
      if (k === 'saveTaskTablePrefs') return () => Promise.resolve({});
      return () => Promise.resolve({ enabled: false });
    },
  }),
}));
vi.mock('../../contexts/RoleContext', () => ({
  useRole: () => ({ myRole: 'supervisor', isExternal: state.external, can: () => false, myGrantedModules: new Map(), myEmail: 'pat@x.com' }),
}));
vi.mock('../../contexts/InventoryContext', () => ({ useInventory: () => ({ items: [], checkouts: [] }) }));
vi.mock('../../contexts/RequisitionContext', () => ({ useRequisitions: () => ({ requisitions: [] }) }));
vi.mock('../Sidebar', () => ({ NAV: [{ view: 'credvault', label: 'Passwords' }], isNavItemVisible: (i) => i.view !== 'credvault' || state.passwords }));
vi.mock('../MobileMenu', () => ({ SUBMENUS: {}, visibleSubs: () => null }));

const { default: GlobalSearch } = await import('../GlobalSearch');
const { resetLoginsSearchCache, resetLinksSearchCache } = await import('./useNexusSearch');
const { __setTablePrefsCache } = await import('../../tasks/tableCols');

const open = (q) => {
  render(<GlobalSearch />);
  fireEvent(window, new CustomEvent('nexus:search-open'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: q } });
};
const navigated = vi.fn();
const onNav = (e) => navigated(e.detail);

beforeEach(() => {
  state.passwords = true; state.external = false;
  resetLoginsSearchCache(); resetLinksSearchCache();
  __setTablePrefsCache({ search: { data: { favorites: [], recents: [] } } });
  window.open = vi.fn();
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.resolve()) }, configurable: true });
  navigated.mockClear(); calls.cvCredentials.mockClear();
  window.addEventListener('nexus:navigate', onNav);
});
afterEach(() => { cleanup(); __setTablePrefsCache(null); window.removeEventListener('nexus:navigate', onNav); });

describe('Passwords in search', () => {
  it('lists the logins I can open first, with the username and site, never one I cannot open or in the trash', async () => {
    open('unifi');
    const label = await screen.findByText('Passwords');
    const group = label.closest('[role="group"]') || label.parentElement.parentElement;
    expect(within(group).getByText('Unifi')).toBeTruthy();
    expect(within(group).getByText('it@x.com · unifi.ui.com')).toBeTruthy();
    expect(within(group).getByText('Unifi Gate Keypad')).toBeTruthy();
    expect(screen.queryByText('Unifi Admin (not mine)')).toBeNull();
    expect(screen.queryByText('Old Unifi')).toBeNull();
  });

  it('Enter opens the first login like its Open button: username copied, site opened, the sign-in card asked for', async () => {
    open('unifi');
    await screen.findByText('Passwords');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('it@x.com');
    expect(window.open).toHaveBeenCalledWith('https://unifi.ui.com/', '_blank', 'noopener,noreferrer');
    expect(navigated).toHaveBeenCalledWith({ view: 'dashboard', sub: 'passwords:signin-c1' });
  });

  it('a login with no site opens its details instead', async () => {
    open('keypad');
    fireEvent.click(await screen.findByText('Unifi Gate Keypad'));
    expect(window.open).not.toHaveBeenCalled();
    expect(navigated).toHaveBeenCalledWith({ view: 'dashboard', sub: 'passwords:cred-c3' });
  });

  it('someone the left menu does not give Passwords to is never asked, and finds no logins', async () => {
    state.passwords = false;
    open('unifi');
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.cvCredentials).not.toHaveBeenCalled();
    expect(screen.queryByText('Passwords')).toBeNull();
  });
});
