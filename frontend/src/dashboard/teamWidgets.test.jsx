// Render-smoke + data-shaping tests for the team widgets (phase 3, Sep 25):
// My Ticket Queue, Time Exceptions, Out Today, Pending Purchases. Manager
// tiles that crash would blank a saved view, so each one mounts against the
// real endpoint shapes (mocked) and the visible words are pinned.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const apiMock = vi.hoisted(() => ({
  getTaskTickets: vi.fn(), getMyTicketAccess: vi.fn(), timeExceptions: vi.fn(), getPeopleDirectory: vi.fn(),
  timeOffList: vi.fn(), getRequisitions: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));
// `role` is mutable per test: an administrator by default (opens the Tickets
// desk); the Support-redirect case swaps it for a plain supervisor.
const role = vi.hoisted(() => ({ admin: true, granted: new Set() }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({
  myEmail: 'neil@greensglobal.com',
  can: (r) => (r === 'administrator' ? role.admin : true),
  myGrantedModules: role.granted,
}) }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ accounts: [{ name: 'Neil Kadakia', username: 'neil@greensglobal.com' }] }) }));
vi.mock('../contexts/NotificationContext.jsx', () => ({ useNotifications: () => ({ openPanel: vi.fn() }) }));

import { WIDGETS } from './widgets.jsx';
import { TicketQueueWidget, TimeExceptionsWidget, OutTodayWidget, PendingPurchasesWidget, ticketQueueRows, ticketViewFor, exceptionRows, outRows, purchaseRows, nextWorkday } from './teamWidgets.jsx';
import { takePendingOpen, __clearPendingOpen } from '../lib/pendingOpen';

// Fixed "now": Friday 09/25/2026 10:00 local.
const NOW = new Date(2026, 8, 25, 10, 0);
const iso = (d) => d.toISOString();

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  __clearPendingOpen();
  role.admin = true; role.granted = new Set();
  apiMock.getTaskTickets.mockResolvedValue([]);
  apiMock.getMyTicketAccess.mockResolvedValue({ onDesk: false, canAct: false });
  apiMock.timeExceptions.mockResolvedValue([]);
  apiMock.getPeopleDirectory.mockResolvedValue([]);
  apiMock.timeOffList.mockResolvedValue([]);
  apiMock.getRequisitions.mockResolvedValue([]);
});
afterEach(() => { vi.useRealTimers(); });

const tickets = [
  { id: 't1', code: 'TK-101', subject: 'Printer jam', status: 'open', priority: 'low', assigneeId: 'neil@greensglobal.com', createdAt: iso(new Date(NOW - 3 * 86400000)) },
  { id: 't2', code: 'TK-102', subject: 'VPN down', status: 'in_progress', priority: 'urgent', assigneeId: 'NEIL@greensglobal.com', createdAt: iso(new Date(NOW - 86400000)), slaDueOn: '2026-09-20' },
  { id: 't3', code: 'TK-103', subject: 'Old one', status: 'resolved', priority: 'high', assigneeId: 'neil@greensglobal.com', createdAt: iso(NOW) },
  { id: 't4', code: 'TK-104', subject: 'New laptop', status: 'open', priority: 'medium', assigneeId: '', createdAt: iso(NOW) },
  { id: 't5', code: 'TK-105', subject: 'Someone else', status: 'open', priority: 'high', assigneeId: 'ankush@greensglobal.com', createdAt: iso(NOW) },
];

describe('My Ticket Queue', () => {
  it('lists open tickets assigned to me, SLA breaches first, and unassigned only for desk members', () => {
    const off = ticketQueueRows(tickets, 'neil@greensglobal.com', false);
    expect(off.mine.map(r => r.title)).toEqual(['#102 · VPN down', '#101 · Printer jam']);
    expect(off.mine[0].statusLabel).toBe('SLA Breached');
    expect(off.unassigned).toEqual([]);
    const desk = ticketQueueRows(tickets, 'neil@greensglobal.com', true);
    expect(desk.unassigned.map(r => r.title)).toEqual(['#104 · New laptop']);
  });

  it('renders sections for desk members and opens a ticket in place', async () => {
    apiMock.getTaskTickets.mockResolvedValue(tickets);
    apiMock.getMyTicketAccess.mockResolvedValue({ onDesk: true, canAct: true });
    const seen = [];
    const onNav = (e) => seen.push(['nav', e.detail.view]);
    const onOpen = (e) => seen.push(['open', e.detail.ticketId]);
    window.addEventListener('nexus:navigate', onNav);
    window.addEventListener('nexus:open-ticket', onOpen);
    render(<TicketQueueWidget />);
    expect(await screen.findByText('#104 · New laptop')).toBeTruthy();
    expect(screen.getByText('Assigned to Me')).toBeTruthy();
    expect(screen.getByText('Unassigned')).toBeTruthy();
    expect(screen.getByText('2 assigned to you, 1 unassigned')).toBeTruthy();
    fireEvent.click(screen.getByText('#102 · VPN down'));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual([['nav', 'tickets'], ['open', 't2']]);
    expect(takePendingOpen('ticket')).toBe('t2');
    window.removeEventListener('nexus:navigate', onNav);
    window.removeEventListener('nexus:open-ticket', onOpen);
  });

  it('opens the ticket on the Support screen for someone without the Tickets module', async () => {
    role.admin = false;
    apiMock.getTaskTickets.mockResolvedValue(tickets);
    const seen = [];
    const onNav = (e) => seen.push(['nav', e.detail.view]);
    const onOpen = (e) => seen.push(['open', e.detail.ticketId]);
    window.addEventListener('nexus:navigate', onNav);
    window.addEventListener('nexus:open-ticket', onOpen);
    render(<TicketQueueWidget />);
    fireEvent.click(await screen.findByText('#101 · Printer jam'));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual([['nav', 'support'], ['open', 't1']]);
    expect(takePendingOpen('ticket')).toBe('t1');
    window.removeEventListener('nexus:navigate', onNav);
    window.removeEventListener('nexus:open-ticket', onOpen);
  });

  it('picks the destination the way the notification bell does', () => {
    const admin = (r) => r === 'administrator';
    const plain = () => false;
    expect(ticketViewFor(admin, new Set())).toBe('tickets');
    expect(ticketViewFor(plain, new Set(['tickets']))).toBe('tickets');
    expect(ticketViewFor(plain, new Map([['tickets', 'full']]))).toBe('tickets');
    expect(ticketViewFor(plain, new Set(['tasks']))).toBe('support');
    expect(ticketViewFor(undefined, undefined)).toBe('support');
  });

  it('shows the empty state for a non-desk supervisor', async () => {
    render(<TicketQueueWidget />);
    expect(await screen.findByText('No open tickets assigned to you.')).toBeTruthy();
  });
});

describe('Time Exceptions', () => {
  it('maps emails to names, counts blocking first, and skips clean employees', () => {
    const rows = exceptionRows([
      { email: 'a@g.com', exceptions: [{ date: '2026-09-20', type: 'missing_out', label: 'Missing punch out', blocking: true }, { date: '2026-09-22', type: 'long_shift', label: 'Long shift', blocking: false }], blocking: 1 },
      { email: 'b@g.com', exceptions: [], blocking: 0 },
      { email: 'c@g.com', exceptions: [{ date: '2026-09-24', type: 'long_shift', label: 'Long shift', blocking: false }], blocking: 0 },
    ], [{ email: 'A@g.com', name: 'Ava Adams' }]);
    expect(rows.map(r => r.title)).toEqual(['Ava Adams', 'c@g.com']);
    expect(rows[0].statusLabel).toBe('1 blocking');
    expect(rows[0].meta).toBe('Missing punch out, Long shift · latest 09/22/2026');
    expect(rows[1].statusLabel).toBe('1 to review');
  });

  it('asks for the last 14 days and shows the access hint on 403', async () => {
    apiMock.timeExceptions.mockRejectedValue({ status: 403 });
    render(<TimeExceptionsWidget />);
    expect(await screen.findByText(/needs Time editor access/)).toBeTruthy();
    expect(apiMock.timeExceptions).toHaveBeenCalledWith('2026-09-11', '2026-09-25');
  });
});

describe('Out Today', () => {
  it('splits approved time off into today and the next 7 days, every day of a range', () => {
    const { today, upcoming } = outRows([
      { id: 1, name: 'Ava', type: 'vacation', status: 'approved', startDate: '2026-09-24', endDate: '2026-09-28' },
      { id: 2, name: 'Ben', type: 'sick', status: 'approved', startDate: '2026-09-25', endDate: '2026-09-25', startTime: '13:00', endTime: '17:00' },
      { id: 3, name: 'Cal', type: 'personal', status: 'pending', startDate: '2026-09-25', endDate: '2026-09-25' },
      { id: 4, name: 'Dee', type: 'vacation', status: 'approved', startDate: '2026-09-29', endDate: '2026-09-30' },
      { id: 5, name: 'Eve', type: 'vacation', status: 'approved', startDate: '2026-10-20', endDate: '2026-10-21' },
    ], NOW);
    expect(today.map(r => r.title)).toEqual(['Ava', 'Ben']);
    expect(today[0].meta).toBe('Vacation · back 09/29/2026');
    expect(today[1].statusLabel).toBe('Partial');
    // Partial days read 12-hour, and time off ending Friday is back Monday.
    expect(today[1].meta).toBe('Sick · 1:00 PM - 5:00 PM · back 09/28/2026');
    expect(upcoming.map(u => [u.date, u.names.join(',')])).toEqual([
      ['2026-09-26', 'Ava'], ['2026-09-27', 'Ava'], ['2026-09-28', 'Ava'], ['2026-09-29', 'Dee'], ['2026-09-30', 'Dee'],
    ]);
  });

  it('renders today rows and the upcoming lines', async () => {
    apiMock.timeOffList.mockResolvedValue([
      { id: 1, name: 'Ava', type: 'vacation', status: 'approved', startDate: '2026-09-25', endDate: '2026-09-25' },
      { id: 4, name: 'Dee', type: 'vacation', status: 'approved', startDate: '2026-09-26', endDate: '2026-09-26' },
    ]);
    render(<OutTodayWidget />);
    expect(await screen.findByText('Ava')).toBeTruthy();
    expect(screen.getByText('1 out')).toBeTruthy();
    expect(screen.getByText('Tomorrow')).toBeTruthy();
    expect(screen.getByText('Dee')).toBeTruthy();
    expect(apiMock.timeOffList).toHaveBeenCalledWith('approved');
  });
});

describe('Pending Purchases', () => {
  // The real purchase requests (GET /requisitions) since 12/05/2026 - not the old table.
  const req = (over) => ({ id: 1, item: 'Monitors', employee_name: 'Ana Lopez', employee_dept: 'IT', vendor_name: 'Dell', quantity: 4,
    est_amount: '1200.00', status: 'pending_manager', created_at: '2026-12-01T10:00:00Z', ...over });

  it('keeps what waits on a manager, shows the expected cost where one was given, biggest first', () => {
    const rows = purchaseRows([
      req({ id: 2, item: 'Chairs', vendor_name: '', est_amount: '', quantity: 1, employee_dept: 'Ops' }),
      req(),
      req({ id: 3, item: 'Approved', status: 'manager_approved' }),
    ]);
    expect(rows.map(r => r.title)).toEqual(['Monitors', 'Chairs']);
    expect(rows[0].statusLabel).toBe('$1,200');
    expect(rows[0].meta).toBe('Ana Lopez · IT · Dell · qty 4');
    expect(rows[1].statusLabel).toBe('');
    expect(rows[1].meta).toBe('Ana Lopez · Ops');
  });

  it('renders the header total and the empty state', async () => {
    apiMock.getRequisitions.mockResolvedValue([req(), req({ id: 2, item: 'Chairs', est_amount: '' })]);
    const { unmount } = render(<PendingPurchasesWidget />);
    expect(await screen.findByText('Monitors')).toBeTruthy();
    expect(screen.getByText('2 pending · $1,200 expected')).toBeTruthy();
    unmount();
    apiMock.getRequisitions.mockResolvedValue([]);
    render(<PendingPurchasesWidget />);
    expect(await screen.findByText('No pending purchase requests.')).toBeTruthy();
  });
});

describe('registry', () => {
  it('registers the four tiles under Team with the server-side role levels', () => {
    expect(WIDGETS['ticket-queue']).toMatchObject({ cat: 'Team', minRole: 'supervisor' });
    for (const k of ['time-exceptions', 'out-today', 'pending-purchases']) expect(WIDGETS[k]).toMatchObject({ cat: 'Team', minRole: 'manager' });
  });
});

// Oct 14 widget pass: a failed fetch is an error with a retry, never the
// empty state; a capped list says how many it left out and opens the rest.
describe('errors and hidden rows', () => {
  const navs = () => {
    const seen = [];
    const on = (e) => seen.push([e.detail.view, e.detail.sub]);
    window.addEventListener('nexus:navigate', on);
    return { seen, off: () => window.removeEventListener('nexus:navigate', on) };
  };

  it('Out Today: a failed fetch shows Try Again, not "Everyone is in", and the retry reloads', async () => {
    apiMock.timeOffList.mockRejectedValueOnce(new Error('boom'));
    render(<OutTodayWidget />);
    expect(await screen.findByText("Couldn't load time off.")).toBeTruthy();
    expect(screen.queryByText('Everyone is in')).toBeNull();
    expect(screen.queryByText('Nobody on your team is out today.')).toBeNull();
    apiMock.timeOffList.mockResolvedValue([]);
    const before = apiMock.timeOffList.mock.calls.length;
    fireEvent.click(screen.getByText('Try Again'));
    expect(await screen.findByText('Nobody on your team is out today.')).toBeTruthy();
    expect(apiMock.timeOffList.mock.calls.length).toBe(before + 1);
  });

  it('Time Exceptions: a non-403 failure is an error, not the access hint or "no exceptions"', async () => {
    apiMock.timeExceptions.mockRejectedValue({ status: 500 });
    render(<TimeExceptionsWidget />);
    expect(await screen.findByText("Couldn't load time exceptions.")).toBeTruthy();
    expect(screen.queryByText(/needs Time editor access/)).toBeNull();
    expect(screen.queryByText(/No punch exceptions/)).toBeNull();
  });

  it('Ticket Queue: a failed ticket list is an error', async () => {
    apiMock.getTaskTickets.mockRejectedValue(new Error('down'));
    render(<TicketQueueWidget />);
    expect(await screen.findByText("Couldn't load your tickets.")).toBeTruthy();
    expect(screen.queryByText('No open tickets assigned to you.')).toBeNull();
  });

  it('Pending Purchases: shows ten, then "+2 more pending" that opens Purchase Requests', async () => {
    apiMock.getRequisitions.mockResolvedValue(Array.from({ length: 12 }, (_, i) => ({ id: i + 1, item: `Item ${i + 1}`, est_amount: String(100 - i), quantity: 1, employee_dept: 'IT', status: 'pending_manager' })));
    const n = navs();
    render(<PendingPurchasesWidget />);
    expect(await screen.findByText('Item 10')).toBeTruthy();
    expect(screen.queryByText('Item 11')).toBeNull();
    fireEvent.click(screen.getByText('+2 more pending'));
    n.off();
    expect(n.seen).toEqual([['myhr', 'purchase']]);   // Workday > Purchase Requests (Oct 22 2026)
  });

  it('Out Today: more than eight out today ends in a "+N more" that opens time off', async () => {
    apiMock.timeOffList.mockResolvedValue(Array.from({ length: 9 }, (_, i) => ({ id: i, name: `Person ${i}`, type: 'vacation', status: 'approved', startDate: '2026-09-25', endDate: '2026-09-25' })));
    const n = navs();
    render(<OutTodayWidget />);
    fireEvent.click(await screen.findByText('+1 more out today'));
    n.off();
    expect(n.seen).toEqual([['hr', 'hr-time-off']]);
  });

  it('back-to-work skips the weekend', () => {
    expect(nextWorkday('2026-09-25').getDay()).toBe(1);     // Friday -> Monday
    expect(nextWorkday('2026-09-23').getDate()).toBe(24);   // Wednesday -> Thursday
  });
});
