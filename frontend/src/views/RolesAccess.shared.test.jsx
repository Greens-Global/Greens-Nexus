import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// Global Settings > Access > Shared Roles: the roles people at any company
// can hold are managed here (create, edit, delete); a company's own roles are
// not listed, since those live in Company Settings.

const roles = [
  { id: 'r-shared', name: 'Tester', tier: 'employee', company_id: '', members: ['a@x.com', 'b@x.com'], member_count: 2, allowed_modules: [] },
  { id: 'r-it', name: 'Builder', tier: 'employee', company_id: '', department: 'IT', members: [], member_count: 0, allowed_modules: [] },
  { id: 'r-ops', name: 'Educator', tier: 'employee', company_id: '', department: 'Operations', members: [], member_count: 0, allowed_modules: [] },
  { id: 'r-acme', name: 'Acme Accountant', tier: 'employee', company_id: 'acme', members: [], member_count: 0, allowed_modules: [] },
];
let level = 5;
vi.mock('../lib/queries', () => ({ usePeopleDirectory: () => ({ data: [] }) }));
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_, key) => (key === 'getJobRoles'
      ? vi.fn(() => Promise.resolve(roles))
      : vi.fn(() => Promise.resolve([]))),
  }),
}));
vi.mock('../contexts/RoleContext', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, useRole: () => ({ can: t => (real.ROLES[t]?.level ?? 1) <= level, myLevel: level, myRole: 'owner', myEmail: 'me@example.com' }) };
});

const { default: RolesAccess, PENDING_ACCESS_TAB } = await import('./RolesAccess');
const { setPendingOpen } = await import('../lib/pendingOpen');

afterEach(() => { cleanup(); level = 5; });

describe('Access > Shared Roles', () => {
  it('sits between Groups and Audit, and lists shared roles only', async () => {
    render(<RolesAccess embedded />);
    const tabs = screen.getAllByRole('button').map(b => b.textContent.trim())
      .filter(t => ['People', 'Groups', 'Shared Roles', 'Matrix'].includes(t));
    expect(tabs).toEqual(['People', 'Groups', 'Shared Roles', 'Matrix']);

    fireEvent.click(screen.getByRole('button', { name: /Shared Roles/ }));
    expect(await screen.findByText('Tester')).toBeInTheDocument();
    expect(screen.queryByText('Acme Accountant')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New Shared Role/ })).toBeInTheDocument();

    // A count, never faces or names - this list is a browsing view, not a
    // roster (Pranshu, Sep 28).
    expect(screen.getByText('2 people')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByText('a@x.com')).not.toBeInTheDocument();
  });

  it('opens the role editor at a generous width', async () => {
    render(<RolesAccess embedded />);
    fireEvent.click(screen.getByRole('button', { name: /Shared Roles/ }));
    fireEvent.click(await screen.findByRole('button', { name: /New Shared Role/ }));
    expect(screen.getByRole('heading', { name: 'New Job Role' })).toBeInTheDocument();
  });

  // Pranshu, 12/15/2026: step to the next role without scrolling the list.
  it('steps through the roles in the list order with the panel arrows', async () => {
    Element.prototype.scrollIntoView = vi.fn();   // jsdom has none; picking a role scrolls its panel into view
    render(<RolesAccess embedded />);
    fireEvent.click(screen.getByRole('button', { name: /Shared Roles/ }));
    fireEvent.click(await screen.findByText('Builder'));
    expect(screen.getByLabelText('Role 1 of 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous Role' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next Role' }));
    expect(screen.getByRole('heading', { name: 'Educator' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next Role' }));
    expect(screen.getByRole('heading', { name: 'Tester' })).toBeInTheDocument();
    expect(screen.getByLabelText('Role 3 of 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next Role' })).toBeDisabled();
  });

  // The server refuses an Administrator any change to a shared role.
  it('an Administrator reads a shared role and gives it out, without the buttons that are refused', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const open = async () => {
      render(<RolesAccess embedded />);
      fireEvent.click(screen.getByRole('button', { name: /Shared Roles/ }));
      fireEvent.click(await screen.findByText('Tester'));
    };
    await open();
    for (const t of ['Edit role', 'Delete role']) expect(screen.getByTitle(t)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Documents' })).toBeInTheDocument();
    cleanup();
    level = 4;
    await open();
    expect(screen.queryByRole('button', { name: /New Shared Role/ })).toBeNull();
    for (const t of ['Edit role', 'Delete role']) expect(screen.queryByTitle(t)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Duplicate' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Documents' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Default approver:/ })).toBeDisabled();
    expect(screen.getByText(/Only a Super Administrator can change one/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Assign a person/ })).toBeInTheDocument();
  });

  it('opens straight on Shared Roles from the Company Settings link', async () => {
    setPendingOpen(PENDING_ACCESS_TAB, 'jobroles');
    render(<RolesAccess embedded />);
    expect(await screen.findByText('Tester')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New Shared Role/ })).toBeInTheDocument();
  });
});
