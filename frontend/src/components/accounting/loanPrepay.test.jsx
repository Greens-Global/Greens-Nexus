import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Accounting > Loans: the prepayment penalty and a line of credit (Neil,
// 12/28/2026) - the words, the dollars, what Change Loan sends, both screens.

vi.mock('../../api', () => ({
  api: {
    getLoanAccounts: vi.fn(async () => ({ principal: [], interest: [] })),
    getLoanVendors: vi.fn(async () => ({ vendors: [] })),
    getLoanHistory: vi.fn(async () => ({ principal: { lines: [], total: 0 }, interest: [], notes: [] })),
    egnyteStatus: vi.fn(async () => ({ connected: false })),
    updateLoan: vi.fn(async () => ({ ok: true })),
  },
}));
vi.mock('../../egnyte/EgnyteFolderPick', () => ({ default: () => null }));
vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));

import { api } from '../../api';
import { EditLoanDialog, editBody, editStart } from './LoanDialogs';
import LoanSheet from './LoanSheet';
import { addYears, cleanPrepay, prepayCost, prepayEnds, prepayError, prepayWords } from './loanPrepay';

const LOAN = {
  id: 'FL1', loanNo: '6870', lender: 'Golden 1', kind: 'external', internal: false, entityCode: '15001', entityName: 'Greens Escondido, LLC.', glAccount: '26023', glTitle: 'Golden 1',
  wiring: 'ok', closed: false, isActive: true, balance: 14000000, owed: 14000000, debitBalance: false, originalPrincipal: 14500000, originalPrincipalEdited: true, principalPaid: 0, interestPaid: 0, debtService: 0,
  interestAccount: '', interestAccounts: [], interestSource: 'none', dscr: 2.2, covenantMin: 1.35, covenantTyped: false, belowCovenant: false,
  ratePct: 5.68, rateType: 'fixed', maturity: '2045-08-26', monthlyPayment: 67693.15, notes: '', docsPath: '', statementsPath: '', loanType: 'term', loanTypeGuessed: false, lineOfCredit: false,
  recourse: '', guarantors: [], prepayment: null, creditLimit: null,
};
const STEP = { kind: 'step_down', percent: null, ends: '', starts: '2025-08-26', steps: [3, 2, 1], terms: '' };
const FLAT = { kind: 'flat', percent: 1, ends: '2029-09-13', starts: '', steps: [], terms: '' };
const cost = (prepayment, on, over = {}) => prepayCost({ ...LOAN, ...over, prepayment }, on);

beforeEach(() => { vi.clearAllMocks(); });

describe('the prepayment words and dollars', () => {
  it('a step-down follows the loan year, day by day', () => {
    expect(cost(STEP, '2026-08-25')).toEqual({ percent: 3, amount: 420000, next: { percent: 2, from: '2026-08-26' } });
    expect(cost(STEP, '2026-08-26')).toEqual({ percent: 2, amount: 280000, next: { percent: 1, from: '2027-08-26' } });
    expect(cost(STEP, '2028-08-25')).toEqual({ percent: 1, amount: 140000, next: { percent: 0, from: '2028-08-26' } });
    expect(cost(STEP, '2028-08-26')).toEqual({ ended: true });
    expect(cost(STEP, '2025-01-01').percent).toBe(3);
    expect(cost({ ...STEP, starts: '' }, '2026-12-28')).toEqual({ needsDate: true });
    expect([prepayEnds(STEP), prepayEnds({ ...STEP, steps: [3, 2, 0] }), addYears('2024-02-29', 1), addYears('2024-02-29', 4)]).toEqual(['2028-08-26', '2027-08-26', '2025-02-28', '2028-02-29']);
  });

  it('a flat percent is worked out to the cent; the market kinds are the lender\'s to quote', () => {
    expect(cost(FLAT, '2026-12-28', { balance: 8952014.2 })).toEqual({ percent: 1, amount: 89520.14, next: null });
    expect(cost(FLAT, '2029-09-13')).toEqual({ ended: true });
    ['yield_maintenance', 'defeasance', 'swap'].forEach((kind) => expect(cost({ ...FLAT, kind }, '2026-12-28')).toEqual({ quote: true }));
    [null, { ...FLAT, kind: 'none' }, { ...FLAT, kind: 'other' }].forEach((p) => expect(cost(p, '2026-12-28')).toBeNull());
    // No figure over a balance that was not read, is on the wrong side, or is nothing.
    [{ wiring: 'unread' }, { wiring: 'missing' }, { debitBalance: true }, { balance: 0 }, { closed: true }].forEach((o) => expect(cost(FLAT, '2026-12-28', o)).toBeNull());
  });

  it('says it in words, and not recorded is never no penalty', () => {
    expect(prepayWords(STEP, '2026-12-28')).toBe('Step-Down 3%, 2%, 1% until 08/26/2028');
    expect(prepayWords(STEP, '2030-01-01')).toBe('Step-Down 3%, 2%, 1%, ended 08/26/2028');
    expect(prepayWords({ ...FLAT, ends: '' })).toBe('1% of the balance');
    expect([prepayWords({ kind: 'none' }), prepayWords(null), prepayWords({ kind: 'swap' })]).toEqual(['No Penalty', '', 'Swap Breakage']);
  });

  it('keeps what the kind uses and stops what is missing', () => {
    expect(cleanPrepay({ kind: 'step_down', percent: '9', ends: '2029-01-01', starts: '2025-08-26', steps: ['3', '2', '1', '', ''], terms: ' a  b ' })).toEqual({ ...STEP, terms: 'a b' });
    expect(prepayError({ kind: 'step_down', steps: ['3', '', '1'] }).text).toBe('Year 2 needs its percent, from 0 to 100.');
    expect(prepayError({ kind: 'step_down', steps: ['', '', ''] }).field).toBe('loan-prepay-y1');
    expect(prepayError({ kind: 'flat', percent: '' }).field).toBe('loan-prepay-pct');
    expect(prepayError({ kind: 'other', terms: ' ' }).field).toBe('loan-prepay-terms');
    expect([prepayError(STEP), prepayError({ kind: '' }), prepayError({ kind: 'none' })]).toEqual([null, null, null]);
  });

  it('Change Loan sends the penalty only when it changed; Not Recorded sends null', () => {
    const l = { ...LOAN, prepayment: STEP };
    const start = editStart(l);
    expect(editBody(l, start, start)).toEqual({});
    expect(editBody(l, start, { ...start, prepayment: { ...start.prepayment, steps: [3, 2, 1, ''] } })).toEqual({});
    expect(editBody(l, start, { ...start, prepayment: { ...start.prepayment, kind: '' } })).toEqual({ prepayment: null });
  });
});

describe('the screens', () => {
  it('types a step-down by year under Change Loan', async () => {
    const onSaved = vi.fn();
    render(<EditLoanDialog loan={LOAN} to="2026-11-30" onClose={() => {}} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Penalty'), { target: { value: 'step_down' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toBe('A step-down needs the percent of each year.');
    expect(api.updateLoan).not.toHaveBeenCalled();
    ['3', '2', '1'].forEach((v, i) => fireEvent.change(screen.getByLabelText(`Year ${i + 1} %`), { target: { value: v } }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Loan Date' }), { target: { value: '2025-08-26' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { prepayment: STEP });
  });

  it('keeps the loan officer: name, phone and email, sent only when changed', async () => {
    const onSaved = vi.fn();
    render(<EditLoanDialog loan={LOAN} to="2026-11-30" onClose={() => {}} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' Dana  Reyes ' } });
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '9165550142' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'dana at bank' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toBe('The loan officer\'s email is not an email address.');
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'dana@bank.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { loanOfficer: { name: 'Dana Reyes', phone: '+1 (916) 555-0142', email: 'dana@bank.example' } });
    const kept = { ...LOAN, loanOfficer: { name: 'Dana Reyes', phone: '', email: '' } };
    const start = editStart(kept);
    expect(editBody(kept, start, start)).toEqual({});
    expect(editBody(kept, start, { ...start, officer: { name: ' ', phone: '', email: '' } })).toEqual({ loanOfficer: null });
  });

  it('asks a credit limit only of a line of credit', async () => {
    const onSaved = vi.fn();
    render(<EditLoanDialog loan={LOAN} to="2026-11-30" onClose={() => {}} onSaved={onSaved} />);
    expect(screen.queryByLabelText('Credit Limit')).toBeNull();
    fireEvent.change(screen.getByLabelText('Loan Type'), { target: { value: 'line_of_credit' } });
    const limit = screen.getByLabelText('Credit Limit');
    fireEvent.change(limit, { target: { value: '1,800,000' } });
    fireEvent.blur(limit);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateLoan).toHaveBeenCalledWith('FL1', '', { loanType: 'line_of_credit', creditLimit: 1800000 });
  });

  const sheet = (loan) => render(<LoanSheet loan={loan} from="2026-11-01" to="2026-11-30" today="2026-12-28" canEdit term={(f, shown, add) => shown || add} dscrText={() => ''} rateText={() => '5.68%'}
    onEdit={() => {}} onPlan={() => {}} onClose={() => {}} onOpenEntry={() => {}} onDrill={() => {}} onSaved={() => {}} />);
  const terms = () => screen.getByRole('region', { name: 'Terms' }).textContent;

  it('the sheet says what paying it off today would cost', () => {
    sheet({ ...LOAN, prepayment: { ...STEP, terms: 'Per the note, section 4' } });
    expect(terms()).toContain('Step-Down 3%, 2%, 1% until 08/26/2028');
    expect(terms()).toContain('280,000.00 if paid off today');
    expect(terms()).toContain('2% of the balance as of 11/30/2026; 1% from 08/26/2027');
    expect(terms()).toContain('Per the note, section 4');
  });

  it('the sheet says who to call at the lender', () => {
    const { unmount } = sheet({ ...LOAN, loanOfficer: { name: 'Dana Reyes', phone: '+1 (916) 555-0142', email: 'dana@bank.example' } });
    const who = screen.getByRole('group', { name: 'Loan Officer' });
    expect(who.textContent).toContain('Dana Reyes');
    expect(screen.getByRole('link', { name: '+1 (916) 555-0142' }).getAttribute('href')).toBe('tel:+19165550142');
    expect(screen.getByRole('link', { name: 'dana@bank.example' }).getAttribute('href')).toContain('dana%40bank.example');
    unmount();
    sheet(LOAN);
    expect(screen.getByRole('group', { name: 'Loan Officer' }).textContent).toContain('not recorded - add it under Change Loan');
  });

  it('the sheet says not recorded, and leaves a swap to the lender', () => {
    const { unmount } = sheet(LOAN);
    expect(terms()).toContain('Not recorded - add it under Change Loan');
    unmount();
    sheet({ ...LOAN, prepayment: { ...FLAT, kind: 'swap', percent: null, ends: '' } });
    expect(terms()).toContain('Swap Breakage');
    expect(terms()).toContain('The lender quotes the amount');
    expect(terms()).not.toContain('if paid off today');
  });

  it('a line of credit shows its limit and what is left, and asks for no payment', () => {
    const line = { ...LOAN, loanType: 'line_of_credit', lineOfCredit: true, creditLimit: 1800000, balance: 222997.53, originalPrincipal: 50000, originalPrincipalEdited: false, monthlyPayment: null };
    const { unmount } = sheet(line);
    expect(terms()).toContain('Credit Limit1,800,000.00');
    expect(terms()).toContain('Left to Draw1,577,002.47');
    expect(terms()).not.toContain('Original Principal');
    expect(screen.queryByText(/Add Monthly Payment/)).toBeNull();
    unmount();
    sheet({ ...line, balance: 1900000 });
    expect(terms()).toContain('100,000.00 over the limit');
  });
});
