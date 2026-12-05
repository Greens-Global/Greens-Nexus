import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

// The requester's Confirm Resolution asks how satisfied they are (Oct 1), and
// the answer then sits with the resolution at the end of the thread. On the
// 12/05/2026 screen nothing is held for a Done: the question comes up the
// moment Confirm Resolution is pressed, the rating and the close save in one
// go, and the ticket stays on screen.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: globalThis.__surveyLevel ?? 1, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: 'req@example.com' }),
}));
vi.mock('../api', () => {
  const empty = () => Promise.resolve([]);
  return { api: new Proxy({}, { get: () => empty }) };
});
const RESOLVED = {
  id: 't1', code: '000007', subject: 'Printer jam', status: 'resolved', priority: 'medium', type: 'incident',
  requesterId: 'req@example.com', assigneeId: 'agent@example.com', approvalStatus: 'none', typeFields: {},
  resolution: 'fixed', resolutionNote: 'Cleared the paper path.', csatRating: 0, csatComment: '',
};
const RATED = { ...RESOLVED, status: 'closed', csatRating: 4, csatComment: 'Quick and friendly.' };
let current = RESOLVED;
const updateTicket = vi.fn(() => Promise.resolve(current));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: [current], tasks: [], projects: [], myEmail: 'req@example.com',
    nameOf: (e) => (e === 'req@example.com' ? 'Rita Requester' : e), updateTicket, refresh: vi.fn() }),
}));

const { TicketDrawer } = await import('./TicketsView');

afterEach(() => { cleanup(); updateTicket.mockClear(); current = RESOLVED; globalThis.__surveyLevel = undefined; });

describe('Confirm Resolution asks for a satisfaction survey', () => {
  it('opens the survey at once, which saves the rating and the close in one go', async () => {
    const onClose = vi.fn();
    render(<TicketDrawer ticketId="t1" onClose={onClose} />);
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Confirm Resolution/ }));
    expect(updateTicket).not.toHaveBeenCalled();
    expect(screen.getByText('How Satisfied Are You?')).toBeTruthy();

    // Stars are required.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Submit and Close Ticket' })); });
    expect(updateTicket).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '4 stars' }));
    expect(screen.getByText('Satisfied')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Submit and Close Ticket' })); });
    expect(updateTicket).toHaveBeenCalledTimes(1);
    expect(updateTicket).toHaveBeenCalledWith('t1', expect.objectContaining({ status: 'closed', csatRating: 4 }));
    // The question is gone and the ticket is still on screen.
    expect(screen.queryByRole('button', { name: 'Submit and Close Ticket' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('backing out of the survey saves nothing and leaves the ticket Resolved', async () => {
    const onClose = vi.fn();
    render(<TicketDrawer ticketId="t1" onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: /Confirm Resolution/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(screen.queryByText('How Satisfied Are You?')).toBeNull();
    expect(updateTicket).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Confirm Resolution/ })).toBeTruthy();
  });

  it('asks a manager too when it is their own ticket someone else worked', async () => {
    globalThis.__surveyLevel = 3;
    render(<TicketDrawer ticketId="t1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Confirm Resolution/ }));
    expect(screen.getByText('How Satisfied Are You?')).toBeTruthy();
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('offers the requester Reopen while Resolved, and not once it is Closed', () => {
    render(<TicketDrawer ticketId="t1" onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeTruthy();
    cleanup();
    current = RATED;
    render(<TicketDrawer ticketId="t1" onClose={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
    expect(screen.getByText(/if the problem is back, submit a new ticket/)).toBeTruthy();
  });

  it('shows the survey result with the resolution once rated', () => {
    current = RATED;
    render(<TicketDrawer ticketId="t1" onClose={vi.fn()} />);
    const card = screen.getByTestId('satisfaction-card');
    expect(card.textContent).toContain('Satisfaction Survey');
    expect(card.textContent).toContain('Satisfied');
    expect(card.textContent).toContain('4/5');
    expect(card.textContent).toContain('Rita Requester');
    expect(card.textContent).toContain('Quick and friendly.');
  });
});
