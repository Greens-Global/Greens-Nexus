import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// People & Access > Matrix is the screen for access reviews: a module missing
// from it hides who holds it (Settings review, 01/01/2027 - ten were, Personal
// Financial Statements among them).

vi.mock('../lib/queries', () => ({ usePeopleDirectory: () => ({ data: [] }) }));
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_, key) => (key === 'getJobRoles'
      ? vi.fn(() => Promise.resolve([{ id: 'r1', name: 'Principal', tier: 'employee', company_id: '', members: [], member_count: 0, allowed_modules: [{ id: 'pfs', level: 'viewer' }] }]))
      : vi.fn(() => Promise.resolve([]))),
  }),
}));
vi.mock('../contexts/RoleContext', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, useRole: () => ({ can: () => true, myLevel: 5, myEmail: 'me@example.com' }) };
});

const { default: RolesAccess, MATRIX_FAMILIES, MATRIX_LEFT_OUT } = await import('./RolesAccess');
const { MODULES } = await import('../contexts/RoleContext');

afterEach(() => { cleanup(); });

describe('Access > Matrix', () => {
  it('has every module in exactly one family, or left out on purpose', () => {
    const placed = [...MATRIX_FAMILIES.flatMap(f => f.modules), ...MATRIX_LEFT_OUT];
    expect([...placed].sort()).toEqual(MODULES.map(m => m.id).sort());
  });

  it('shows who holds Personal Financial Statements', async () => {
    render(<RolesAccess embedded />);
    fireEvent.click(screen.getByRole('button', { name: /^Matrix$/ }));
    await screen.findByText('Principal');
    fireEvent.click(screen.getByTitle(/^Expand: .*Personal Financial Statements/));
    expect(screen.getByTitle(/Personal Financial Statements · Viewer/)).toBeInTheDocument();
  });
});
