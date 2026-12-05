import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// A computer: the browser can record a screen (Record Screen hides where it cannot - a phone, Oct 30 2026).
if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: { getDisplayMedia: () => {} }, configurable: true });

// Tickets, Oct 6 (Pranshu): the screen-recording area on Create a Ticket is its
// own obvious card; the Conversation can record / attach again ("if the same
// issue happens again there's no option to add a recording"); the list fits
// the screen instead of scrolling sideways; and Unassigned leads the summary
// tiles, in yellow.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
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
  { id: 't1', code: '000001', subject: 'Printer jam', status: 'open', priority: 'medium', type: 'incident',
    requesterId: 'req@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {}, createdAt: '2026-09-30T10:00:00', latestComment: null },
  { id: 't2', code: '000002', subject: 'New laptop', status: 'open', priority: 'low', type: 'feature_request',
    requesterId: 'req@example.com', assigneeId: 'agent@example.com', approvalStatus: 'none', typeFields: {}, createdAt: '2026-09-30T11:00:00', latestComment: null },
];
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ tickets: TICKETS, ticketsLoaded: true, ticketViews: [], tasks: [], projects: [], myEmail: 'agent@example.com',
    nameOf: (e) => e, updateTicket: vi.fn(), deleteTicket: vi.fn(), refresh: vi.fn(), createTicketView: vi.fn(), deleteTicketView: vi.fn() }),
}));

const { default: TicketsView, TicketDrawer, CreateTicketModal } = await import('./TicketsView');
const { renderOn } = await import('./testDesk');

afterEach(cleanup);

describe('The desk bar', () => {
  // One bar of work queues (Neil, 10/31/2026) in place of the summary tiles.
  // Mine leads (Neil, 12/05/2026), Unassigned next with a plain red number
  // while anything has no owner - never a pill - and Create at the end.
  it('leads with Mine, then Unassigned with a plain red number, and no tiles', async () => {
    const { container } = renderOn();
    await screen.findByText('Printer jam');
    expect(container.querySelector('[data-tour="ticket-tiles"]')).toBeNull();
    const tabs = [...container.querySelectorAll('[data-tour="ticket-scope"] button')];
    expect(tabs[0].textContent).toContain('Mine');
    expect(tabs[1].textContent).toContain('Unassigned');
    expect(tabs[1].querySelector('.hdr-tab-badge')).toBeNull();
    expect(tabs[1].querySelector('.hdr-tab-count')).toBeTruthy();
    expect(tabs[tabs.length - 2].textContent).toContain('Other Queues');   // the rest, in one dropdown (11/06/2026)
    expect(tabs[tabs.length - 1].textContent).toContain('Reports');        // a place, so a tab, last (11/13/2026)
    expect(screen.getByRole('button', { name: 'New Ticket' })).toBeTruthy();
  });
});

describe('Ticket list width', () => {
  it('fills the screen with elastic columns instead of a fixed, wider-than-screen grid', async () => {
    const { container } = renderOn();
    await screen.findByText('Printer jam');
    const grid = container.querySelector('.nx-list-scroll > div');
    expect(grid.style.width).toBe('100%');
    expect(grid.style.getPropertyValue('--nx-grid')).toContain('minmax(260px, 1fr)');   // Title takes the slack (10/31/2026)
  });
});

// On the 12/05/2026 ticket screen the reply box is always there and its
// paperclip opens one menu: a file, a screen recording, a voice note.
describe('Conversation can record and attach again', () => {
  it('offers Record Screen and Attach File from the reply box', async () => {
    render(<TicketDrawer ticketId="t1" onClose={vi.fn()} initialTab="conversation" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Attach' }));
    expect(await screen.findByRole('menuitem', { name: /^Record Screen$/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Attach File/ })).toBeTruthy();
    expect(screen.getByText(/Saved to Attachments and linked in your reply/)).toBeTruthy();
  });

  it('follows the type: a feature request attaches files but does not record', async () => {
    render(<TicketDrawer ticketId="t2" onClose={vi.fn()} initialTab="conversation" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Attach' }));
    expect(await screen.findByRole('menuitem', { name: /Attach File/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Record Screen/ })).toBeNull();
  });
});

// The red card became a calm bar under the description (Neil, Oct 28 2026).
describe('Create a Ticket recording bar', () => {
  it('puts Record Screen and Attach File right under the description', async () => {
    render(<CreateTicketModal onClose={vi.fn()} />);
    const rec = await screen.findByRole('button', { name: /Record Screen/ });
    expect(screen.getByRole('button', { name: /Attach File/ })).toBeTruthy();
    expect(screen.getByText(/press Ctrl\+V to paste a screenshot/)).toBeTruthy();
    expect(screen.queryByText('Show Us the Problem')).toBeNull();
    expect(rec.style.fontSize).toBe('13px');   // the type scale's body size (12.5 rounds up - Neil, 11/12/2026)
  });
});
