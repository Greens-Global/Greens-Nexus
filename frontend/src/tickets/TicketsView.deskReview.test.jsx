import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The desk, as the 12/31/2026 review left it: the keys act on the ticket on
// screen, Undo is the server's, a bulk Resolve leaves finished tickets alone,
// links land on the whole queue they name, and the clocks keep moving.

const ME = 'agent@example.com';
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: ME, realEmail: ME, actingAs: null }),
}));
const reportCalls = vi.fn();
vi.mock('../api', () => {
  const answer = (k) => (k === 'getToursSeen' ? { seen: { ticket: true } }
    : k === 'getMyTicketAccess' ? { onDesk: true }
      : k === 'getTicketReport' ? { hasTickets: false, range: { start: '2026-11-29', end: '2026-12-05', label: 'The range', granularity: 'day' } }
        : k === 'getTicketReportMeta' ? {} : []);
  return { api: new Proxy({}, { get: (_, k) => (...a) => { if (k === 'getTicketReport') reportCalls(...a); return Promise.resolve(answer(k)); } }) };
});
vi.mock('./TicketDrawer', () => ({ TicketDrawer: (p) => <div data-testid="drawer" data-mode={p.initialMode || ''}>Open {p.ticketId}</div> }));

const NOW = Date.now();
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const ahead = (h) => new Date(NOW + h * 3600e3).toISOString();
const base = { priority: 'medium', type: 'incident', approvalStatus: 'none', typeFields: {}, requesterId: 'elena@example.com', assigneeId: '',
  status: 'open', needsReply: true, latestComment: null, createdAt: ago(3) };
const DESK = [
  { ...base, id: 'u1', code: '1', subject: 'First', createdAt: ago(5), firstResponseDueAt: ahead(1) },
  { ...base, id: 'u2', code: '2', subject: 'Second', createdAt: ago(4), firstResponseDueAt: ahead(2) },
  { ...base, id: 'u3', code: '3', subject: 'Third', firstResponseDueAt: ahead(3) },
  { ...base, id: 'm1', code: '4', subject: 'Being worked', assigneeId: ME, firstResponseAt: ago(2), needsReply: false, status: 'in_progress', slaDueAt: ahead(3) },
  { ...base, id: 'm2', code: '5', subject: 'Asks again', assigneeId: ME, firstResponseAt: ago(2), status: 'in_progress', slaDueAt: ahead(3) },
  { ...base, id: 'done', code: '6', subject: 'Badge', assigneeId: ME, status: 'resolved', needsReply: false, firstResponseAt: ago(2.5), resolvedAt: ago(0) },
  { ...base, id: 'hr', code: '7', subject: 'A question for HR', confidentialDesk: 'hr', firstResponseDueAt: ahead(9) },
];
let TICKETS = DESK;
const updateTicket = vi.fn((id, p) => Promise.resolve({ ...TICKETS.find((t) => t.id === id), ...p }));
const undoTicketAssign = vi.fn(() => Promise.resolve({}));
const nameOf = (e) => ({ 'elena@example.com': 'Elena Ruiz', [ME]: 'Avery Cole' })[e] || e;
const NONE = [];
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: TICKETS, ticketsLoaded: true, ticketViews: NONE, tasks: NONE, projects: NONE, myEmail: ME, nameOf,
    updateTicket, undoTicketAssign, deleteTicket: vi.fn(), createTicketView: vi.fn(), deleteTicketView: vi.fn() }),
}));

const { default: TicketsView } = await import('./TicketsView');
const { __setTablePrefsCache } = await import('../tasks/tableCols');
const { dialog } = await import('../ui/dialog');
const undo = vi.spyOn(dialog, 'undo').mockImplementation(() => {});
const alert = vi.spyOn(dialog, 'alert').mockImplementation(() => Promise.resolve());

const key = (k, target = document.body) => act(async () => { fireEvent.keyDown(target, { key: k }); });
const row = (id) => document.querySelector(`[data-move-id="${id}"]`);
const body = () => document.querySelector('[data-tour="ticket-body"]').textContent;
const tab = (name) => act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${name}`) })); });
const open = async (queue) => {
  const view = render(<TicketsView />);
  await screen.findByTestId('ticket-moves');
  if (queue) await tab(queue);
  return view;
};
const send = (name, detail) => act(async () => { window.dispatchEvent(new CustomEvent(name, { detail })); });

beforeEach(() => { TICKETS = DESK; });
afterEach(() => { cleanup(); for (const f of [updateTicket, undoTicketAssign, undo, alert, reportCalls]) f.mockClear(); __setTablePrefsCache(null); vi.useRealTimers(); });

describe('The keys', () => {
  it('in the side pane T takes the ticket on screen, not the row the arrows were last on', async () => {
    __setTablePrefsCache({ 'tickets-v3': { layout: 'pane' } });
    await open('Unassigned');
    await key('ArrowDown');
    expect(screen.getByTestId('drawer').textContent).toBe('Open u1');
    await act(async () => { fireEvent.click(screen.getByText('Third')); });
    expect(screen.getByTestId('drawer').textContent).toBe('Open u3');
    await key('t');
    expect(updateTicket.mock.calls).toEqual([['u3', { assigneeId: ME }]]);
  });

  it('Enter on Take It takes the ticket instead of opening it', async () => {
    await open('Unassigned');
    const u = userEvent.setup();
    act(() => row('u2').querySelector('.tk-move-open').focus());
    await u.tab(); await u.tab();
    expect(document.activeElement.textContent).toBe('Take It');
    await u.keyboard('{Enter}');
    expect(updateTicket).toHaveBeenCalledWith('u2', { assigneeId: ME });
    expect(screen.queryByTestId('drawer')).toBeNull();
  });
});

describe('Take It and Assign', () => {
  it('Undo asks the server to put back who had it and the status', async () => {
    await open('Unassigned');
    await act(async () => { fireEvent.click(within(row('u1')).getByText('Take It')); });
    expect(undo.mock.calls[0][0]).toBe('Ticket #1 is yours.');
    await act(async () => { undo.mock.calls[0][1](); });
    expect(undoTicketAssign).toHaveBeenCalledWith('u1');
    expect(updateTicket).toHaveBeenCalledTimes(1);   // the Take It itself
  });

  it('says why when the ticket has moved on', async () => {
    undoTicketAssign.mockImplementationOnce(() => Promise.reject(new Error('This ticket has moved on.')));
    await open('Unassigned');
    await act(async () => { fireEvent.click(within(row('u1')).getByText('Take It')); });
    await act(async () => { await undo.mock.calls[0][1](); });
    expect(alert.mock.calls[0][0]).toContain('This ticket has moved on.');
  });
});

describe('A reply after Resolved (Neil, 12/31/2026)', () => {
  it('stands in Your Move with its words, a Reply button and no second Resolve', async () => {
    TICKETS = [...DESK, { ...base, id: 'back', code: '8', subject: 'Still broken', assigneeId: ME, status: 'resolved', needsReply: true, resolvedAt: ago(20), firstResponseAt: ago(30),
      latestComment: { authorId: 'elena@example.com', preview: 'It came back.', createdAt: ago(1), internal: false } }];
    await open();
    expect(row('back').textContent).toContain('Elena Ruiz replied 1h ago, after it was resolved');
    expect(within(row('back')).getByRole('button', { name: 'Reply' })).toBeTruthy();
    expect(within(row('back')).queryByRole('button', { name: 'Resolve' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Mine/ }).querySelector('.hdr-tab-count').textContent).toBe('2');
    expect(row('done')).toBeNull();
  });
});

describe('Bulk Resolve', () => {
  const raised = async () => {
    await open();
    await tab('Other Queues');
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /Raised by Me/ })); });
    fireEvent.click(screen.getByTitle('Select all'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Resolve$/ })); });
  };
  const closed = { ...base, id: 'c', code: '2', subject: 'Closed one', requesterId: ME, status: 'closed', needsReply: false, resolutionNote: 'Replaced the router', resolvedAt: ago(100) };

  it('leaves a finished ticket and its resolution alone, and says how many it skipped', async () => {
    TICKETS = [DESK[4], { ...base, id: 'o', code: '1', subject: 'Open one', requesterId: ME }, closed];
    await raised();
    fireEvent.change(await screen.findByPlaceholderText(/What was done to fix it/), { target: { value: 'Same fix' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' })); });
    expect(updateTicket.mock.calls.map((c) => c[0])).toEqual(['o']);
    expect(alert.mock.calls[0][0]).toBe('1 of the tickets you picked was already finished and was left as it was.');
  });

  it('with nothing left to resolve it changes nothing and says so', async () => {
    TICKETS = [DESK[4], closed];
    await raised();
    expect(updateTicket).not.toHaveBeenCalled();
    expect(alert.mock.calls[0][1]).toEqual({ title: 'Already Finished' });
  });
});

describe('Links into the desk', () => {
  it('Tickets to Assign leaves Reports and clears what narrowed the list', async () => {
    await open('Unassigned');
    fireEvent.change(screen.getByLabelText('Search tickets'), { target: { value: 'zzz' } });
    await waitFor(() => expect(body()).toContain('No tickets match your filters.'));
    await tab('Reports');
    await send('nexus:ticket-filter', { filter: 'unassigned' });
    expect(screen.queryByTestId('ticket-reports')).toBeNull();
    expect(await screen.findByText('First')).toBeTruthy();
  });

  it('Open HR Desk shows every open HR request, the ones nobody has included', async () => {
    await open();
    await send('nexus:ticket-desk', { desk: 'hr' });
    expect(screen.getByText('A question for HR')).toBeTruthy();
    expect(screen.queryByText('First')).toBeNull();
  });

  it('the week line opens this person\'s own report for This Week and leaves the queues whole', async () => {
    await open();
    await act(async () => { fireEvent.click(document.querySelector('.tk-move-week')); });
    expect(await screen.findByText('Assignee: Avery Cole')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'This Week' }).getAttribute('aria-selected')).toBe('true');
    expect(reportCalls.mock.calls.at(-1)[0].assignee).toBe(ME);
    expect(screen.getByRole('button', { name: /Filters \(1\)/ })).toBeTruthy();
    await tab('Unassigned');
    expect(screen.getByText('First')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Filters$/ })).toBeTruthy();
  });
});

describe('The list itself', () => {
  it('a group that empties takes its narrowing with it', async () => {
    const view = await open();
    fireEvent.click(screen.getByRole('button', { name: /in progress/ }));
    expect(row('m2')).toBeNull();
    TICKETS = DESK.map((t) => (t.id === 'm1' ? { ...t, needsReply: true } : t));
    await act(async () => { view.rerender(<TicketsView />); });
    expect(row('m1')).toBeTruthy();
    expect(row('m2')).toBeTruthy();
  });

  it('the Next Clock in the table moves with the clock', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open('Needs Reply');
    const clock = () => screen.getByText('First').closest('.nx-row-hover').querySelector('[data-clock-state]');
    expect(clock().dataset.clockState).toBe('at_risk');
    await act(async () => { vi.advanceTimersByTime(4 * 3600e3); });
    expect(clock().dataset.clockState).toBe('overdue');
    expect(clock().textContent).toMatch(/^Reply overdue/);
  });

  it('headers are buttons that say how the list is sorted', async () => {
    await open('Needs Reply');
    const head = screen.getByRole('columnheader', { name: /^Title/ });
    expect(head.getAttribute('aria-sort')).toBe('none');
    await act(async () => { fireEvent.click(within(head).getByRole('button')); });
    expect(screen.getByRole('columnheader', { name: /^Title/ }).getAttribute('aria-sort')).toBe('ascending');
  });

  it('Status in a row opens from the keyboard and saves the pick, without opening the ticket', async () => {
    await open('Needs Reply');
    const u = userEvent.setup();
    const line = screen.getByText('First').closest('.nx-row-hover');
    act(() => within(line).getByRole('button', { name: 'Status: Open. Change' }).focus());
    await u.keyboard('{Enter}');
    const menu = await screen.findByRole('listbox', { name: 'Status' });
    expect(within(menu).getByRole('option', { name: 'Open' })).toBe(document.activeElement);
    await u.keyboard('{ArrowDown}{Enter}');
    expect(updateTicket).toHaveBeenCalledWith('u1', { status: 'in_progress' });
    expect(screen.queryByTestId('drawer')).toBeNull();
  });

  it('a Board card opens and moves from the keyboard; Move To stays out of sight until then', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /^View: / }));
    await act(async () => { fireEvent.click(screen.getByRole('menuitemradio', { name: 'Board' })); });
    const move = screen.getByLabelText('Move #5 To');
    expect(move.parentElement.className).toBe('nx-sr');
    act(() => move.focus());
    expect(move.parentElement.className).toBe('');
    await act(async () => { fireEvent.change(move, { target: { value: 'on_hold' } }); });
    expect(updateTicket).toHaveBeenCalledWith('m2', { status: 'on_hold' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Asks again' })); });
    expect(screen.getByTestId('drawer').textContent).toBe('Open m2');
  });
});

describe('Export CSV', () => {
  it('writes text that would run as a formula as text, and the resolution without its markup', async () => {
    const { downloadTicketsCsv } = await import('./ticketExport');
    const RealBlob = globalThis.Blob;
    let parts;
    globalThis.Blob = class { constructor(p) { parts = p; } };
    URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
    let name;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function save() { name = this.download; });
    try {
      downloadTicketsCsv([{ ...base, code: '1', subject: '=HYPERLINK("http://x","y")', resolutionNote: '<p>Done &amp; dusted</p>', description: '+1' }], nameOf, () => '', () => '');
    } finally { globalThis.Blob = RealBlob; click.mockRestore(); }
    const text = parts.join('');
    expect(text).toContain(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(text).toContain(",Done & dusted,'+1,");
    expect(name).toMatch(/^Tickets - \d\d-\d\d-\d{4}\.csv$/);
  });
});
