import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';

// People > Work Logs keeps EVERY message of a day (Oct 3): Oct 2 held an EOD
// filed there before the shift-day fix AND, once that night's shift ended,
// the right one - and only one was shown, so the new message disappeared.

const LOGS = [
  // newest first, as the API sends them
  { id: 'e-new', kind: 'eod', date: '2026-10-02', message: 'EOD for the Oct 2 night', tasks: '', at: '2026-10-02T21:00:00', punchAt: '2026-10-02T21:00:00', punchTz: -330 },
  { id: 'b-2', kind: 'bod', date: '2026-10-02', message: 'BOD Oct 2', tasks: '', at: '2026-10-02T13:58:00', punchAt: '2026-10-02T13:58:00', punchTz: -330 },
  { id: 'e-old', kind: 'eod', date: '2026-10-02', message: 'EOD - Not doing OT today due to headache', tasks: '', at: '2026-10-01T21:00:00', punchAt: '', punchTz: null },
];
// What they closed on each day rides beside the posts (Neil, 12/27/2026).
const answer = { logs: LOGS, closed: {} };
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_, k) => (k === 'getEmployeeBod' ? async () => ({ ...answer }) : async () => []) }),
}));
const { WorkLogsSection } = await import('../people/WorkLogsSection');

describe('Work Logs - every message of a day', () => {
  it('shows both EODs on one day, oldest first, each with its send time', async () => {
    render(<WorkLogsSection employee={{ id: 'p1', workEmail: 'p@x.com' }} />);
    expect(await screen.findByText('EOD for the Oct 2 night')).toBeTruthy();
    expect(screen.getByText('EOD - Not doing OT today due to headache')).toBeTruthy();
    const sent = screen.getAllByText(/^Sent /);
    expect(sent).toHaveLength(2);
    // The day's clock-out still shows once, from the message that has it.
    expect(screen.getAllByText(/Punched out/)).toHaveLength(1);
  });
});

describe('Work Logs - what was closed that day (Neil, 12/27/2026)', () => {
  afterEach(() => { cleanup(); answer.logs = LOGS; answer.closed = {}; });
  const tasks = (n) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, code: `TASK-${i + 1}`, title: `Audit unit ${i + 1}` }));

  it('says it beside the date and lists the names under the posts, tickets first', async () => {
    answer.closed = { '2026-10-02': { tasks: tasks(2), taskCount: 2, tickets: [{ id: 'k1', code: 'TKT-7', subject: 'Gate keypad' }], ticketCount: 1 } };
    render(<WorkLogsSection employee={{ id: 'p1', workEmail: 'p@x.com' }} />);
    expect(await screen.findByText('Closed 2 tasks and 1 ticket')).toBeTruthy();
    const list = screen.getByTestId('closed-list');
    expect(within(list).getByText('Closed That Day')).toBeTruthy();
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['Gate keypad', 'Audit unit 1', 'Audit unit 2']);
    expect(within(list).getByText('Ticket TKT-7')).toBeTruthy();
    // The posts are still there, as before.
    expect(screen.getByText('BOD Oct 2')).toBeTruthy();
    // And the first line adds up the range.
    expect(screen.getByText(/posted on 1 day, closed 2 tasks and 1 ticket/)).toBeTruthy();
  });

  it('shows five, and Show All opens the rest', async () => {
    answer.closed = { '2026-10-02': { tasks: tasks(8), taskCount: 8, tickets: [], ticketCount: 0 } };
    render(<WorkLogsSection employee={{ id: 'p1', workEmail: 'p@x.com' }} />);
    const list = await screen.findByTestId('closed-list');
    expect(within(list).getAllByText(/^Audit unit/)).toHaveLength(5);
    fireEvent.click(within(list).getByRole('button', { name: 'Show All 8' }));
    expect(within(list).getAllByText(/^Audit unit/)).toHaveLength(8);
    expect(within(list).getByRole('button', { name: 'Show Fewer' })).toBeTruthy();
  });

  it('a day with work closed and no message is on the list and says so', async () => {
    answer.closed = { '2026-10-04': { tasks: tasks(1), taskCount: 1, tickets: [], ticketCount: 0 } };
    render(<WorkLogsSection employee={{ id: 'p1', workEmail: 'p@x.com' }} />);
    expect(await screen.findByText('No message posted that day.')).toBeTruthy();
    expect(screen.getByText('Closed 1 task')).toBeTruthy();
    // The newer day leads.
    const days = screen.getAllByText(/, 10\/0\d\/2026$/).map((d) => d.textContent);
    expect(days[0]).toContain('10/04/2026');
  });

  it('counts what the reader cannot open instead of naming it', async () => {
    answer.closed = { '2026-10-02': { tasks: tasks(1), taskCount: 3, tickets: [], ticketCount: 1 } };
    render(<WorkLogsSection employee={{ id: 'p1', workEmail: 'p@x.com' }} />);
    const list = await screen.findByTestId('closed-list');
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(within(list).getByText('And 3 more you cannot open from here.')).toBeTruthy();
  });

  it('a failed read of what they closed says so and keeps the posts', async () => {
    answer.closed = null;
    render(<WorkLogsSection employee={{ id: 'p1', workEmail: 'p@x.com' }} />);
    expect(await screen.findByText('BOD Oct 2')).toBeTruthy();
    expect(screen.getByText(/couldn\u2019t load what they closed/)).toBeTruthy();
    expect(screen.queryByTestId('closed-list')).toBeNull();
  });
});
