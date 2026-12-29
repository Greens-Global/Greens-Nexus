import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

// People > Time > Time Off is the Desk now (11/03/2026 redesign): a rail of
// sections opening on Requests, the decision queue clubbed by person, and
// the ledger register with status chips (opening on All - pending lives in
// the queue), search, year / month filters and sortable headers.

const ROWS = [
  { id: 'a', email: 'amy@x.com', name: 'Amy Approved', type: 'vacation', status: 'approved', startDate: '2026-10-10', endDate: '2026-10-10', approver: 'hr@x.com' },
  { id: 'b', email: 'ben@x.com', name: 'Ben Pending', type: 'sick', status: 'pending', startDate: '2026-10-08', endDate: '2026-10-08' },
  { id: 'c', email: 'cal@x.com', name: 'Cal Rejected', type: 'vacation', status: 'rejected', startDate: '2026-10-06', endDate: '2026-10-06' },
  { id: 'd', email: 'dee@x.com', name: 'Dee Pending', type: 'vacation', status: 'pending', startDate: '2026-10-04', endDate: '2026-10-04' },
  { id: 'e', email: 'eve@x.com', name: 'Eve Approved', type: 'vacation', status: 'approved', startDate: '2026-10-02', endDate: '2026-10-02' },
];
let rowsForTest = ROWS;   // the period describe swaps in its own list

vi.mock('../api', () => ({
  api: {
    timeTeam: () => Promise.resolve({ rows: [] }),
    timeOffList: () => Promise.resolve(rowsForTest),
    timeOffAwaitingHr: () => Promise.resolve([]),
    timeOffCalendar: () => Promise.resolve({ entries: [], holidays: [] }),
    timeMonitoringAlerts: () => Promise.resolve({ alerts: [] }),
    timesheetReviewWaiting: () => Promise.resolve({ reviews: [] }),
    timePunchRequests: () => Promise.resolve([]),
    timeExceptions: () => Promise.resolve([]),
    getPeopleDirectory: () => Promise.resolve([]),
  },
}));
vi.mock('./PayrollTimecard', () => ({ default: () => <div>timecard</div> }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ hrTeam: false, myEmail: 'hr@x.com' }) }));

const TimeAdmin = (await import('./TimeAdmin')).default;
const NAMES = ['Amy Approved', 'Ben Pending', 'Cal Rejected', 'Dee Pending', 'Eve Approved'];
// Names shown in the LEDGER (pending people also sit in the queue above it).
const ledger = () => within(document.querySelector('.tob-ledger'));
const shownNames = () => NAMES
  .map(n => [n, ledger().queryByText(n)])
  .filter(([, el]) => el)
  .sort(([, a], [, b]) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  .map(([n]) => n);

beforeEach(() => { rowsForTest = ROWS; try { localStorage.clear(); } catch { /* none */ } });

describe('People > Time > Time Off desk', () => {
  it('opens on Requests: the queue holds the decisions, the ledger opens on All', async () => {
    render(<TimeAdmin toastOk={() => {}} toastErr={() => {}} initialView="timeoff" />);
    expect((await screen.findAllByText('Ben Pending')).length).toBeGreaterThan(0);
    // The queue lists the people waiting on a decision.
    const queue = within(document.querySelector('.tob-queue'));
    expect(queue.getByText('Ben Pending')).toBeTruthy();
    expect(queue.getByText('Dee Pending')).toBeTruthy();
    expect(queue.getAllByRole('button', { name: /Approve/ })).toHaveLength(2);
    // The register shows everything - pending rows are not its job.
    expect(screen.getByRole('button', { name: '5 requests' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '2 pending' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '2 approved' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '1 rejected' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /cancelled$/ })).toBeNull();   // a count at zero is not said
    // Round 4 (Neil, 12/28/2026): the desk's pages are one switch on the first
    // line - no icons, no side menu - and the counts are a sentence that filters.
    const pages = screen.getByRole('tablist', { name: 'Time Off sections' });
    expect(pages.getAttribute('aria-orientation')).toBeNull();
    expect(pages.querySelector('svg')).toBeNull();
    expect(within(pages).getByRole('tab', { name: /^Requests/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('group', { name: 'Requests' }).textContent).toBe('5 requests - 2 pending - 2 approved - 1 rejected');
    expect(document.querySelector('.tob-chip[aria-pressed]')).toBeNull();
    expect(shownNames()).toEqual(NAMES);

    fireEvent.click(screen.getByRole('button', { name: '2 approved' }));
    expect(shownNames()).toEqual(['Amy Approved', 'Eve Approved']);
  });

  it('search narrows the register and the counts follow', async () => {
    render(<TimeAdmin toastOk={() => {}} toastErr={() => {}} initialView="timeoff" />);
    await screen.findAllByText('Ben Pending');
    fireEvent.change(screen.getByLabelText('Search time-off requests'), { target: { value: 'amy' } });
    expect(shownNames()).toEqual(['Amy Approved']);
    expect(screen.getByRole('button', { name: '1 request' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search time-off requests'), { target: { value: 'zzz' } });
    expect(screen.getByText('Nothing matches your search.')).toBeTruthy();
  });

  it('sorts by Status when the header is clicked, stable within a status', async () => {
    render(<TimeAdmin toastOk={() => {}} toastErr={() => {}} initialView="timeoff" />);
    await screen.findAllByText('Ben Pending');
    expect(shownNames()).toEqual(NAMES);   // server order

    fireEvent.click(screen.getByRole('button', { name: /^Status/ }));
    expect(shownNames()).toEqual(['Ben Pending', 'Dee Pending', 'Amy Approved', 'Eve Approved', 'Cal Rejected']);
    expect(screen.getByRole('button', { name: /^Status/ }).getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(screen.getByRole('button', { name: /^Status/ }));
    expect(shownNames()).toEqual(['Cal Rejected', 'Amy Approved', 'Eve Approved', 'Ben Pending', 'Dee Pending']);

    fireEvent.click(screen.getByRole('button', { name: /^Period/ }));
    expect(shownNames()).toEqual([...NAMES].reverse());   // oldest start first
  });
});

// Year / Month selects: the chip counts follow the period.
describe('People > Time > Time Off period filter', () => {
  it('filters by year and month, counts follow, empty state says so', async () => {
    rowsForTest = [
      ...ROWS,
      { id: 'f', email: 'fay@x.com', name: 'Fay Approved', type: 'vacation', status: 'approved', startDate: '2025-12-29', endDate: '2026-01-02' },
    ];
    render(<TimeAdmin toastOk={() => {}} toastErr={() => {}} initialView="timeoff" />);
    await screen.findAllByText('Ben Pending');
    expect(screen.getByRole('button', { name: '6 requests' })).toBeTruthy();
    const year = screen.getByRole('combobox', { name: 'Year' });
    const month = screen.getByRole('combobox', { name: 'Month' });
    expect([...year.options].map(o => o.textContent)).toEqual(['All Years', '2026', '2025']);
    expect(month.options.length).toBe(13);

    fireEvent.change(year, { target: { value: '2025' } });
    expect(screen.getByRole('button', { name: '1 request' })).toBeTruthy();   // the straddling row
    expect(ledger().getByText('Fay Approved')).toBeTruthy();
    expect(ledger().queryByText('Ben Pending')).toBeNull();

    fireEvent.change(year, { target: { value: '2026' } });
    fireEvent.change(month, { target: { value: '01' } });
    expect(screen.getByRole('button', { name: '1 request' })).toBeTruthy();   // Fay spills into Jan 2026
    fireEvent.change(month, { target: { value: '10' } });
    expect(screen.getByRole('button', { name: '2 pending' })).toBeTruthy();

    fireEvent.change(month, { target: { value: '03' } });
    expect(ledger().getByText('No requests in that period.')).toBeTruthy();
  });
});
