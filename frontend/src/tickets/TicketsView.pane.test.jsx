import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, waitFor, act } from '@testing-library/react';

// The desk's side pane (Neil, 10/31/2026): a per-person layout where a row
// opens the ticket beside the list instead of over it, ↑ ↓ step through the
// queue with the conversation in view, Previous / Next live in the pane's
// header, and Escape clears the pane. Desktop and the List view only.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
// The dirty guard, answered by each test (false = Keep Editing).
const confirmSwitch = vi.fn(() => Promise.resolve(true));
vi.mock('./drawerGuard', () => ({ confirmSwitchTicket: (...a) => confirmSwitch(...a) }));
// A plain <select> stands in for the searchable picker (as TicketDrawer.done.test
// does) - these tests are about when the pane asks, not how the picker opens.
vi.mock('./TicketAtoms', async (importOriginal) => ({
  ...(await importOriginal()),
  TicketSelect: ({ value, onChange, options, disabled }) => (
    <select value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {(options || []).map((o) => (Array.isArray(o) ? { id: o[0], label: o[1] } : o))
        .map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  ),
}));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: 'agent@example.com' }),
}));
vi.mock('../api', () => {
  const answer = (k) => (k === 'getToursSeen' ? { seen: { ticket: true, support: true } } : []);
  return { api: new Proxy({}, { get: (_, k) => () => Promise.resolve(answer(k)) }) };
});
const TICKETS = [
  { id: 't1', code: '000001', subject: 'Printer jam', status: 'in_progress', priority: 'medium', type: 'incident',
    requesterId: 'req@example.com', assigneeId: 'agent@example.com', approvalStatus: 'none', typeFields: {},
    createdAt: '2026-09-30T10:00:00', lastCommentAt: '2026-10-30T10:00:00',
    latestComment: { authorId: 'agent@example.com', preview: 'Swapping the toner now', createdAt: '2026-10-30T10:00:00', internal: false } },
  { id: 't2', code: '000002', subject: 'VPN down', status: 'open', priority: 'high', type: 'incident',
    requesterId: 'req@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {}, createdAt: '2026-09-30T11:00:00', latestComment: null },
  { id: 't3', code: '000003', subject: 'Badge reader offline', status: 'open', priority: 'medium', type: 'incident',
    requesterId: 'req@example.com', assigneeId: 'other@example.com', approvalStatus: 'none', typeFields: {},
    createdAt: '2026-09-29T09:00:00', latestComment: null },
];
const updateTicket = vi.fn((id, p) => Promise.resolve({ ...TICKETS.find((t) => t.id === id), ...p }));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: TICKETS, ticketsLoaded: true, ticketViews: [], tasks: [], projects: [], myEmail: 'agent@example.com',
    nameOf: (e) => ({ 'agent@example.com': 'Ava Agent', 'req@example.com': 'Rex Requester' })[e] || e,
    updateTicket, deleteTicket: vi.fn(), refresh: vi.fn(), createTicketView: vi.fn(), deleteTicketView: vi.fn() }),
}));

const { default: TicketsView } = await import('./TicketsView');
const { renderOn } = await import('./testDesk');
const { __setTablePrefsCache } = await import('../tasks/tableCols');

const key = (k, target = document.body) => fireEvent.keyDown(target, { key: k });
// View (11/13/2026): List / Board is a choice in the View menu, not a button of its own.
const showAs = async (label) => {
  fireEvent.click(screen.getByRole('button', { name: /^View: / }));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: label }));
};
const drawer = () => screen.queryByTestId('ticket-drawer');

beforeEach(() => { __setTablePrefsCache({ 'tickets-v3': { layout: 'pane' } }); });
afterEach(() => { cleanup(); updateTicket.mockClear(); confirmSwitch.mockClear(); confirmSwitch.mockImplementation(() => Promise.resolve(true)); __setTablePrefsCache(null); });

// A held field edit (Priority, saved on Done) is what makes the drawer dirty.
// The task sheet's own menu (MenuSelect): open the field, pick the word.
const pick = async (field, word) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: field })); });
  const rows = screen.getAllByRole('button', { name: word }).filter((b) => b.classList.contains('nx-menu-row'));
  await act(async () => { fireEvent.click(rows[rows.length - 1]); });
};
// A field saves the moment it changes (12/05/2026), so the one edit the pane
// can be holding is a title or description still open in its editor.
const holdAnEdit = () => {
  fireEvent.click(within(screen.getByTestId('ticket-drawer')).getByRole('button', { name: 'Edit title and description' }));
  fireEvent.change(within(screen.getByTestId('ticket-drawer')).getByPlaceholderText('Title'), { target: { value: 'Printer jam on floor 2' } });
};

describe('Tickets desk - side pane', () => {
  it('opens a clicked row beside the list, not as a popup, and Escape clears it', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    expect(screen.getByText('Pick a Ticket')).toBeTruthy();
    fireEvent.click(screen.getByText('Printer jam'));
    const pane = await screen.findByTestId('ticket-drawer');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(pane).getByText('Ticket #1')).toBeTruthy();
    // The list is still there beside it, compressed to the columns that matter.
    expect(screen.getByText('VPN down')).toBeTruthy();
    expect(screen.queryByTitle('Sort by Requester')).toBeNull();
    expect(screen.getByTitle('Sort by Next Clock')).toBeTruthy();
    key('Escape');
    await waitFor(() => expect(drawer()).toBeNull());
    expect(screen.getByText('Pick a Ticket')).toBeTruthy();
  });

  it('↓ opens tickets as it moves, and Next / Previous step through the queue', async () => {
    // The open ticket's own buttons - the list's Next Clock header is a button too.
    const step = (name) => within(screen.getByTestId('ticket-drawer')).getByRole('button', { name });
    renderOn();
    await screen.findByText('Printer jam');
    key('ArrowDown');
    let pane = await screen.findByTestId('ticket-drawer');
    expect(within(pane).getByText('Ticket #1')).toBeTruthy();
    key('ArrowDown');
    await waitFor(() => expect(within(screen.getByTestId('ticket-drawer')).getByText('Ticket #2')).toBeTruthy());
    fireEvent.click(step(/Next/));
    await waitFor(() => expect(within(screen.getByTestId('ticket-drawer')).getByText('Ticket #3')).toBeTruthy());
    // The ring follows the open ticket, so the next ↓ steps from it (dev pass, 10/31/2026).
    expect(document.querySelector('.nx-row-hover[data-focused="true"]')).toHaveTextContent('Badge reader offline');
    // Nothing after the last row.
    expect(step(/Next/).disabled).toBe(true);
    fireEvent.click(step(/Previous/));
    await waitFor(() => expect(within(screen.getByTestId('ticket-drawer')).getByText('Ticket #2')).toBeTruthy());
    pane = screen.getByTestId('ticket-drawer');
    expect(pane).toBeTruthy();
  });

  it('is a checkbox in the View menu, on here, and the Board ignores the pane', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    fireEvent.click(screen.getByRole('button', { name: 'View: List' }));
    const sw = screen.getByLabelText('Open Tickets in a Side Pane');
    expect(sw.checked).toBe(true);
    key('Escape');
    await showAs('Board');
    await screen.findByTestId('ticket-board');
    expect(screen.queryByText('Pick a Ticket')).toBeNull();
  });

  it('asks before ↓ replaces a ticket with unsaved edits; Keep Editing leaves it and the highlight in place', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    fireEvent.click(screen.getByText('Printer jam'));
    await screen.findByTestId('ticket-drawer');
    holdAnEdit();   // now dirty
    confirmSwitch.mockImplementation(() => Promise.resolve(false));
    await act(async () => { key('ArrowDown'); });
    expect(confirmSwitch).toHaveBeenCalledTimes(1);
    expect(within(screen.getByTestId('ticket-drawer')).getByText('Ticket #1')).toBeTruthy();
    // The ring is the open ticket, so it stayed put too.
    expect(document.querySelector('.nx-row-hover[data-focused="true"]')).toHaveTextContent('Printer jam');
    // Discard: the next ticket takes the pane.
    confirmSwitch.mockImplementation(() => Promise.resolve(true));
    await act(async () => { key('ArrowDown'); });
    await waitFor(() => expect(within(screen.getByTestId('ticket-drawer')).getByText('Ticket #2')).toBeTruthy());
    expect(confirmSwitch).toHaveBeenCalledTimes(2);
  });

  it('a field changed in the pane saves at once, so ↓ moves on without asking', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    fireEvent.click(screen.getByText('Printer jam'));
    await screen.findByTestId('ticket-drawer');
    updateTicket.mockClear();
    confirmSwitch.mockClear();
    await pick('Priority', 'High');
    expect(updateTicket).toHaveBeenCalledWith('t1', { priority: 'high' });
    await act(async () => { key('ArrowDown'); });
    await waitFor(() => expect(within(screen.getByTestId('ticket-drawer')).getByText('Ticket #2')).toBeTruthy());
    expect(confirmSwitch).not.toHaveBeenCalled();
  });

  it('closes the pane ticket on the way to the Board (asking first when dirty) - never a popup over it', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    fireEvent.click(screen.getByText('Printer jam'));
    await screen.findByTestId('ticket-drawer');
    holdAnEdit();
    confirmSwitch.mockImplementation(() => Promise.resolve(false));
    await act(async () => { await showAs('Board'); });
    expect(screen.queryByTestId('ticket-board')).toBeNull();            // Keep Editing: still on the list
    expect(screen.getByTestId('ticket-drawer')).toBeTruthy();
    confirmSwitch.mockImplementation(() => Promise.resolve(true));
    await act(async () => { await showAs('Board'); });
    await screen.findByTestId('ticket-board');
    expect(screen.queryByTestId('ticket-drawer')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('turning the pane off closes the open ticket instead of popping it up', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    fireEvent.click(screen.getByText('Printer jam'));
    await screen.findByTestId('ticket-drawer');
    fireEvent.click(screen.getByRole('button', { name: 'View: List' }));
    await act(async () => { fireEvent.click(screen.getByLabelText('Open Tickets in a Side Pane')); });
    await waitFor(() => expect(screen.queryByTestId('ticket-drawer')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

// The bar (Neil, 11/13/2026): Reports is the header's last tab; a queue tab
// brings back the list as it was shown; the toolbar has no List / Board /
// Reports switch, and on Reports only Filters and Create remain.
describe('Reports as a tab, List / Board in View', () => {
  it('opens Reports from its tab and comes back to the Board from a queue', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    expect(screen.queryByRole('button', { name: /^List$/ })).toBeNull();
    await showAs('Board');
    await screen.findByTestId('ticket-board');
    fireEvent.click(screen.getByRole('button', { name: /^Reports/ }));
    await waitFor(() => expect(screen.queryByTestId('ticket-board')).toBeNull());
    expect(screen.queryByLabelText('Search tickets')).toBeNull();
    expect(screen.queryByRole('button', { name: /^View: / })).toBeNull();
    expect(screen.getByRole('button', { name: /Filters/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^All Open/ }));
    await screen.findByTestId('ticket-board');
  });
});
