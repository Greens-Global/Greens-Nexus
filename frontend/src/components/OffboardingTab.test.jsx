import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// People > Offboarding (Exits until Neil, 12/28/2026): what is left and who has
// it, one list of steps ticked in place, the mailbox standing on its own step,
// an optional PDF, and no Close Exit. Whether one is finished is the server's word.

const calls = {};
const fn = (name) => (...a) => calls[name](...a);
const NAMES = ['exitStatements', 'exitStatement', 'generateExitStatement', 'closeExitStatement', 'reopenExitStatement', 'exitItemOutcome',
  'exitMailboxHandover', 'retryExitEgnyte', 'getDocUrl', 'updateChecklistItem', 'startChecklist'];
vi.mock('../api', () => ({ api: Object.fromEntries(['exitStatements', 'exitStatement', 'generateExitStatement', 'closeExitStatement', 'reopenExitStatement', 'exitItemOutcome',
  'exitMailboxHandover', 'retryExitEgnyte', 'getDocUrl', 'updateChecklistItem', 'startChecklist'].map((n) => [n, fn(n)])) }));
const confirm = vi.fn(), prompt = vi.fn();
vi.mock('../ui/dialog', () => ({ dialog: { confirm: (...a) => confirm(...a), prompt: (...a) => prompt(...a) } }));
vi.mock('./HrPersonActions', () => ({ EXIT_TYPES: [['resignation', 'Voluntary Resignation']], ChangeLastDayModal: () => null, SeparationPackageModal: () => null,
  OffboardModal: ({ employee }) => <div>Offboard sheet for {employee.firstName}</div>, MailboxHandoverSteps: () => <div>Exchange steps</div>, sayOffboarded: vi.fn() }));

const { default: OffboardingTab } = await import('./OffboardingTab');

const row = (over = {}) => ({ employeeId: 'e1', email: 'erin@x.com', name: 'Erin Test', firstName: 'Erin', jobTitle: 'Site Lead', companyName: 'Greens Test Co',
  lastDay: '2026-10-20', exitType: 'resignation', exitTypeLabel: 'Voluntary Resignation', stage: 'Left', scheduled: false, finished: false, finishedByHand: false, how: '', canReopen: false,
  hasChecklist: true, steps: { total: 3, done: 1, left: 2, late: 1, later: 1 }, next: 'Mailbox Shared', facts: [], waitingOn: [{ email: 'it@x.com', name: 'Omar Diaz', steps: 2 }],
  package: { state: 'none' }, itemsToReturn: 0, reportsToMove: 0, ...over });
const step = (over) => ({ id: 's1', key: 'OFF-21', title: 'Final Pay Issued', status: 'open', ownerEmail: 'ac@x.com', ownerName: 'Priya Nair', dueDate: '2026-10-30', later: false, hint: '', details: [], ...over });
const STEPS = [step(), step({ id: 's2', key: 'OFF-15', title: 'Mailbox Shared', ownerName: 'Omar Diaz', dueDate: '2026-10-21' }),
  step({ id: 's3', key: 'OFF-16', title: 'Status Set To Left', status: 'done', doneAt: '2026-10-20T20:00:00Z' }),
  step({ id: 's4', key: 'OFF-29', title: 'Shared Mailbox Access Reviewed', dueDate: '2027-01-18', later: true })];
const statement = (over = {}) => ({ employeeId: 'e1', email: 'erin@x.com', lastDay: '2026-10-20', stage: 'Left', employmentType: 'full_time', packageReady: false, issues: [],
  timesheet: { statusLabel: 'Not Submitted', finalized: false, periodStart: '2026-10-18', periodEnd: '2026-10-31', earlierOpen: [], link: { view: 'hr', sub: 'hr-time' } },
  finalPay: { grossPay: 140, currency: 'USD' },
  leave: { live: true, payoutLaw: 'Required By California Law', payouts: [{ bucket: 'vacation', hours: 16, rate: 20, currency: 'USD', amount: 320 }] },
  reimbursements: { owed: [{ id: 'r1', item: 'Monitor', amount: 75, currency: 'USD' }], openCount: 0 }, advances: { toRecover: [], notPaidOutCount: 0 },
  items: { held: [] }, mailboxHandover: { pending: true, done: false, releases: true, delegateTo: [] }, ...over });
const detail = (over = {}) => ({ statement: statement(), tracker: row(), checklist: { exists: true, steps: STEPS }, review: { status: 'open', history: [] }, figures: 'fp1', canSeeMoney: true, canEdit: true, managerView: false, ...over });

beforeEach(() => {
  NAMES.forEach((n) => { calls[n] = vi.fn().mockResolvedValue({}); });
  calls.exitStatements.mockResolvedValue({ exits: [row(), row({ employeeId: 'e2', name: 'Done Person', finished: true, how: 'All 9 steps done', steps: {}, facts: [], waitingOn: [], next: '' })], canEdit: true, canSeeMoney: true, today: '2026-10-24' });
  calls.exitStatement.mockResolvedValue(detail());
  confirm.mockReset(); prompt.mockReset();
});
const show = (props) => render(<OffboardingTab employees={[]} toastOk={vi.fn()} toastErr={vi.fn()} {...props} />);
const openSheet = async (props) => { show(props); fireEvent.click(await screen.findByText('Erin Test')); await screen.findByText('What Is Left', { selector: 'h3' }); };

describe('OffboardingTab', () => {
  it('says what is left and who has it, and keeps the finished ones apart', async () => {
    const { container } = show();
    expect(await screen.findByText('Erin Test')).toBeTruthy();
    expect(container.querySelector('[data-off-sum]').textContent).toBe('1 person, 2 steps left, 1 late');
    const r = container.querySelector('button[data-off-row]').textContent;
    expect(r).toContain('2 steps left, 1 late');
    expect(r).toContain('Next: Mailbox Shared');
    expect(r).toContain('Omar Diaz (2)');
    expect(screen.queryByText('Done Person')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Finished' }));
    expect(screen.getByText('Done Person')).toBeTruthy();
    expect(screen.getByText('All 9 steps done')).toBeTruthy();
    expect(calls.exitStatements).toHaveBeenCalledWith(true);
  });

  it('what Nexus sees is still owed is said on the row, and a list not started says so', async () => {
    calls.exitStatements.mockResolvedValue({ exits: [row({ hasChecklist: false, steps: {}, next: '', waitingOn: [], facts: [{ key: 'items', label: '1 item to return' }] })], today: '2026-10-24' });
    const { container } = show();
    await screen.findByText('Erin Test');
    expect(container.querySelector('button[data-off-row]').textContent).toContain('No checklist yet, 1 item to return');
    expect(screen.queryByTestId('offboarding-new')).toBeNull();          // no edit grant, no + New
  });

  it('ticks a step in place; a follow-up never counts and there is no Close Exit', async () => {
    await openSheet();
    fireEvent.click(screen.getByRole('button', { name: 'Mark done: Final Pay Issued' }));
    await waitFor(() => expect(calls.updateChecklistItem).toHaveBeenCalledWith('s1', { status: 'done' }));
    expect(screen.getByText(/Later, does not hold this open: Shared Mailbox Access Reviewed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Shared Mailbox Access Reviewed/ })).toBeNull();
    expect(screen.queryByText(/Close Exit/)).toBeNull();
    expect(screen.getByText('Finishes by itself when the last step is ticked.')).toBeTruthy();
    expect(screen.queryByText('Separation Package')).toBeNull();          // none set up for the company
  });

  it('the mailbox is one job, on its step, and asks before a license can go', async () => {
    confirm.mockImplementation(async (_m, o) => { await o.onConfirm(); return true; });
    await openSheet();
    fireEvent.click(screen.getByRole('button', { name: 'Mailbox Shared' }));
    expect(screen.getByText('Exchange steps')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark done: Mailbox Shared' }));
    await waitFor(() => expect(calls.exitMailboxHandover).toHaveBeenCalledWith('e1', true));
    expect(confirm.mock.calls[0][0]).toMatch(/would be deleted/);
    expect(confirm.mock.calls[0][1].hold).toBe(true);
    expect(calls.updateChecklistItem).not.toHaveBeenCalled();
  });

  it('a mailbox question answered No changes nothing', async () => {
    confirm.mockResolvedValue(false);
    await openSheet();
    fireEvent.click(screen.getByRole('button', { name: 'Mark done: Mailbox Shared' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(calls.exitMailboxHandover).not.toHaveBeenCalled();
    expect(calls.updateChecklistItem).not.toHaveBeenCalled();
  });

  it('Does Not Apply asks why', async () => {
    prompt.mockResolvedValue('No severance');
    await openSheet();
    fireEvent.click(screen.getByRole('button', { name: 'Final Pay Issued' }));
    fireEvent.click(screen.getByRole('button', { name: 'Does Not Apply' }));
    await waitFor(() => expect(calls.updateChecklistItem).toHaveBeenCalledWith('s1', { status: 'na', note: 'No severance' }));
  });

  it('the final pay in rows, saved as a PDF in one press with the figures on the screen', async () => {
    await openSheet();
    const pay = document.querySelector('[data-off-pay]');
    expect(pay.textContent).toContain('$140.00');
    expect(pay.textContent).toMatch(/Unused vacation, owed by law.*at \$20\.00 an hour\$320\.00/);
    expect(within(pay).getByText('Reimbursement: Monitor')).toBeTruthy();
    expect(within(pay).getByText(/Saving a PDF is optional/)).toBeTruthy();
    fireEvent.click(within(pay).getByRole('button', { name: /Save As PDF/ }));
    await waitFor(() => expect(calls.generateExitStatement).toHaveBeenCalledWith('e1', 'fp1'));
  });

  it('says when California vacation could not be worked out', async () => {
    calls.exitStatement.mockResolvedValue(detail({ statement: statement({ leave: { live: false, payoutLaw: 'Required By California Law', payouts: [] } }) }));
    await openSheet();
    expect(screen.getByText('Not worked out - no leave balance in Nexus')).toBeTruthy();
  });

  it('a contractor has no final pay to work out', async () => {
    calls.exitStatement.mockResolvedValue(detail({ statement: statement({ employmentType: 'contractor', reimbursements: { owed: [], openCount: 0 } }) }));
    await openSheet();
    expect(screen.getByText(/paid by their last invoice, so there is no final pay/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save As PDF/ })).toBeNull();
  });

  it('Finish Now says what is still open and asks why', async () => {
    prompt.mockResolvedValue('Handled by phone');
    await openSheet();
    fireEvent.click(screen.getByRole('button', { name: 'Finish Now...' }));
    await waitFor(() => expect(calls.closeExitStatement).toHaveBeenCalledWith('e1', 'Handled by phone'));
    expect(prompt.mock.calls[0][0]).toMatch(/2 steps still open.*Recycle Bin/);
  });

  it('nobody finishes by hand who still works here, or without Pay & Benefits', async () => {
    calls.exitStatement.mockResolvedValue(detail({ tracker: row({ scheduled: true, stage: 'Leaving' }) }));
    await openSheet();
    expect(screen.queryByRole('button', { name: 'Finish Now...' })).toBeNull();
    expect(screen.getByRole('button', { name: /Change Last Day/ })).toBeTruthy();
  });

  it('starts a checklist for someone who has none', async () => {
    const none = row({ hasChecklist: false, steps: {}, next: '', waitingOn: [] });
    calls.exitStatements.mockResolvedValue({ exits: [none], canEdit: true, today: '2026-10-24' });
    calls.exitStatement.mockResolvedValue(detail({ tracker: none, checklist: { exists: false, steps: [] } }));
    await openSheet();
    fireEvent.click(screen.getByRole('button', { name: /Start Checklist/ }));
    await waitFor(() => expect(calls.startChecklist).toHaveBeenCalledWith('e1', { kind: 'offboarding', anchor_date: '2026-10-20', exit_type: 'resignation' }));
  });

  it('an item still out can be Received or Lost here', async () => {
    calls.exitStatement.mockResolvedValue(detail({ statement: statement({ items: { held: [{ name: 'Laptop', serial: 'SN-9', itemId: 'i1', rowKind: 'assignment', rowId: 'A1', returnPending: true }] } }) }));
    await openSheet();
    expect(screen.getByRole('button', { name: /Received/ })).toBeTruthy();
  });

  it('a manager ticks only their own steps and never sees pay', async () => {
    calls.exitStatements.mockResolvedValue({ exits: [row()], managerView: true, canEdit: false, today: '2026-10-24' });
    calls.exitStatement.mockResolvedValue(detail({ statement: null, review: null, canSeeMoney: false, canEdit: false, managerView: true,
      checklist: { exists: true, steps: [step({ canTick: true, title: 'Knowledge Handover Plan' }), step({ id: 's9', title: 'Sessions Revoked' })] } }));
    await openSheet();
    expect(screen.getByRole('button', { name: 'Mark done: Knowledge Handover Plan' }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Mark done: Sessions Revoked' }).disabled).toBe(true);
    expect(screen.queryByText('Final Pay')).toBeNull();
    expect(screen.queryByRole('button', { name: /Finish Now|Open Profile|Full Checklist/ })).toBeNull();
  });

  it('+ New picks a person and opens Offboard for them', async () => {
    show({ employees: [{ id: 'p1', firstName: 'Ana', lastName: 'Ruiz', workEmail: 'ana@x.com', status: 'active' }, { id: 'p2', firstName: 'Gone', lastName: 'Guy', workEmail: 'g@x.com', status: 'offboarded' }] });
    await screen.findByText('Erin Test');
    fireEvent.click(screen.getByTestId('offboarding-new'));
    fireEvent.focus(screen.getByPlaceholderText('Pick a person'));
    fireEvent.click(screen.getByPlaceholderText('Pick a person'));
    expect(screen.queryByText(/Gone Guy/)).toBeNull();
    fireEvent.mouseDown(await screen.findByText('Ana Ruiz'));
    expect(await screen.findByText('Offboard sheet for Ana')).toBeTruthy();
  });

  it('shows the error, never the empty line, when the list fails', async () => {
    calls.exitStatements.mockRejectedValue(new Error('Server error'));
    show();
    expect(await screen.findByText(/Could not load who is leaving: Server error/)).toBeTruthy();
    expect(screen.queryByText(/Nothing is left to do/)).toBeNull();
  });
});
