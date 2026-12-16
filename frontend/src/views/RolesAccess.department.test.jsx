import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

// Pranshu, 12/16/2026: the Department box only suggested what matched the
// letters already typed ("IT" showed IT alone). It is a dropdown of every
// department now, and a shared role offers every company's.

vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_, k) => (k === 'getProjectDepartments'
    ? vi.fn(() => Promise.resolve([{ name: 'Admin' }, { name: 'IT' }, { name: 'Operations' }, { name: 'it' }]))
    : vi.fn(() => Promise.resolve([]))) }),
}));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: vi.fn(() => Promise.resolve(true)) } }));

const { RoleEditor } = await import('./RolesAccess');

afterEach(() => { cleanup(); });

const optionsOf = (select) => [...select.options].map(o => o.textContent);

describe('Role editor - department', () => {
  it('a shared role lists every department once, with its own kept, whatever is picked', async () => {
    const role = { id: 'r1', name: 'Administration Associate', tier: 'employee', department: 'IT', description: '', allowed_modules: [] };
    render(<RoleEditor role={role} jobRoles={[role, { id: 'r2', name: 'Payroll Clerk', department: 'Accounting' }]}
      onClose={() => {}} onSaved={() => {}} onErr={() => {}} />);
    const select = screen.getByDisplayValue('IT');
    await waitFor(() => expect(optionsOf(select)).toEqual(['Other (No Department)', 'Accounting', 'Admin', 'IT', 'Operations']));
  });

  it("a company's role offers that company's departments", () => {
    const role = { id: 'r1', name: 'Site Manager', tier: 'employee', department: '', description: '', allowed_modules: [] };
    render(<RoleEditor role={role} jobRoles={[role]} departments={['Operations', 'Construction']}
      onClose={() => {}} onSaved={() => {}} onErr={() => {}} />);
    expect(optionsOf(screen.getByDisplayValue('Other (No Department)'))).toEqual(['Other (No Department)', 'Construction', 'Operations']);
  });
});
