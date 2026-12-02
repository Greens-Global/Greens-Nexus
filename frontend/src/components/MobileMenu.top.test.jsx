import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// The phone menu's top. Neil, 11/13/2026: no brand, name or title ("Let's
// reduce bloat"). Neil, 12/02/2026: the Nexus mark and name come back ("isn't
// showing Nexus at the top or the logo") - ONE row, the brand (tap = Dashboard)
// and the close button, the time clock under it, then the modules. Still no
// photo, no person's name, no job title and no tier mark.

vi.mock('@azure/msal-react', () => ({
  useMsal: () => ({ instance: {}, accounts: [{ name: 'Neil Kadakia', username: 'neil@example.com' }] }),
}));
vi.mock('../bffAuth', () => ({ BFF_MODE: false, bffLogout: vi.fn() }));
vi.mock('./Sidebar', () => ({ NAV: [] }));
vi.mock('../lib/peoplePhotos', () => ({ usePersonPhoto: () => 'https://example.test/photos/neil.jpg' }));
vi.mock('../contexts/RoleContext', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    useRole: () => ({
      myRole: 'owner', myTier: 'super', myTitle: 'Chief Executive Officer', isExternal: false,
      can: () => true, myGrantedModules: new Map(),
    }),
  };
});

const MobileMenu = (await import('./MobileMenu')).default;
afterEach(cleanup);

describe('phone menu - the brand, no profile card', () => {
  it('opens on the Nexus mark and name, with no photo, name, title or tier mark', () => {
    const { container } = render(<MobileMenu open onClose={() => {}} onNavigate={() => {}} activeView="tasks" />);
    expect(screen.getAllByRole('button', { name: 'Close menu' }).length).toBe(1);
    const brand = screen.getByRole('button', { name: 'Nexus - go to Dashboard' });
    expect(brand.textContent).toBe('Nexus');
    expect(brand.querySelector('img.dk-mark').getAttribute('src')).toBe('/brand/nexus-n.png');
    // The mark is the only picture: no photo of the person.
    expect([...container.querySelectorAll('img')]).toEqual([brand.querySelector('img')]);
    expect(screen.queryByText('Neil Kadakia')).toBeNull();
    expect(screen.queryByText('NK')).toBeNull();
    expect(screen.queryByText('Chief Executive Officer')).toBeNull();
    expect(screen.queryByLabelText('Super Administrator')).toBeNull();
  });

  it('puts the brand and the close button on one row, the time clock under it', () => {
    const { container } = render(<MobileMenu open onClose={() => {}} onNavigate={() => {}} activeView="tasks" />);
    const head = container.querySelector('.mobile-menu-head');
    const top = head.querySelector('.mobile-menu-top');
    expect(top.querySelector('.mobile-menu-brand')).toBeTruthy();
    expect(top.querySelector('[aria-label="Close menu"]')).toBeTruthy();
    expect(top.querySelector('.mobile-menu-clock')).toBeNull();
    expect(head.querySelector(':scope > .mobile-menu-clock')).toBeTruthy();
  });

  it('a tap on the brand opens the Dashboard and closes the menu', () => {
    const onNavigate = vi.fn();
    const onClose = vi.fn();
    render(<MobileMenu open onClose={onClose} onNavigate={onNavigate} activeView="tasks" />);
    fireEvent.click(screen.getByRole('button', { name: 'Nexus - go to Dashboard' }));
    expect(onNavigate).toHaveBeenCalledWith('dashboard', null);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
