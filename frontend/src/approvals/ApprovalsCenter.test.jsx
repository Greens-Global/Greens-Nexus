import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react';

// Render-smoke for Dashboard > Approvals (approvals/ApprovalsCenter.jsx): every state paints something
// (loading, empty, a failing source, rows), the chips filter by kind with
// counts, and a decision leaves at once, can be undone, and only then calls
// the module's own endpoint - a refusal brings the row back.

const approvalsInbox = vi.fn();
const decided = vi.fn(() => Promise.resolve({ id: 'd1' }));
const timeOffDecide = vi.fn();
const decideReimbursement = vi.fn();
const addTaskComment = vi.fn();
const decidePunch = vi.fn();
// HR's kinds (Oct 27 2026).
const hrApi = { timeOffHrDecide: vi.fn(), decideSalaryAdvance: vi.fn(), probationApprove: vi.fn(),
  probationDecline: vi.fn(), hrLetterDecline: vi.fn(), decideHeadcount: vi.fn(), extraTimeDecide: vi.fn() };
vi.mock('../api', () => ({
  api: {
    approvalsInbox: (...a) => approvalsInbox(...a),
    approvalsHistory: () => Promise.resolve({ days: 30, decidedToday: 0, decidedWeek: 2, avgWaitDays: 1.5, rows: [] }),
    approvalsDecided: (...a) => decided(...a),
    timeOffDecide: (...a) => timeOffDecide(...a),
    decideReimbursement: (...a) => decideReimbursement(...a),
    addTaskComment: (...a) => addTaskComment(...a),
    timeDecidePunchRequest: (...a) => decidePunch(...a),
    // The profile pictures' directory (lib/peoplePhotos.js).
    getPeopleDirectory: () => Promise.resolve([{ email: 'priya.s@greensglobal.com', photoUrl: '' }]),
    // The sort the person picked follows them (tasks/tableCols.jsx).
    getTaskTablePrefs: () => Promise.resolve({ prefs: {} }),
    saveTaskTablePrefs: () => Promise.resolve({}),
    ...Object.fromEntries(Object.keys(hrApi).map((k) => [k, (...a) => hrApi[k](...a)])),
  },
}));
const prompt = vi.fn();
vi.mock('../ui/dialog', () => ({ dialog: { prompt: (...a) => prompt(...a), confirm: vi.fn(() => Promise.resolve(true)) } }));
// The rows' profile pictures carry the person hover card, which reads the role.
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => false, myGrantedModules: new Set(), myEmail: 'me@greensglobal.com' }),
}));

const { openPunchFix } = await import('./focus');
const { default: Approvals } = await import('./ApprovalsCenter');
const { UNDO_MS, shortName, waited, runApproval, runsInline } = await import('../lib/approvalActions');

const iso = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600e3).toISOString();
const A = (key, label, tone = 'plain', note = 'none') => ({ key, label, tone, note });
const INBOX = {
  rows: [
    { key: 'time_off:t1', kind: 'time_off', id: 't1', group: 'timeoff', source: 'time_off', count: 1,
      person: { email: 'priya.s@greensglobal.com', name: 'Priya Sharma' },
      title: 'Time Off - 11/03/2026 to 11/05/2026 (3 days)', detail: 'Vacation', createdAt: iso(26),
      actions: [A('approve', 'Approve', 'primary'), A('reject', 'Reject', 'plain', 'optional')],
      link: { view: 'hr', sub: 'hr-time' }, forName: 'Max Test', priority: 'medium' },
    { key: 'reimbursement:r1', kind: 'reimbursement', id: 'r1', group: 'money', source: 'reimbursement', count: 1,
      person: { email: 'ankit.p@greensglobal.com', name: 'Ankit Patel' },
      title: 'Reimbursement - $142.50 (2 receipts)', detail: 'Monitor', createdAt: iso(5),
      actions: [A('approve', 'Approve', 'primary'), A('send_back', 'Send Back', 'plain', 'required')],
      link: { view: 'myhr', sub: 'reimbursements' }, forName: '', priority: 'urgent' },
    { key: 'timesheet_review:a|b', kind: 'timesheet_review', id: 'a|b', group: 'timesheets', source: 'timesheet_review', count: 4,
      person: { email: '', name: 'Austin' }, title: 'Time Sheet Review - 10/12/2026 to 10/25/2026 (4 people)',
      detail: '', createdAt: iso(2), actions: [A('open', 'Review')], link: { view: 'hr', sub: 'hr-time' }, forName: '', priority: 'low' },
  ],
  counts: { time_off: 1, reimbursement: 1, timesheet_review: 4 },
  groups: { timeoff: 1, money: 1, timesheets: 4 },
  groupLabels: [{ key: 'timeoff', label: 'Time Off' }, { key: 'timesheets', label: 'Time Sheets' },
    { key: 'shifts', label: 'Shifts' }, { key: 'money', label: 'Money' }, { key: 'hiring', label: 'Hiring' },
    { key: 'signatures', label: 'Signatures' }],
  errors: [],
  total: 6,
};

beforeEach(() => {
  [approvalsInbox, timeOffDecide, decideReimbursement, addTaskComment, prompt].forEach((f) => f.mockReset());
});
afterEach(() => { vi.useRealTimers(); });

const chip = (name) => screen.getAllByRole('tab').find((t) => t.textContent.startsWith(name));

describe('Approvals', () => {
  it('shows a placeholder, never "0 waiting on you", while the list loads', async () => {
    approvalsInbox.mockReturnValue(new Promise(() => {}));   // never answers
    render(<Approvals />);
    const phrase = screen.getByText('waiting on you').closest('button');
    expect(phrase.querySelector('[data-count-skeleton]')).toBeTruthy();
    expect(phrase.querySelector('.apv-sum-n').textContent).toBe('');
  });

  it('renders the rows oldest first, with chips that count and filter', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    const onSubChange = vi.fn();
    const { rerender } = render(<Approvals activeSub={null} onSubChange={onSubChange} />);
    expect(await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeTruthy();
    expect(screen.getByText('Priya Sharma')).toBeTruthy();      // the whole name, never "Priya S."
    expect(screen.getByText('Austin')).toBeTruthy();
    expect(screen.getByText('For Max Test')).toBeTruthy();
    expect(screen.getByText('1d ago')).toBeTruthy();
    // All 6 (the review row stands for 4 people); chips with nothing are left out.
    expect(chip('All').textContent).toBe('All6');
    expect(chip('Time Sheets').textContent).toBe('Time Sheets4');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).not.toContain('Hiring0');
    fireEvent.click(chip('Money'));
    expect(onSubChange).toHaveBeenCalledWith('money');
    rerender(<Approvals activeSub="money" onSubChange={onSubChange} />);
    expect(screen.queryByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeNull();
    expect(screen.getByText('Reimbursement - $142.50 (2 receipts)')).toBeTruthy();
  });

  // Neil, 10/29/2026: Reject is red, Review is grey, Approve stays the
  // primary, and the priority is easy to see on each card.
  it('draws Reject red, Review grey, Approve primary, and labels the priority', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    render(<Approvals activeSub={null} onSubChange={() => {}} />);
    await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)');
    const off = screen.getByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)').closest('.apv-row');
    const btn = (row, name) => within(row).getByRole('button', { name: new RegExp(`^${name}:`) });
    expect(btn(off, 'Reject').className).toContain('apv-no');
    expect(btn(off, 'Review').className).toContain('apv-review');
    expect(btn(off, 'Approve').className).toContain('primary-btn');
    const money = screen.getByText('Reimbursement - $142.50 (2 receipts)').closest('.apv-row');
    // Send Back is not a no: the plain secondary, never red.
    expect(btn(money, 'Send Back').className).toContain('secondary-btn');
    expect(btn(money, 'Send Back').className).not.toContain('apv-no');
    // The urgent row says so in words, and carries the attribute the phone's colored rule keys on.
    expect(money.getAttribute('data-priority')).toBe('urgent');
    expect(within(money).getByText('Urgent').closest('.apv-prio')).toBeTruthy();
    expect(within(off).getByText('Medium')).toBeTruthy();
  });

  it('shows a friendly empty state', async () => {
    approvalsInbox.mockResolvedValue({ ...INBOX, rows: [], counts: {}, groups: {}, total: 0 });
    render(<Approvals />);
    expect(await screen.findByText('Nothing waiting on you')).toBeTruthy();
  });

  it('says quietly which source could not load, and still lists the rest', async () => {
    approvalsInbox.mockResolvedValue({ ...INBOX, errors: [{ source: 'reimbursement', label: 'Reimbursements' }] });
    render(<Approvals />);
    expect(await screen.findByText("Couldn't load Reimbursements.")).toBeTruthy();
    expect(screen.getByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeTruthy();
  });

  it('shows an error banner when the whole inbox fails', async () => {
    approvalsInbox.mockRejectedValue(new Error('down'));
    render(<Approvals />);
    expect(await screen.findByText(/couldn't be loaded/)).toBeTruthy();
  });

  it('removes a decision at once, undoes it, and sends it only after the Undo window', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    timeOffDecide.mockResolvedValue({ conflicts: [] });
    render(<Approvals />);
    await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole('button', { name: /^Approve: Time Off/ }));
    expect(screen.queryByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeNull();
    expect(chip('All').textContent).toBe('All5');
    fireEvent.click(screen.getByText('Undo'));
    expect(screen.getByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
    expect(timeOffDecide).not.toHaveBeenCalled();
    // Again, and let it go through: the module's own endpoint.
    fireEvent.click(screen.getByRole('button', { name: /^Approve: Time Off/ }));
    await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
    expect(timeOffDecide).toHaveBeenCalledWith('t1', { status: 'approved', note: '' });
  });

  it('asks for the note Send Back needs, and brings the row back when the module refuses', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    decideReimbursement.mockRejectedValue(new Error('Already with HR'));
    prompt.mockResolvedValue('Attach the receipt');
    render(<Approvals />);
    await screen.findByText('Reimbursement - $142.50 (2 receipts)');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Send Back: Reimbursement/ })); });
    expect(prompt).toHaveBeenCalled();
    expect(prompt.mock.calls[0][1]).toMatchObject({ required: true, confirmText: 'Send Back' });
    expect(screen.queryByText('Reimbursement - $142.50 (2 receipts)')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
    expect(decideReimbursement).toHaveBeenCalledWith('r1', { action: 'send_back', note: 'Attach the receipt' });
    expect(await screen.findByText('Already with HR')).toBeTruthy();
    expect(screen.getByText('Reimbursement - $142.50 (2 receipts)')).toBeTruthy();
  });

  it('a cancelled note decides nothing', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    prompt.mockResolvedValue(null);
    render(<Approvals />);
    await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Reject: Time Off/ })); });
    expect(screen.getByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeTruthy();
    expect(screen.queryByText('Undo')).toBeNull();
  });

  it('opens a row that needs more than one click in its module, through Review', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    render(<Approvals />);
    const row = (await screen.findByText(/Time Sheet Review/)).closest('.apv-row');
    // One Review button on the row, never a second one from the row's own Open.
    expect(within(row).getAllByRole('button', { name: /^Review:/ })).toHaveLength(1);
    fireEvent.click(within(row).getByRole('button', { name: /^Review:/ }));
    expect(seen).toEqual([]);                                   // Review shows the detail first
    fireEvent.click(await screen.findByRole('button', { name: /^Open In / }));
    window.removeEventListener('nexus:navigate', on);
    expect(seen).toEqual([{ view: 'hr', sub: 'hr-time' }]);
  });

  // Neil, 10/28/2026: Review gives the detail, a photo by every name, and
  // the approvals are easy to clear.
  it('Review lists every detail and decides from there', async () => {
    approvalsInbox.mockResolvedValue({ ...INBOX, rows: INBOX.rows.map((r) => (r.kind === 'time_off'
      ? { ...r, facts: [{ label: 'Type', value: 'Vacation' }, { label: 'Note', value: 'Family wedding in Pune' }] } : r)) });
    timeOffDecide.mockResolvedValue({ conflicts: [] });
    render(<Approvals />);
    const row = (await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).closest('.apv-row');
    expect(row.querySelector('img, [title], div')).toBeTruthy();   // the avatar sits in the row
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(within(row).getByRole('button', { name: /^Review:/ }));
    // On a wide screen (jsdom has no narrow media query) the detail sits beside the list; on a phone it is a popup.
    const dlg = await screen.findByLabelText('Request details');
    expect(within(dlg).getByText('Priya Sharma')).toBeTruthy();
    expect(within(dlg).getByText('Family wedding in Pune')).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Approve' }));
    expect(screen.queryByText('Family wedding in Pune')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
    expect(timeOffDecide).toHaveBeenCalledWith('t1', { status: 'approved', note: '' });
  });

  it('approves the selected rows together, with one Undo', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    timeOffDecide.mockResolvedValue({ conflicts: [] });
    decideReimbursement.mockResolvedValue({});
    render(<Approvals />);
    await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)');
    // A row whose next step is in its module has no checkbox.
    const review = screen.getByText(/Time Sheet Review/).closest('.apv-row');
    expect(within(review).queryByRole('checkbox')).toBeNull();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole('checkbox', { name: /^Select every request/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve Selected (2)' }));
    // Two or more ask once (dialog.confirm, mocked to yes) before they leave the list.
    await waitFor(() => expect(screen.queryByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeNull());
    expect(screen.queryByText('Reimbursement - $142.50 (2 receipts)')).toBeNull();
    fireEvent.click(screen.getByText('Undo'));
    expect(screen.getByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)')).toBeTruthy();
    expect(screen.getByText('Reimbursement - $142.50 (2 receipts)')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Select every request/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve Selected (2)' }));
    await waitFor(() => expect(screen.queryByText('Reimbursement - $142.50 (2 receipts)')).toBeNull());
    await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
    expect(timeOffDecide).toHaveBeenCalledWith('t1', { status: 'approved', note: '' });
    expect(decideReimbursement).toHaveBeenCalledWith('r1', { action: 'approve', note: '' });
  });
});

// Customize is a toggle; open it only when it is closed.
const openCustomize = () => { if (!screen.queryByRole('dialog', { name: 'Customize your approvals' })) fireEvent.click(screen.getByRole('button', { name: /^Customize/ })); };

// Neil, 10/28/2026: sort by priority, banding and a hover, sorts and filters.
describe('All folds the departments (Pranshu, Oct 31 2026)', () => {
  it('starts every department folded on All, opens one on a click, and shows the rows again on a kind', async () => {
    const rows = INBOX.rows.map((r, i) => ({ ...r, department: i ? 'Operations' : 'Admin' }));
    approvalsInbox.mockResolvedValue({ ...INBOX, rows, who: { isHr: true } });
    const { rerender } = render(<Approvals activeSub={null} onSubChange={() => {}} />);
    // Kind is everyone's default now (Neil, 11/03/2026); Department is a pick under Customize.
    await screen.findByText('Priya Sharma');
    openCustomize();
    fireEvent.change(screen.getByRole('combobox', { name: 'Group approvals by' }), { target: { value: 'department' } });
    const admin = await screen.findByRole('button', { name: /^Admin/ });
    expect(admin.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: /^Operations/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Priya Sharma')).toBeNull();
    fireEvent.click(admin);
    expect(admin.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Priya Sharma')).toBeTruthy();
    expect(screen.queryByText('Ankit Patel')).toBeNull();
    rerender(<Approvals activeSub="money" onSubChange={() => {}} />);
    expect(screen.getByRole('button', { name: /^Operations/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Ankit Patel')).toBeTruthy();
    openCustomize();
    fireEvent.click(screen.getByRole('button', { name: /Reset to Default/ }));
  });
});

describe('Customize (Neil, 11/03/2026)', () => {
  it('groups by Kind by default for HR too, keeps a pick, and Reset to Default brings Kind back', async () => {
    const rows = INBOX.rows.map((r, i) => ({ ...r, department: i ? 'Operations' : 'Admin' }));
    approvalsInbox.mockResolvedValue({ ...INBOX, rows, who: { isHr: true } });
    const { unmount } = render(<Approvals activeSub={null} onSubChange={() => {}} />);
    await screen.findByText('Priya Sharma');
    expect(screen.getByRole('button', { name: /^Customize/ }).getAttribute('aria-label')).toBe('Customize - grouped by Kind');
    expect(screen.queryByRole('button', { name: /^Operations/ })).toBeNull();
    openCustomize();
    const panel = screen.getByRole('dialog', { name: 'Customize your approvals' });
    expect(panel.textContent).toContain('Saved for you');
    expect(screen.getByRole('button', { name: /Reset to Default/ }).disabled).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Group approvals by' }), { target: { value: 'department' } });
    expect(screen.getByRole('button', { name: 'Folded' }).getAttribute('aria-pressed')).toBe('true');   // Department starts folded
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('button', { name: /^Operations/ }).getAttribute('aria-expanded')).toBe('true');
    unmount();
    // Kept for this person: a fresh mount comes back the way they left it.
    render(<Approvals activeSub={null} onSubChange={() => {}} />);
    await screen.findByText('Priya Sharma');
    expect(screen.getByRole('button', { name: /^Customize/ }).getAttribute('aria-label')).toBe('Customize - grouped by Department');
    openCustomize();
    fireEvent.click(screen.getByRole('button', { name: /Reset to Default/ }));
    expect(screen.getByRole('button', { name: /^Customize/ }).getAttribute('aria-label')).toBe('Customize - grouped by Kind');
  });
});

describe('Approvals sorts and filters', () => {
  const titles = () => [...document.querySelectorAll('.apv-row .apv-title')].map((b) => b.textContent);

  it('sorts oldest first by default, and by priority, newest or name on request', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    render(<Approvals />);
    await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)');
    expect(titles()[0]).toMatch(/^Time Off/);
    openCustomize();   // Sort lives under Customize
    expect(document.querySelector('.apv-card .apv-row').className).toContain('nx-row-hover');
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort approvals' }), { target: { value: 'priority' } });
    expect(titles().map((t) => t.split(' ')[0])).toEqual(['Reimbursement', 'Time', 'Time']);
    expect(titles()[2]).toMatch(/^Time Sheet Review/);
    expect(document.querySelector('.apv-row .apv-prio').textContent).toBe('Urgent');
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort approvals' }), { target: { value: 'newest' } });
    expect(titles()[0]).toMatch(/^Time Sheet Review/);
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort approvals' }), { target: { value: 'person' } });
    expect(titles()[0]).toMatch(/^Reimbursement/);              // Ankit, Austin, Priya
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort approvals' }), { target: { value: 'oldest' } });
  });

  it('filters by priority and a search, and Approve Selected takes only what is shown', async () => {
    approvalsInbox.mockResolvedValue(INBOX);
    timeOffDecide.mockResolvedValue({ conflicts: [] });
    decideReimbursement.mockResolvedValue({});
    render(<Approvals />);
    await screen.findByText('Time Off - 11/03/2026 to 11/05/2026 (3 days)');
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by priority' }), { target: { value: 'high' } });
    expect(titles()).toEqual(['Reimbursement - $142.50 (2 receipts)']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by priority' }), { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search approvals' }), { target: { value: 'priya' } });
    expect(titles()).toEqual(['Time Off - 11/03/2026 to 11/05/2026 (3 days)']);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole('checkbox', { name: /^Select every request/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve Selected (1)' }));
    await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
    expect(timeOffDecide).toHaveBeenCalledTimes(1);
    expect(decideReimbursement).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search approvals' }), { target: { value: 'nobody' } });
    expect(screen.getByText('No approvals match your filters')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear Filters' }));
    expect(screen.getByText('Reimbursement - $142.50 (2 receipts)')).toBeTruthy();
  });
});

describe('HR approvals (Oct 27 2026)', () => {
  it("decides through each module's own endpoint", async () => {
    Object.values(hrApi).forEach((f) => f.mockReset().mockResolvedValue({}));
    await runApproval({ kind: 'time_off_hr', id: 't9' }, 'approve');
    expect(hrApi.timeOffHrDecide).toHaveBeenCalledWith('t9', { status: 'approved', note: '' });
    await runApproval({ kind: 'salary_advance', id: 'a1' }, 'decline', 'Too soon');
    expect(hrApi.decideSalaryAdvance).toHaveBeenCalledWith('a1', { action: 'decline', note: 'Too soon' });
    await runApproval({ kind: 'probation', id: 'e1' }, 'approve');
    expect(hrApi.probationApprove).toHaveBeenCalledWith('e1', {});
    await runApproval({ kind: 'probation', id: 'e1' }, 'decline', 'Not yet');
    expect(hrApi.probationDecline).toHaveBeenCalledWith('e1', 'Not yet');
    await runApproval({ kind: 'hr_letter', id: 'l1' }, 'decline', 'Wrong type');
    expect(hrApi.hrLetterDecline).toHaveBeenCalledWith('l1', 'Wrong type');
    await runApproval({ kind: 'headcount', id: 'h1' }, 'approve');
    expect(hrApi.decideHeadcount).toHaveBeenCalledWith('h1', 'approve', '');
    await runApproval({ kind: 'extra_time', id: 'x1' }, 'approve');
    expect(hrApi.extraTimeDecide).toHaveBeenCalledWith('x1', { decision: 'approve', minutes: 0 });
    await runApproval({ kind: 'extra_time', id: 'x1' }, 'decline', 'Not agreed');
    expect(hrApi.extraTimeDecide).toHaveBeenCalledWith('x1', { decision: 'decline', reason: 'Not agreed' });
  });
  it('opens the steps that need more than a click', () => {
    expect(runsInline({ kind: 'hr_letter' }, 'open')).toBe(false);
    expect(runsInline({ kind: 'salary_advance_payout' }, 'open')).toBe(false);
    expect(runsInline({ kind: 'probation_due' }, 'open')).toBe(false);
    expect(runsInline({ kind: 'headcount' }, 'decline')).toBe(true);
  });
});

describe('helpers', () => {
  it('shortens a person, never a team or place', () => {
    expect(shortName({ email: 'p@x.com', name: 'Priya Sharma' })).toBe('Priya S.');
    expect(shortName({ email: '', name: 'Your Team' })).toBe('Your Team');
    expect(shortName({ email: 'p@x.com', name: 'You' })).toBe('You');
  });
  it('says how long it waited', () => {
    const now = Date.parse('2026-10-27T12:00:00Z');
    expect(waited('2026-10-27T11:59:30Z', now)).toBe('Just now');
    expect(waited('2026-10-27T10:00:00Z', now)).toBe('2h ago');
    expect(waited('2026-10-25T12:00:00Z', now)).toBe('2d ago');
    expect(waited('', now)).toBe('');
  });
});

// Time-off recommendation (Neil, 11/02/2026): a soft chip beside the request
// with the reasons behind it. Never a decision - Approve and Reject are
// exactly what they were.
describe('time-off recommendation chip', () => {
  const REASONS = ['Balance covers it (24 h left after).', 'Nobody else on the team is off those days.', 'Requested 12 days ahead.'];
  const withHint = { ...INBOX, rows: [{ ...INBOX.rows[0], hint: { tone: 'good', text: 'Recommended: Approve', reasons: REASONS } },
    { ...INBOX.rows[1], key: 'time_off:t2', kind: 'time_off', id: 't2', group: 'timeoff', source: 'time_off',
      title: 'Time Off - 11/04/2026', actions: INBOX.rows[0].actions, hint: { tone: 'check', text: 'Check First', reasons: ['Starts in 2 days.'] } }] };
  it('shows the label with the reasons as its title, and leaves the buttons alone', async () => {
    approvalsInbox.mockResolvedValue(withHint);
    render(<Approvals activeSub={null} onSubChange={vi.fn()} />);
    const good = await screen.findByText('Recommended: Approve');
    expect(good.closest('.nx-label').getAttribute('title')).toBe(REASONS.join(' '));
    const check = screen.getByText('Check First');
    expect(check.closest('.nx-label').getAttribute('title')).toBe('Starts in 2 days.');
    // Nothing is decided for the manager: both rows still offer Approve and Reject.
    expect(screen.getAllByRole('button', { name: /^Approve: Time Off/ })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /^Reject: Time Off/ })).toHaveLength(2);
    expect(timeOffDecide).not.toHaveBeenCalled();
  });
  it('lists the reasons in Review', async () => {
    approvalsInbox.mockResolvedValue(withHint);
    render(<Approvals activeSub={null} onSubChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review: Time Off - 11/04/2026 (Ankit Patel)' }));
    expect((await screen.findAllByText('Check First')).length).toBeGreaterThan(1);
    expect(screen.getByText('Starts in 2 days.')).toBeTruthy();
  });
});

// Punch fixes moved here from People > Time's Action Log (Neil, 12/30/2026).
describe('Punch fixes in Approvals', () => {
  const fix = (id, at, over = {}) => ({ key: `punch_fix:${id}`, kind: 'punch_fix', id, ids: [id], punchAt: at, group: 'timesheets', source: 'punch_fix', count: 1,
    person: { email: 'amy@greensglobal.com', name: 'Amy Ops' }, title: `Punch Fix - ${id}`, detail: 'Doctor - Matches the 8:00 AM shift.', createdAt: iso(3),
    actions: [A('approve', 'Approve', 'primary'), A('reject', 'Reject', 'plain', 'optional')], link: { view: 'hr', sub: 'hr-time', timecard: 'amy@greensglobal.com' },
    forName: '', priority: 'medium', ...over });
  const inbox = (rows) => approvalsInbox.mockResolvedValue({ ...INBOX, rows, groups: { timesheets: rows.length }, total: rows.length });
  beforeEach(() => decidePunch.mockReset().mockResolvedValue({ status: 'approved' }));

  it('a bell opens on its fix, any copy of it, and the Type picked is what is approved', async () => {
    inbox([fix('p1', '2026-12-29T16:00:00', { ids: ['p1', 'p1-copy'], punchType: 'Personal' })]);
    openPunchFix('p1-copy');
    render(<Approvals />);
    fireEvent.change(await screen.findByLabelText(/^Type/), { target: { value: 'Sick' } });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS + 50); });
    expect(decidePunch).toHaveBeenCalledWith('p1', { status: 'approved', note: '', category: 'Sick' });
  });

  it('says so when the fix a bell names is already decided', async () => {
    inbox([]);
    openPunchFix('gone');
    render(<Approvals />);
    expect(await screen.findByText('That punch fix has already been decided.')).toBeTruthy();
  });

  it('sends several one at a time, the clock-in before its clock-out', async () => {
    inbox([fix('out', '2026-12-30T01:00:00'), fix('in', '2026-12-29T16:00:00')]);
    let free;
    decidePunch.mockReset().mockImplementationOnce(() => new Promise((r) => { free = r; })).mockResolvedValue({ status: 'approved' });
    render(<Approvals />);
    await screen.findByText('Punch Fix - out');
    screen.getAllByRole('checkbox').filter((c) => /^Select Punch/.test(c.getAttribute('aria-label') || '')).forEach((c) => fireEvent.click(c));
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Approve Selected|Approve 2/ })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS + 50); });
    expect(decidePunch.mock.calls.map((c) => c[0])).toEqual(['in']);
    await act(async () => { free({ status: 'approved' }); await vi.advanceTimersByTimeAsync(10); });
    expect(decidePunch.mock.calls.map((c) => c[0])).toEqual(['in', 'out']);
  });
});
