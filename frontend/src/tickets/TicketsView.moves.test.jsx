import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, act, waitFor } from '@testing-library/react';

// The whose-move desk (Neil, 12/05/2026): the desk lands on Mine, which reads
// as people and sentences grouped by whose move it is; Unassigned offers Take
// It and Assign on the row; the row's keys open the ticket ready to act.

const ME = 'agent@example.com';
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: ME, realEmail: ME, actingAs: null }),
}));
const access = { onDesk: true };
vi.mock('../api', () => {
  const answer = (k) => (k === 'getToursSeen' ? { seen: { ticket: true, support: true } }
    : k === 'getMyTicketAccess' ? access
      : k === 'getPeopleDirectory' ? [{ email: 'jordan@example.com', name: 'Jordan Blake' }, { email: 'agent@example.com', name: 'Avery Cole' }]
        : k === 'getTicketAssigneeLoad' ? [{ email: 'jordan@example.com', open: 3, yours: 1, offUntil: '' }]
          // Reports' own answers, in the server's shape (an empty range still carries its range).
          : k === 'getTicketReport' ? { hasTickets: false, range: { start: '2026-11-29', end: '2026-12-05', label: '11/29/2026 - 12/05/2026', zone: 'America/Los_Angeles', granularity: 'day' } }
            : k === 'getTicketReportMeta' ? {}
              : []);
  return { api: new Proxy({}, { get: (_, k) => () => Promise.resolve(answer(k)) }) };
});
// The ticket itself is not under test here - only what the list hands it.
vi.mock('./TicketDrawer', () => ({
  TicketDrawer: (p) => <div role="dialog" data-mode={p.initialMode || ''} data-next={p.nextTicket?.id || ''}>Open {p.ticketId}</div>,
}));

const NOW = Date.now();
const ago = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
const ahead = (h) => new Date(NOW + h * 3600 * 1000).toISOString();
const base = { priority: 'medium', type: 'incident', approvalStatus: 'none', typeFields: {}, requesterId: 'elena@example.com', assigneeId: ME };
const DESK = [
  // Your Move: the requester spoke last; due in two hours.
  { ...base, id: 'a', code: '000003', subject: 'Cannot log in to Intacct', status: 'in_progress', needsReply: true, createdAt: ago(48), slaDueAt: ahead(2), firstResponseAt: ago(40),
    latestComment: { authorId: 'elena@example.com', preview: 'Still locked out.', createdAt: ago(20), internal: false } },
  // Your Move: late - it leads.
  { ...base, id: 'b', code: '000007', subject: 'Egnyte sync stuck', status: 'reopened', needsReply: true, createdAt: ago(200), slaDueAt: ago(30), firstResponseAt: ago(190),
    latestComment: { authorId: 'elena@example.com', preview: 'It stopped again.', createdAt: ago(5), internal: false } },
  // In Progress: I spoke last.
  { ...base, id: 'c', code: '000008', subject: 'Kiosk tablet frozen', status: 'in_progress', needsReply: false, createdAt: ago(30), slaDueAt: ahead(30), firstResponseAt: ago(29),
    latestComment: { authorId: ME, preview: 'On it.', createdAt: ago(2), internal: false } },
  // Waiting: comes back in two days.
  { ...base, id: 'd', code: '000006', subject: 'Marketing drive access', status: 'waiting_vendor', needsReply: false, createdAt: ago(90), followUpAt: ahead(48), followUpDue: false,
    latestComment: { authorId: ME, preview: 'Vendor case open.', createdAt: ago(70), internal: false } },
  // Waiting whose day came: Your Move again, with a nudge.
  { ...base, id: 'e', code: '000005', subject: 'Printer prints blank pages', status: 'waiting_user', needsReply: false, requesterId: 'priya@example.com', createdAt: ago(200), slaPausedAt: ago(150), followUpAt: ago(3), followUpDue: true,
    latestComment: { authorId: ME, preview: 'Can you send a photo?', createdAt: ago(150), internal: false } },
  // Nobody's.
  { ...base, id: 'u', code: '000015', subject: 'Camera 4 offline', status: 'open', priority: 'urgent', assigneeId: '', needsReply: true, requesterId: 'luis@example.com', createdAt: ago(1), latestComment: null },
];
let TICKETS = DESK;
const NAMES = { 'elena@example.com': 'Elena Ruiz', 'priya@example.com': 'Priya Nair', 'luis@example.com': 'Luis Ortega', 'jordan@example.com': 'Jordan Blake', [ME]: 'Avery Cole' };
const updateTicket = vi.fn((id, p) => Promise.resolve({ ...TICKETS.find((t) => t.id === id), ...p }));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: TICKETS, ticketsLoaded: true, ticketViews: [], tasks: [], projects: [], myEmail: ME,
    nameOf: (e) => NAMES[e] || e, updateTicket, deleteTicket: vi.fn(), refresh: vi.fn(), createTicketView: vi.fn(), deleteTicketView: vi.fn() }),
}));

const { default: TicketsView } = await import('./TicketsView');
const { getReplyDraft } = await import('./ticketDrafts');

const key = (k, target = document.body) => fireEvent.keyDown(target, { key: k });
const rowIds = () => [...document.querySelectorAll('.tk-move-row')].map((r) => r.getAttribute('data-move-id'));
const focused = () => document.querySelector('.tk-move-row[data-focused="true"]')?.getAttribute('data-move-id') || null;
const activeTab = () => (document.querySelector('.module-tab-inline-btn.active')?.textContent || '').trim();

beforeEach(() => { TICKETS = DESK; access.onDesk = true; });
afterEach(() => { cleanup(); updateTicket.mockClear(); localStorage.clear(); });

describe('The desk lands on Mine', () => {
  it('reads Mine as three groups in working order, with the sentence over it and no table', async () => {
    render(<TicketsView />);
    const list = await screen.findByTestId('ticket-moves');
    expect(activeTab()).toMatch(/^Mine/);
    expect(document.querySelector('.nx-list-scroll')).toBeNull();
    expect(within(list).getByRole('heading', { level: 2 }).textContent).toBe('3 tickets need you now.');
    expect(list.textContent).toContain('1 is overdue.');
    expect(list.textContent).toContain('1 more is in progress');
    expect(list.textContent).toContain('1 is waiting on someone else');
    // Your Move: the late one first, then the one due soon, then the one whose day came (its clock is paused).
    expect(rowIds()).toEqual(['b', 'a', 'e', 'c', 'd']);
    expect(within(list).getAllByRole('heading', { level: 3 }).map((h) => h.textContent.replace(/\d.*$/, ''))).toEqual(['Your Move', 'In Progress', 'Waiting']);
    // Why each stands where it does, in its own line.
    const row = (id) => document.querySelector(`[data-move-id="${id}"]`);
    expect(row('a').textContent).toContain('Elena Ruiz replied 20h ago');
    expect(row('b').textContent).toContain('Elena Ruiz reopened this 5h ago');
    expect(row('c').textContent).toContain('You replied 2h ago');
    expect(row('e').textContent).toContain('Priya Nair has not answered in 6 days');
    expect(row('d').textContent).toMatch(/Back \d\d\/\d\d\/\d{4}/);
  });

  it('counts Your Move on the Mine tab as a plain number, red while any of it is late', async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    const tab = screen.getByRole('button', { name: /^Mine/ });
    expect(tab.querySelector('.hdr-tab-badge')).toBeNull();
    expect(tab.querySelector('.hdr-tab-count').textContent).toBe('3');
    expect(tab.querySelector('.hdr-tab-count').style.fontWeight).toBe('600');
  });

  it('a phrase of the sentence narrows the list to its group, and Show all brings the rest back', async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    fireEvent.click(screen.getByRole('button', { name: /waiting on someone else/ }));
    expect(rowIds()).toEqual(['d']);
    expect(screen.getByRole('button', { name: /waiting on someone else/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(rowIds()).toEqual(['b', 'a', 'e', 'c', 'd']);
  });

  it('a person who only raises tickets lands on Raised by Me, not on an empty Mine', async () => {
    access.onDesk = false;
    TICKETS = [{ ...base, id: 'r', code: '000020', subject: 'My laptop is slow', status: 'open', requesterId: ME, assigneeId: 'jordan@example.com', createdAt: ago(3), latestComment: null }];
    render(<TicketsView />);
    await screen.findByText('My laptop is slow');
    await waitFor(() => expect(activeTab()).toMatch(/Raised by Me/));
  });
});

describe('Working from the row', () => {
  it('↑ ↓ walk the groups in the order on screen, Enter opens, and R / N / E open the ticket ready to act', async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    key('ArrowDown');
    expect(focused()).toBe('b');
    key('ArrowDown'); key('ArrowDown'); key('ArrowDown');
    expect(focused()).toBe('c');            // out of Your Move, into In Progress
    key('ArrowUp'); key('ArrowUp');
    expect(focused()).toBe('a');
    key('r');
    const dlg = await screen.findByRole('dialog');
    expect(dlg.textContent).toBe('Open a');
    expect(dlg.getAttribute('data-mode')).toBe('reply');
    // The next ticket in Your Move rides along for "Next in Your Move".
    expect(dlg.getAttribute('data-next')).toBe('e');
  });

  it('a letter typed in the search box is the box\'s, never a row\'s', async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    key('ArrowDown');
    const box = screen.getByLabelText('Search tickets');
    key('e', box);
    expect(screen.queryByRole('dialog')).toBeNull();
    key('/');
    expect(document.activeElement).toBe(box);
  });

  it('the row buttons open the ticket in their mode; nothing is sent from the list', async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    const row = document.querySelector('[data-move-id="a"]');
    fireEvent.click(within(row).getByRole('button', { name: 'Resolve' }));
    expect((await screen.findByRole('dialog')).getAttribute('data-mode')).toBe('resolve');
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('Nudge writes the words into the reply box as a draft and opens the ticket - it sends nothing', async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    fireEvent.click(screen.getByRole('button', { name: 'Nudge Priya' }));
    const dlg = await screen.findByRole('dialog');
    expect(dlg.textContent).toBe('Open e');
    expect(dlg.getAttribute('data-mode')).toBe('wait');
    expect(getReplyDraft('e', ME).body).toContain('Hi Priya - just checking in on this.');
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('"?" lists the keys', async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    key('?');
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getByText('Keyboard Shortcuts')).toBeTruthy();
    expect(within(dlg).getByText('Send and wait for an answer')).toBeTruthy();
  });
});

describe('Unassigned', () => {
  const open = async () => {
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    fireEvent.click(screen.getByRole('button', { name: /^Unassigned/ }));
    return screen.findByTestId('ticket-ownerless');
  };

  it('says how many have no owner and offers Take It and Assign on the row', async () => {
    const list = await open();
    expect(within(list).getByRole('heading', { level: 2 }).textContent).toBe('1 ticket has no owner.');
    expect(list.textContent).toContain('1 is urgent.');
    expect(list.textContent).toContain('Luis Ortega opened this 1h ago');
    fireEvent.click(within(list).getByRole('button', { name: 'Take It' }));
    await waitFor(() => expect(updateTicket).toHaveBeenCalledWith('u', { assigneeId: ME }));
  });

  it('T takes the highlighted ticket', async () => {
    await open();
    key('ArrowDown');
    key('t');
    await waitFor(() => expect(updateTicket).toHaveBeenCalledWith('u', { assigneeId: ME }));
  });

  it('Assign shows who is carrying what, and the note travels with the hand-off', async () => {
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: 'Assign' }));
    const picker = await screen.findByRole('dialog', { name: 'Assign To' });
    const jordan = await within(picker).findByRole('option', { name: /Jordan Blake/ });
    await waitFor(() => expect(jordan.textContent).toContain('3 open'));
    expect(jordan.textContent).toContain('1 needs a move');
    fireEvent.change(within(picker).getByLabelText('A note for the person taking it'), { target: { value: 'Storm damage - Luis is on site until 3.' } });
    await act(async () => { fireEvent.click(jordan); });
    expect(updateTicket).toHaveBeenCalledWith('u', { assigneeId: 'jordan@example.com', handoffNote: 'Storm damage - Luis is on site until 3.' });
  });
  it('says the week in one line at the foot and opens Reports for this person from it', async () => {
    TICKETS = [...DESK,
      { ...base, id: 'r', code: '000020', subject: 'Reset a badge', status: 'resolved', needsReply: false, createdAt: ago(3), firstResponseAt: ago(2.5), resolvedAt: ago(0), latestComment: null }];   // resolved this instant: in this week on any day
    render(<TicketsView />);
    await screen.findByTestId('ticket-moves');
    const week = document.querySelector('.tk-move-week');
    expect(week.textContent).toMatch(/^This week: 1 resolved/);
    fireEvent.click(week);
    expect(await screen.findByTestId('ticket-reports')).toBeTruthy();
    expect(activeTab()).toBe('Reports');
    // The report is this person's: the list's assignee filter went with it.
    expect(await screen.findByText('Assignee: Avery Cole')).toBeTruthy();
    // Wait for the report itself, so its load never lands after the test is over.
    expect(await screen.findByText('No tickets in this range.')).toBeTruthy();
  });

});
