import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

// Development is off the nav (Neil, Aug 11 - not being built), so a role's
// module bundle must not offer it: a grant on it opened nothing (Oct 2).

const updateJobRole = vi.fn((id, body) => Promise.resolve({ id, ...body }));
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_, key) => (key === 'updateJobRole' ? updateJobRole : vi.fn(() => Promise.resolve([]))) }),
}));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: vi.fn(() => Promise.resolve(true)) } }));

const { RoleEditor } = await import('./RolesAccess');

afterEach(() => { cleanup(); });

describe('Role editor - module bundle', () => {
  it('does not offer Development, and still offers the live modules', () => {
    const role = { id: 'r1', name: 'Analyst', tier: 'employee', department: '', description: '', allowed_modules: [] };
    render(<RoleEditor role={role} jobRoles={[role]} onClose={() => {}} onSaved={() => {}} onErr={() => {}} />);
    expect(screen.queryByText('Development')).toBeNull();
    for (const label of ['Operations', 'Construction', 'Asset Management', 'Accounting']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it('puts an x only on the selected level, and the x removes the screen', () => {
    const role = { id: 'r1', name: 'Analyst', tier: 'manager', department: '', description: '',
      allowed_modules: [{ id: 'tasks', level: 'editor' }] };
    render(<RoleEditor role={role} jobRoles={[role]} onClose={() => {}} onSaved={() => {}} onErr={() => {}} />);
    const xs = screen.getAllByRole('button', { name: /^Remove .* access$/ });
    expect(xs).toHaveLength(1);
    const group = xs[0].closest('[role="group"]');
    expect(within(group).getAllByRole('button', { pressed: true })).toHaveLength(1);
    fireEvent.click(xs[0]);
    expect(screen.queryAllByRole('button', { name: /^Remove .* access$/ })).toHaveLength(0);
    // Picking a level brings the x back on that chip.
    fireEvent.click(within(group).getAllByRole('button', { pressed: false })[0]);
    expect(screen.getAllByRole('button', { name: /^Remove .* access$/ })).toHaveLength(1);
  });

  // Neil, 12/30/2026: posting to Intacct is given on purpose, one row at a time.
  it('Check All and Set All leave Post To Intacct as it is', () => {
    const role = { id: 'r1', name: 'Analyst', tier: 'manager', department: '', description: '', allowed_modules: [] };
    render(<RoleEditor role={role} jobRoles={[role]} onClose={() => {}} onSaved={() => {}} onErr={() => {}} />);
    const level = () => within(screen.getByRole('group', { name: 'Accounting - Post To Intacct level' })).queryByRole('button', { pressed: true })?.textContent || '';
    fireEvent.click(screen.getByRole('button', { name: 'Check All' }));
    expect(level()).toBe('');
    fireEvent.click(within(screen.getByRole('group', { name: 'Accounting - Post To Intacct level' })).getByRole('button', { name: 'Editor' }));
    fireEvent.change(screen.getByLabelText('Set every checked screen to one level'), { target: { value: 'full' } });
    expect(level()).toBe('Editor');
    expect(within(screen.getByRole('group', { name: 'Accounting level' })).getByRole('button', { pressed: true }).textContent).toBe('Full');
    fireEvent.click(screen.getByRole('button', { name: 'Check All' }));
    expect(level()).toBe('Editor');
  });

  // Settings review, 01/01/2027: a grant only a Super Administrator may give is
  // never added in bulk, and Compensation - which has no row - is never lost.
  it('bulk actions add no Super-only grant and keep a grant the editor does not show', async () => {
    const role = { id: 'r1', name: 'Payroll', tier: 'manager', department: '', description: '',
      allowed_modules: [{ id: 'hr_comp', level: 'viewer' }, { id: 'tasks', level: 'editor' }] };
    const other = { id: 'r2', name: 'Other', tier: 'manager', allowed_modules: [{ id: 'hr_comp', level: 'full' }, { id: 'sop', level: 'viewer' }] };
    const saved = async (act) => {
      updateJobRole.mockClear();
      render(<RoleEditor role={role} jobRoles={[role, other]} onClose={() => {}} onSaved={() => {}} onErr={() => {}} />);
      act();
      fireEvent.click(screen.getByRole('button', { name: /Save Job Role/ }));
      await waitFor(() => expect(updateJobRole).toHaveBeenCalled());
      cleanup();
      return Object.fromEntries(updateJobRole.mock.calls[0][1].allowed_modules.map(g => [g.id, g.level]));
    };
    const all = await saved(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Check All' }));
      fireEvent.change(screen.getByLabelText('Set every checked screen to one level'), { target: { value: 'full' } });
    });
    expect(all).toMatchObject({ hr_comp: 'viewer', tasks: 'full', accounting: 'full' });
    expect(all).not.toHaveProperty('pfs');
    expect(all).not.toHaveProperty('intacct-post');
    expect(await saved(() => fireEvent.click(screen.getByRole('button', { name: 'Clear All' })))).toEqual({ hr_comp: 'viewer' });
    expect(await saved(() => fireEvent.change(screen.getByLabelText('Inherit this bundle from an existing role'), { target: { value: 'r2' } })))
      .toEqual({ sop: 'viewer', hr_comp: 'viewer' });
    expect((await saved(() => fireEvent.change(screen.getByLabelText(/Seniority tier/), { target: { value: 'employee' } }))).hr_comp).toBe('viewer');
  });
});
