import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// People > Offboarding > Final Pay > Open PDF (People review, 12/29/2026). The
// final pay PDF is a pay paper: when the server asks for a fresh Microsoft
// sign-in (403, detail code "stepup_required") the screen runs the identity
// check and opens the PDF again, as People > Documents does - it used to show
// the refusal as a toast and stop.

const calls = {};
const NAMES = ['exitStatements', 'exitStatement', 'getDocUrl'];
vi.mock('../api', () => ({ api: Object.fromEntries(['exitStatements', 'exitStatement', 'getDocUrl'].map((n) => [n, (...a) => calls[n](...a)])) }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: vi.fn(), prompt: vi.fn() } }));
vi.mock('./HrPersonActions', () => ({ EXIT_TYPES: [['resignation', 'Voluntary Resignation']], ChangeLastDayModal: () => null, SeparationPackageModal: () => null,
  OffboardModal: () => null, MailboxHandoverSteps: () => null, sayOffboarded: vi.fn() }));
// The real test of "is this the step-up refusal"; only the Microsoft round trip is stood in for.
const ensureStepUp = vi.fn();
vi.mock('../stepup/StepUp', () => ({
  ensureStepUp: (...a) => ensureStepUp(...a),
  isStepUpRequired: (err) => err?.status === 403 && (err?.detail?.code === 'stepup_required' || /stepup_required/i.test(err?.message || '')),
}));

const { default: OffboardingTab } = await import('./OffboardingTab');

const row = { employeeId: 'e1', email: 'erin@x.com', name: 'Erin Test', firstName: 'Erin', jobTitle: 'Site Lead', companyName: 'Greens Test Co',
  lastDay: '2026-10-20', exitType: 'resignation', exitTypeLabel: 'Voluntary Resignation', stage: 'Left', scheduled: false, finished: false, finishedByHand: false, how: '', canReopen: false,
  hasChecklist: true, steps: { total: 1, done: 0, left: 1, late: 0, later: 0 }, next: 'Final Pay Issued', facts: [], waitingOn: [], package: { state: 'none' }, itemsToReturn: 0, reportsToMove: 0 };
const statement = { employeeId: 'e1', email: 'erin@x.com', lastDay: '2026-10-20', stage: 'Left', employmentType: 'full_time', packageReady: false, issues: [],
  timesheet: { statusLabel: 'Finalized', finalized: true, periodStart: '2026-10-18', periodEnd: '2026-10-31', earlierOpen: [], link: { view: 'hr', sub: 'hr-time' } },
  finalPay: { grossPay: 140, currency: 'USD' }, leave: { live: true, payouts: [] },
  reimbursements: { owed: [], openCount: 0 }, advances: { toRecover: [], notPaidOutCount: 0 }, items: { held: [] }, mailboxHandover: { pending: false, done: true, releases: false, delegateTo: [] } };
const STEP = { id: 's1', key: 'OFF-21', title: 'Final Pay Issued', status: 'open', ownerEmail: 'ac@x.com', ownerName: 'Priya Nair', dueDate: '2026-10-30', later: false, hint: '', details: [] };
// A final pay already saved as a PDF: the Open PDF button stands.
const detail = { statement, tracker: row, checklist: { exists: true, steps: [STEP] }, figures: 'fp1', canSeeMoney: true, canEdit: true, managerView: false,
  review: { status: 'open', history: [], documentId: 'doc-9', generatedAt: '2026-10-24T18:00:00Z' } };

const stepUpRefusal = () => Object.assign(new Error('Verify your identity to continue.'), { status: 403, detail: { code: 'stepup_required', message: 'Verify your identity to continue.' } });
const toastErr = vi.fn();
const realOpen = window.open;
let tabs;                     // the tab each press opened: pointed at the file, or closed again

beforeEach(() => {
  NAMES.forEach((n) => { calls[n] = vi.fn().mockResolvedValue({}); });
  calls.exitStatements.mockResolvedValue({ exits: [row], canEdit: true, canSeeMoney: true, today: '2026-10-24' });
  calls.exitStatement.mockResolvedValue(detail);
  ensureStepUp.mockReset(); toastErr.mockReset();
  tabs = [];
  window.open = vi.fn(() => { const t = { location: { href: '' }, close: vi.fn() }; tabs.push(t); return t; });
});
afterEach(() => { window.open = realOpen; });

const pressOpenPdf = async () => {
  render(<OffboardingTab employees={[]} toastOk={vi.fn()} toastErr={toastErr} />);
  fireEvent.click(await screen.findByText('Erin Test'));
  await screen.findByText('What Is Left', { selector: 'h3' });
  fireEvent.click(within(document.querySelector('[data-off-pay]')).getByRole('button', { name: /Open PDF/ }));
};

describe('OffboardingTab - Open PDF and the identity check', () => {
  it('opens the PDF straight away when no identity check is asked for', async () => {
    calls.getDocUrl.mockResolvedValue({ url: 'https://files/final-pay.pdf' });
    await pressOpenPdf();
    await waitFor(() => expect(tabs.at(-1)?.location.href).toBe('https://files/final-pay.pdf'));
    expect(calls.getDocUrl).toHaveBeenCalledWith('doc-9');
    expect(ensureStepUp).not.toHaveBeenCalled();
  });

  it('asked for the identity check: runs it, then opens the PDF again', async () => {
    calls.getDocUrl.mockRejectedValueOnce(stepUpRefusal()).mockResolvedValueOnce({ url: 'https://files/final-pay.pdf' });
    ensureStepUp.mockResolvedValue({ ok: true });
    await pressOpenPdf();
    await waitFor(() => expect(tabs.at(-1)?.location.href).toBe('https://files/final-pay.pdf'));
    expect(ensureStepUp).toHaveBeenCalledTimes(1);
    expect(calls.getDocUrl).toHaveBeenCalledTimes(2);
    expect(toastErr).not.toHaveBeenCalled();
  });

  it('the check canceled: nothing opens and nothing is said', async () => {
    calls.getDocUrl.mockRejectedValue(stepUpRefusal());
    ensureStepUp.mockResolvedValue({ ok: false, cancelled: true });
    await pressOpenPdf();
    await waitFor(() => expect(ensureStepUp).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(tabs).toHaveLength(1);
    expect(tabs[0].location.href).toBe('');
    expect(tabs[0].close).toHaveBeenCalled();
    expect(toastErr).not.toHaveBeenCalled();
    expect(calls.getDocUrl).toHaveBeenCalledTimes(1);
  });

  it('on its way to Microsoft: nothing failed, so nothing is said', async () => {
    calls.getDocUrl.mockRejectedValue(stepUpRefusal());
    ensureStepUp.mockResolvedValue({ ok: false, redirecting: true });
    await pressOpenPdf();
    await waitFor(() => expect(ensureStepUp).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(toastErr).not.toHaveBeenCalled();
  });

  it('the check did not complete: says so', async () => {
    calls.getDocUrl.mockRejectedValue(stepUpRefusal());
    ensureStepUp.mockResolvedValue({ ok: false, error: 'interaction_in_progress' });
    await pressOpenPdf();
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Identity check did not complete.'));
    expect(tabs).toHaveLength(1);
    expect(tabs[0].location.href).toBe('');
    expect(tabs[0].close).toHaveBeenCalled();
  });

  it('still refused after a check that passed: asks once, never in a loop', async () => {
    calls.getDocUrl.mockRejectedValue(stepUpRefusal());
    ensureStepUp.mockResolvedValue({ ok: true });
    await pressOpenPdf();
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Identity check did not complete.'));
    expect(ensureStepUp).toHaveBeenCalledTimes(1);
    expect(calls.getDocUrl).toHaveBeenCalledTimes(2);
  });

  it('any other refusal is said as it was', async () => {
    calls.getDocUrl.mockRejectedValue(Object.assign(new Error('Only Pay & Benefits may open this.'), { status: 403, detail: 'Only Pay & Benefits may open this.' }));
    await pressOpenPdf();
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Only Pay & Benefits may open this.'));
    expect(ensureStepUp).not.toHaveBeenCalled();
  });
});
