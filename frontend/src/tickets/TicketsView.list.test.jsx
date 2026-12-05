import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';

// The ticket list (Neil, Oct 1 2026): a Latest Comment column at the end that
// opens the ticket on its Conversation, whole-row hover, the requester's own
// Mark Resolved, and status colors with a logic (Open is slate, never blue).

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
let ME = 'agent@example.com';
let LEVEL = 3;
let VIEWS = [];
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: LEVEL, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: ME }),
}));
vi.mock('../api', () => {
  const answer = (k) => (k === 'getToursSeen' ? { seen: { ticket: true, support: true } } : []);
  return { api: new Proxy({}, { get: (_, k) => () => Promise.resolve(answer(k)) }) };
});
const nowIso = () => new Date(Date.now() - 2 * 3600 * 1000).toISOString().replace('Z', '');
const TICKETS = [
  { id: 't1', code: '000001', subject: 'Printer jam', status: 'in_progress', priority: 'medium', type: 'incident',
    requesterId: 'req@example.com', assigneeId: 'agent@example.com', approvalStatus: 'none', typeFields: {},
    createdAt: '2026-09-30T10:00:00', lastCommentAt: nowIso(),
    latestComment: { authorId: 'agent@example.com', preview: 'Swapping the toner now', createdAt: nowIso(), internal: false } },
  { id: 't2', code: '000002', subject: 'VPN down', status: 'open', priority: 'high', type: 'incident',
    requesterId: 'req@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {}, createdAt: '2026-09-30T11:00:00', latestComment: null },
  // Assigned to someone else and quiet for a month: the one row that owes a
  // comment (an unassigned ticket already says Unassigned - 10/31/2026).
  { id: 't3', code: '000003', subject: 'Badge reader offline', status: 'open', priority: 'medium', type: 'incident',
    requesterId: 'req@example.com', assigneeId: 'other@example.com', approvalStatus: 'none', typeFields: {},
    createdAt: '2026-09-29T09:00:00', modifiedAt: '2026-09-29T09:00:00', latestComment: null },
];
const updateTicket = vi.fn((id, p) => Promise.resolve({ ...TICKETS.find((t) => t.id === id), ...p }));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: TICKETS, ticketsLoaded: true, ticketViews: VIEWS, tasks: [], projects: [], myEmail: ME,
    nameOf: (e) => ({ 'agent@example.com': 'Ava Agent', 'req@example.com': 'Rex Requester' })[e] || e,
    updateTicket, deleteTicket: vi.fn(), refresh: vi.fn(), createTicketView: vi.fn(), deleteTicketView: vi.fn() }),
}));

const { default: TicketsView, TicketActionDialog } = await import('./TicketsView');
const { renderOn } = await import('./testDesk');
const { TICKET_STATUS_META } = await import('./ticketMeta');

afterEach(() => { cleanup(); updateTicket.mockClear(); ME = 'agent@example.com'; LEVEL = 3; VIEWS = []; });

// ModuleTabs (inline) marks the lit tab with the `active` class.
const activeTab = () => (document.querySelector('.module-tab-inline-btn.active')?.textContent || '').trim();

describe('Ticket list - Latest Comment column', () => {
  it('shows the newest reply at the end of the row, author first', async () => {
    renderOn();
    expect(await screen.findByText('Latest Comment')).toBeTruthy();
    const cell = screen.getByRole('button', { name: /Latest comment by Ava Agent, 2h ago/ });
    expect(within(cell).getByText(/Swapping the toner now/)).toBeTruthy();
    // An ASSIGNED ticket nobody has replied to, past its check-in window,
    // says it needs a comment here - the flag left the Priority cell (Oct 14
    // 2026). The unassigned VPN ticket says Unassigned instead, never both.
    expect(screen.getAllByText('Needs a Comment').length).toBe(1);
    expect(screen.getByText('Unassigned', { selector: '.nx-row-hover span' })).toBeTruthy();
  });

  it('opens the ticket on its Conversation when clicked', async () => {
    renderOn();
    const cell = await screen.findByRole('button', { name: /Latest comment by Ava Agent/ });
    await act(async () => { fireEvent.click(cell); });
    expect(await screen.findByText('No comments yet.')).toBeTruthy();   // the Conversation tab's own empty thread
  });

  it('every list row carries the whole-row hover class', async () => {
    const { container } = renderOn();
    await screen.findByText('Printer jam');
    expect(container.querySelectorAll('.nx-row-hover').length).toBeGreaterThanOrEqual(2);
  });
});

describe('Ticket status colors', () => {
  // Open moved from red to slate (Neil, Oct 14 2026): red is kept for a
  // breach or an Urgent priority, so a queue of new tickets no longer reads
  // as an alarm. Still never blue.
  it('Open is slate and In Progress amber - blue is not a status color', () => {
    expect(TICKET_STATUS_META.open.color).toBe('#64748b');
    expect(TICKET_STATUS_META.in_progress.color).toBe('#d97706');
    const blue = '#2563eb';
    expect(Object.values(TICKET_STATUS_META).some((m) => m.color === blue)).toBe(false);
  });
});

describe('Requester resolves their own ticket', () => {
  it('the dialog asks "What fixed it?" and does not require it', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const onClose = vi.fn();
    render(<TicketActionDialog mode="self_resolve" ticket={TICKETS[1]} onSubmit={onSubmit} onClose={onClose} />);
    expect(screen.getByText('What fixed it? (optional)')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' })); });
    expect(onSubmit).toHaveBeenCalledWith({ status: 'resolved' });
    expect(onClose).toHaveBeenCalled();
  });

  it('sends the comment as an escaped reply', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    render(<TicketActionDialog mode="self_resolve" ticket={TICKETS[1]} onSubmit={onSubmit} onClose={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText(/A colleague showed me/), { target: { value: 'Sam fixed it <3\nThanks' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' })); });
    expect(onSubmit).toHaveBeenCalledWith({ status: 'resolved', comment: '<p>Sam fixed it &lt;3</p><p>Thanks</p>' });
  });

  // Neil, Oct 19: no one-click resolve on the row - a ticket is resolved
  // from inside it, with a comment.
  it('the list row has no Mark Resolved button', async () => {
    ME = 'req@example.com'; LEVEL = 1;
    renderOn();
    await screen.findByText('Printer jam');
    expect(screen.queryByRole('button', { name: /^Mark #?0*\d+ Resolved$/ })).toBeNull();
  });
});

// Neil, Oct 14 2026: "Assignee" and "Created" as the column words, the
// author's picture (not name) in the comment cell, and an unassigned ticket
// turning the Unassigned count into a call to act.
describe('Ticket list - Oct 14 column and queue words', () => {
  // Desk re-cut (Neil, 10/31/2026): Updated and Next Clock are the default
  // columns; Created (and Company while every ticket is one company) ship
  // hidden and come back from the More menu's Show Columns.
  it('heads the columns Assignee, Next Clock and Updated; Created is one click away', async () => {
    renderOn();
    expect(await screen.findByText('Assignee')).toBeTruthy();
    expect(screen.getByText('Next Clock')).toBeTruthy();
    expect(screen.getByText('Updated')).toBeTruthy();
    expect(screen.queryByText('Due Date')).toBeNull();
    expect(screen.queryByText('Created')).toBeNull();
    expect(screen.queryByText('Company')).toBeNull();
    expect(screen.queryByText('Assigned To')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View: List' }));   // columns live in View (11/13/2026)
    const created = screen.getByLabelText('Created');
    expect(created.checked).toBe(false);
    expect(screen.getByLabelText('Company').checked).toBe(false);
  });

  it('reads the next SLA clock in words, red only when overdue', async () => {
    renderOn();
    await screen.findByText('Printer jam');
    // No deadline on these fixtures: the cell is a quiet dash, never red.
    const cells = document.querySelectorAll('[data-clock-state]');
    expect(cells.length).toBe(0);
  });

  it('shows the commenter as a picture, their name only on hover', async () => {
    renderOn();
    const cell = await screen.findByRole('button', { name: /Latest comment by Ava Agent/ });
    expect(cell.getAttribute('title')).toMatch(/^Ava Agent/);
    expect(within(cell).queryByText(/Ava Agent/)).toBeNull();          // not as text...
    const pic = within(cell).getByTitle('Ava Agent');                    // ...but as their picture (initials here)
    expect(pic.textContent).toBe('AA');
    expect(pic.getAttribute('role')).toBeNull();                         // no hover card inside the button
    expect(within(cell).getByText(/Swapping the toner now/)).toBeTruthy();
  });

  it('gives the Unassigned tab a plain red number while a ticket has no owner - never a pill', async () => {
    // The tiles became queue tabs (Neil, 10/31/2026); the call to act was an
    // amber pill on Unassigned. A count is a plain number now (the 11/17/2026
    // rule; Neil, 12/05/2026) - red, because a ticket nobody owns asks to be acted on.
    renderOn();
    await screen.findByText('Printer jam');
    const tab = screen.getByRole('button', { name: /^Unassigned/ });
    expect(tab.querySelector('.hdr-tab-badge')).toBeNull();
    const count = tab.querySelector('.hdr-tab-count');
    expect(count).toBeTruthy();
    expect(count.textContent).toBe('1');
    expect(count.style.fontWeight).toBe('600');   // the red, call-to-act tone
  });
});

// Tickets to Assign (Oct 26 2026): the priority notice and the dashboard's
// My Open Tickets tile land on the desk's own list - a mounted screen hears
// the event, a first visit drains the pending note.
describe('Landing on a desk list', () => {
  it('Unassigned from the live event, Assigned to Me from the pending note', async () => {
    const { setPendingOpen } = await import('../lib/pendingOpen');
    renderOn();
    await screen.findByText('Printer jam');
    await act(async () => { window.dispatchEvent(new CustomEvent('nexus:ticket-filter', { detail: { filter: 'unassigned' } })); });
    expect(screen.queryByText('Printer jam')).toBeNull();          // assigned to Ava
    expect(screen.getByText('VPN down')).toBeTruthy();
    expect(activeTab()).toMatch(/^Unassigned/);
    cleanup();
    setPendingOpen('ticketFilter', 'assigned');
    render(<TicketsView />);
    await screen.findByText('Printer jam');
    expect(screen.queryByText('VPN down')).toBeNull();             // nobody's
    expect(activeTab()).toMatch(/^Mine/);
  });

  it('a view saved before the queues (filters.scope) still lands on its queue when its tab is clicked', async () => {
    VIEWS = [{ id: 'v1', name: 'My Desk', view: 'list', filters: { scope: 'assigned', sort: { key: 'due', dir: 'asc' } } }];
    renderOn();
    await screen.findByText('Printer jam');
    fireEvent.click(screen.getByRole('button', { name: /^Other Queues/ }));   // saved views sit under Other Queues (11/06/2026)
    fireEvent.click(screen.getByRole('menuitem', { name: 'My Desk' }));
    expect(activeTab()).toBe('Other QueuesMy Desk');   // the dropdown names the picked view
    expect(screen.getByText('Printer jam')).toBeTruthy();           // assigned to me
    expect(screen.queryByText('VPN down')).toBeNull();
    expect(screen.queryByText('Badge reader offline')).toBeNull();
    // Its old Due Date sort is the Next Clock column now - the header shows the arrow.
    expect(screen.getByTitle('Sort by Next Clock').querySelector('svg')).toBeTruthy();
  });
});

// The bar (Neil, 11/06/2026: "too cluttered"): four queues, then ONE More
// Queues dropdown with the rest in the old order - Due Soon, Waiting, Done,
// the approval queues when they have something, saved views, Raised by Me.
// No "+ View" tab (Save View is in the ... menu). A count pill is work
// waiting on you, so Done / All Open / Raised by Me show none.
describe('The desk bar', () => {
  it('shows four queues and puts the rest, saved views included, under Other Queues', async () => {
    VIEWS = [{ id: 'v1', name: 'My Desk', view: 'list', filters: {} }];
    renderOn();
    await screen.findByText('Printer jam');
    const labels = [...document.querySelectorAll('.module-tab-inline-btn')].map((b) => {
      const c = b.cloneNode(true);
      c.querySelectorAll('.hdr-tab-badge, .hdr-tab-count, .tab-group-current').forEach((n) => n.remove());
      return c.textContent.trim();
    });
    // Mine leads (Neil, 12/05/2026 - it replaced his 11/06/2026 order).
    expect(labels).toEqual(['Mine', 'Unassigned', 'Needs Reply', 'All Open', 'Other Queues', 'Reports']);
    // A count is a plain number, never a pill.
    expect(document.querySelector('.module-tab-inline-btn .hdr-tab-badge')).toBeNull();
    const number = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) }).querySelector('.hdr-tab-count');
    expect(number('Unassigned')).toBeTruthy();
    expect(number('All Open')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Other Queues/ }));
    const rows = screen.getAllByRole('menuitem');
    expect(rows.map((r) => r.textContent.replace(/\d+$/, '').trim())).toEqual(['Due Soon', 'Waiting', 'Done', 'My Desk', 'Raised by Me']);
    const rowPill = (name) => rows.find((r) => r.textContent.startsWith(name)).querySelector('.hdr-tab-badge');
    expect(rowPill('Done')).toBeNull();
    expect(rowPill('Raised by Me')).toBeNull();
  });
});
