import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

// Tasks from tickets (Oct 14 2026): Create Task from Ticket is one server
// call that links both sides; the new task opens straight away, and closing
// it comes back to the ticket. On the 12/05/2026 screen Tasks sits under More
// Details in the details column (there are no tabs on a computer).

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: 'agent@example.com' }),
}));
vi.mock('./ticketAccess', () => ({ useTicketAccess: () => ({ canWorkQueue: true, canReadInternal: true, canDelete: true, canManageDesk: true }) }));
vi.mock('../api', () => {
  const empty = () => Promise.resolve([]);
  return { api: new Proxy({}, { get: () => empty }) };
});
// The task drawer stands in as a stub: this is about the ticket's side.
vi.mock('../tasks/TaskDetailDrawer', async (importOriginal) => ({
  ...(await importOriginal()),
  default: ({ taskId, onClose, onBackToTicket }) => (
    <div role="dialog" aria-label="task">
      Task {taskId}
      <button onClick={onClose}>Close Task</button>
      <button onClick={onBackToTicket}>Back to Ticket</button>
    </div>
  ),
}));
const TICKET = {
  id: 't1', code: '000123', subject: 'Printer jam', status: 'open', priority: 'medium', type: 'incident',
  requesterId: 'req@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {}, taskIds: [],
};
const createTaskFromTicket = vi.fn(() => Promise.resolve({ task: { id: 'task9' }, ticket: { ...TICKET, taskIds: ['task9'] } }));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: [TICKET], tasks: [], projects: [], myEmail: 'agent@example.com',
    nameOf: (e) => e, updateTicket: vi.fn(), createTaskFromTicket, refresh: vi.fn() }),
}));

const { TicketDrawer } = await import('./TicketsView');

afterEach(() => { cleanup(); createTaskFromTicket.mockClear(); });

const openMore = () => fireEvent.click(screen.getByRole('button', { name: /More Details/ }));

describe('Create Task from Ticket', () => {
  it('sits under More Details, makes the task in one call and opens it', async () => {
    render(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: /Create Task from Ticket/ })).toBeNull();
    openMore();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Create Task from Ticket/ })); });
    expect(createTaskFromTicket).toHaveBeenCalledWith('t1');
    expect(screen.getByRole('dialog', { name: 'task' }).textContent).toContain('task9');
  });

  it('closing the task comes back to the ticket as it was left', async () => {
    const onClose = vi.fn();
    // A bell that lands on Activity opens More Details, where Tasks also is.
    render(<TicketDrawer ticketId="t1" initialTab="activity" onClose={onClose} />);
    expect(screen.queryByRole('button', { name: 'Overview' })).toBeNull();   // no tabs on a computer
    expect(screen.queryByRole('button', { name: 'Activity' })).toBeNull();
    expect(screen.getByRole('button', { name: /More Details/ }).getAttribute('aria-expanded')).toBe('true');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Create Task from Ticket/ })); });
    fireEvent.click(screen.getByRole('button', { name: 'Close Task' }));
    expect(screen.queryByRole('dialog', { name: 'task' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();                  // the ticket itself stays open
    expect(screen.getByText('Tasks')).toBeTruthy();         // More Details is still open
    expect(screen.getByTestId('ticket-thread')).toBeTruthy();
  });
});
