import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';

// On a computer the ticket screen saves every field the moment it changes
// (Neil, 12/05/2026 - the hold-until-Done of Oct 1 and the Done button are
// retired there): one save per change, an Undo for Status / Priority /
// Assignee, the old value back when the server refuses, and closing never
// asks about fields. (A phone still holds its edits - TicketPhoneCard tests.)

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: 'agent@example.com' }),
}));
vi.mock('../api', () => {
  const empty = () => Promise.resolve([]);
  return { api: new Proxy({}, { get: () => empty }) };
});
// A plain <select> stands in for the searchable picker - this test is about
// when the drawer saves, not how the picker opens.
vi.mock('./TicketAtoms', async (importOriginal) => ({
  ...(await importOriginal()),
  TicketSelect: ({ value, onChange, options, disabled }) => (
    <select value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {(options || []).map((o) => (Array.isArray(o) ? { id: o[0], label: o[1] } : o))
        .map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  ),
}));
const TICKET = {
  id: 't1', code: '000001', subject: 'Printer jam', status: 'open', priority: 'medium', type: 'incident',
  requesterId: 'req@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {},
};
const updateTicket = vi.fn(() => Promise.resolve(TICKET));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: [TICKET], tasks: [], projects: [], myEmail: 'agent@example.com',
    nameOf: (e) => e, updateTicket, refresh: vi.fn() }),
}));

const { TicketDrawer } = await import('./TicketsView');
const { dialog } = await import('../ui/dialog');

afterEach(() => { cleanup(); updateTicket.mockClear(); vi.restoreAllMocks(); });

const prioritySelect = () => screen.getAllByRole('combobox').find((el) => [...el.options].some((o) => o.value === 'urgent'));

describe('TicketDrawer saves each field as it changes', () => {
  it('saves a field change at once, in one call - no Done, no Unsaved Changes', async () => {
    const onClose = vi.fn();
    render(<TicketDrawer ticketId="t1" onClose={onClose} />);
    await act(async () => { fireEvent.change(prioritySelect(), { target: { value: 'high' } }); });
    expect(updateTicket).toHaveBeenCalledTimes(1);
    expect(updateTicket).toHaveBeenCalledWith('t1', { priority: 'high' });
    expect(screen.queryByText('Unsaved Changes')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('offers Undo after a Priority change, and Undo saves the old value back', async () => {
    const undo = vi.spyOn(dialog, 'undo').mockImplementation(() => {});
    render(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    await act(async () => { fireEvent.change(prioritySelect(), { target: { value: 'high' } }); });
    expect(undo).toHaveBeenCalledTimes(1);
    expect(undo.mock.calls[0][0]).toBe('Priority set to High.');
    await act(async () => { undo.mock.calls[0][1](); });
    expect(updateTicket).toHaveBeenLastCalledWith('t1', { priority: 'medium' });
  });

  it('saves nothing when the value picked is the one it already has', async () => {
    render(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    await act(async () => { fireEvent.change(prioritySelect(), { target: { value: 'medium' } }); });
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('puts the old value back and says why when the save is refused', async () => {
    updateTicket.mockRejectedValueOnce(new Error('This ticket is locked'));
    const alert = vi.spyOn(dialog, 'alert').mockResolvedValue(true);
    const undo = vi.spyOn(dialog, 'undo').mockImplementation(() => {});
    render(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    await act(async () => { fireEvent.change(prioritySelect(), { target: { value: 'high' } }); });
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatch(/not saved.*This ticket is locked/);
    expect(undo).not.toHaveBeenCalled();
    expect(prioritySelect().value).toBe('medium');
  });

  it('closes without asking about fields - they are already saved', async () => {
    const onClose = vi.fn();
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    render(<TicketDrawer ticketId="t1" onClose={onClose} />);
    await act(async () => { fireEvent.change(prioritySelect(), { target: { value: 'high' } }); });
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(ask).not.toHaveBeenCalled();
  });
});
