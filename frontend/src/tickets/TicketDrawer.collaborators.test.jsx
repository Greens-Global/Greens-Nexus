import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

// Collaborators on a ticket, as on a task (Oct 14 2026): the ticket's
// watchers, picked in the drawer and saved with the rest on Done.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: 'agent@example.com' }),
}));
const PEOPLE = [{ email: 'urmi@example.com', name: 'Urmi Patel' }, { email: 'sai@example.com', name: 'Sai Kumar' }];
vi.mock('./ticketAccess', () => ({ useTicketAccess: () => ({ canWorkQueue: true, canReadInternal: true, canDelete: true, canManageDesk: true }) }));
vi.mock('../api', () => {
  const empty = () => Promise.resolve([]);
  return { api: new Proxy({}, { get: (_, k) => (k === 'getPeopleDirectory' ? () => Promise.resolve(PEOPLE) : empty) }) };
});
const TICKET = {
  id: 't1', code: '000001', subject: 'Printer jam', status: 'open', priority: 'medium', type: 'incident',
  requesterId: 'req@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {},
  watcherIds: ['sai@example.com'],
};
const updateTicket = vi.fn(() => Promise.resolve(TICKET));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: [TICKET], tasks: [], projects: [], myEmail: 'agent@example.com',
    nameOf: (e) => PEOPLE.find((p) => p.email === e)?.name || e, updateTicket, refresh: vi.fn() }),
}));

const { TicketDrawer } = await import('./TicketsView');

afterEach(() => { cleanup(); updateTicket.mockClear(); });

describe('ticket collaborators', () => {
  // On a computer a field saves the moment it changes (12/05/2026) - no Done.
  it('shows who is on it, and an added one is saved at once', async () => {
    render(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    expect(screen.getByText('Collaborators')).toBeTruthy();
    // The task sheet's own cell and menu: a line each with an x, a click opens the list.
    fireEvent.click(await screen.findByRole('button', { name: 'Collaborators: Sai Kumar' }));
    expect(screen.getByPlaceholderText('Search people…')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Urmi Patel')); });
    expect(updateTicket).toHaveBeenCalledTimes(1);
    expect(updateTicket).toHaveBeenCalledWith('t1', { watcherIds: ['sai@example.com', 'urmi@example.com'] });
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('one can be taken off', async () => {
    render(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    const remove = await screen.findByTitle('Remove Sai Kumar');
    await act(async () => { fireEvent.click(remove); });
    expect(updateTicket).toHaveBeenCalledWith('t1', { watcherIds: [] });
  });
});
