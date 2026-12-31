import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Render-smoke for Accounting -> Loans -> Amortization and Stress Test
// (Charmi and Neil, 10/06): a kept schedule with the schedule-vs-ledger
// compare, building one and saving it, the lender's own schedule - dropped,
// chosen or pasted, the single-loan stress table and the portfolio view.

const loan = {
  id: 'FL1', loanNo: '6870', lender: 'F&M Bank', entityCode: '15000', entityName: 'Greens Escondido, LLC.', balance: 99400,
  ratePct: 6, rateType: 'variable', maturity: '2036-10-01', monthlyPi: 5995.51, noiT12: 201600, covenantMin: 1.35, isActive: true,
};
const lender = {
  fileUrl: 'https://x.supabase.co/storage/v1/object/public/task-files/accounting/loan-schedules/FL1/bank.xlsx', fileName: 'bank.xlsx', by: 'charmi@greensglobal.com', at: '2026-10-06T10:00:00Z',
  rows: [
    { n: 1, date: '2026-09-01', payment: 1000, interest: 500, principal: 500, balloon: 0, balance: 100000 },
    { n: 2, date: '2026-10-01', payment: 1000, interest: 400, principal: 600, balloon: 0, balance: 99400 },
  ],
};

vi.mock('../../api', () => ({
  api: {
    getLoanSchedule: vi.fn(async () => ({ schedule: null, lender: null })),
    saveLoanSchedule: vi.fn(async (_id, body) => ({ schedule: null, lender: null, [body.source === 'upload' ? 'lender' : 'schedule']: { id: 'S2', loanId: 'FL1', ...body, by: 'me', at: '2026-10-06T10:00:00Z' } })),
    deleteLoanSchedule: vi.fn(async () => ({ deleted: 1 })),
    getLoanStressScenarios: vi.fn(async () => ({ scenarios: [] })),
    saveLoanStressScenario: vi.fn(async (_id, body) => ({ scenario: { id: 'X1', ...body, by: 'me', at: '' } })),
    deleteLoanStressScenario: vi.fn(async () => ({ ok: true })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({ ok: true })),
  },
}));
vi.mock('../../investor/lib/upload', () => ({ uploadToSupabase: vi.fn(async () => ({ url: '', error: null })), safeFileName: (s) => s }));

import LoanAmortization, { defaultParams, staleWords } from './LoanAmortization';
import { dialog } from '../../ui/dialog';
import LoanStress, { LoanStressPortfolio } from './LoanStress';
import { api } from '../../api';
import { uploadToSupabase } from '../../investor/lib/upload';

beforeEach(() => { vi.clearAllMocks(); });

describe('LoanAmortization', () => {
  it('shows a kept schedule and compares it with the ledger', async () => {
    api.getLoanSchedule.mockResolvedValueOnce({ schedule: null, lender });
    render(<LoanAmortization loan={loan} canEdit month="2026-10" />);
    const table = await screen.findByRole('table', { name: 'Schedule Compared With the Ledger' });
    expect(table.textContent).toContain('Owed on Oct 2026');
    expect(screen.getByText('Matches')).toBeInTheDocument();
    expect(screen.getByText('10/01/2026')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /bank.xlsx/ })).toBeInTheDocument();
  });

  // Neil, 12/30/2026: Actual/360, and every other way loan documents name.
  it('Actual/360: says what is left at maturity, Pays Off Exactly clears it, and the method is kept in words', async () => {
    render(<LoanAmortization loan={{ ...loan, balance: 1000000 }} canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /Build in Nexus/ }));
    fireEvent.change(screen.getByLabelText('Term (Months)'), { target: { value: '360' } });
    // It opens on the payment on file; the standard one is what leaves a balance.
    fireEvent.change(screen.getByLabelText('Payment Amount'), { target: { value: 'standard' } });
    fireEvent.change(screen.getByLabelText('Calculation Method'), { target: { value: 'actual/360' } });
    expect(screen.getByText(/interest over the term than 30\/360/)).toBeInTheDocument();
    expect(screen.getByText(/is still owed at maturity/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Payment Amount'), { target: { value: 'exact' } });
    expect(screen.queryByText(/is still owed at maturity/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save Schedule' }));
    await waitFor(() => expect(api.saveLoanSchedule).toHaveBeenCalled());
    expect(api.saveLoanSchedule.mock.calls[0][1].params).toMatchObject({ dayCount: 'actual/360', paymentType: 'level', paymentSizing: 'exact' });
    expect(await screen.findByText(/Actual\/360 \(365\/360 U\.S\. Rule\), Level Payment, Pays Off Exactly/)).toBeInTheDocument();
  });

  it('Interest Only asks for no amortization; the payment on the note is typed', async () => {
    render(<LoanAmortization loan={loan} canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /Build in Nexus/ }));
    fireEvent.change(screen.getByLabelText('Payment Amount'), { target: { value: 'typed' } });
    expect(screen.getByLabelText('Payment on the Note')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Payment Type'), { target: { value: 'interest' } });
    expect(screen.queryByLabelText('Amortization (Months)')).toBeNull();
    expect(screen.queryByLabelText('Payment Amount')).toBeNull();
    expect(screen.getByText('Interest-Only Payment')).toBeInTheDocument();
  });

  // The review of 12/30/2026 (Neil): what was wrong with the section, pinned.
  it('a schedule that could not be read is never shown as none kept', async () => {
    api.getLoanSchedule.mockRejectedValueOnce(new Error('Timed out'));
    render(<LoanAmortization loan={loan} canEdit />);
    expect(await screen.findByText('The schedule could not be read: Timed out.')).toBeInTheDocument();
    expect(screen.queryByText(/No amortization schedule kept/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Build in Nexus/ })).toBeNull();     // nothing to save over it with
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText(/No amortization schedule kept/)).toBeInTheDocument();
  });

  // Neil, 12/31/2026: the lender's is "used to compare or build off of" - building never replaces it.
  it('builds from what the lender\'s schedule says, beside it, and says how far apart the two are', async () => {
    const { buildSchedule } = await import('./loanMath');
    const { termsFromRows } = await import('./loanDocument');
    const rows = buildSchedule({ principal: 1000000, ratePct: 4.55, termMonths: 60, firstPaymentDate: '2026-11-01', dayCount: 'actual/360', paymentSizing: 'exact' }).rows;
    api.getLoanSchedule.mockResolvedValueOnce({ schedule: null, lender: { ...lender, rows, terms: termsFromRows(rows) } });
    render(<LoanAmortization loan={loan} canEdit asOf="2026-10-31" />);
    fireEvent.click(await screen.findByRole('button', { name: "Build From the Lender's" }));
    expect(screen.getByLabelText('Annual Rate %').value).toBe('4.55');
    expect(screen.getByLabelText('Calculation Method').value).toBe('actual/360');
    expect(screen.getByText(/is the lender's to the cent, all 60 payments/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Annual Rate %'), { target: { value: '5' } });
    expect(screen.getByText(/at most/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save Schedule' }));
    await waitFor(() => expect(api.saveLoanSchedule).toHaveBeenCalled());
    expect(api.saveLoanSchedule.mock.calls[0][1].source).toBe('build');
  });

  it('reads by payment or by year', async () => {
    api.getLoanSchedule.mockResolvedValueOnce({ schedule: null, lender });
    render(<LoanAmortization loan={loan} canEdit asOf="2026-10-31" />);
    expect(await screen.findByText('Owed on 10/31/2026')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'By Year' }));
    expect(screen.getByRole('columnheader', { name: 'Year-End Balance' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '2026' })).toBeInTheDocument();
  });

  it('a ledger balance that was not read is not compared', async () => {
    api.getLoanSchedule.mockResolvedValueOnce({ schedule: null, lender });
    render(<LoanAmortization loan={{ ...loan, balance: 0, wiring: 'unread' }} canEdit />);
    expect(await screen.findByText(/ledger balance was not read/)).toBeInTheDocument();
    expect(screen.queryByText(/The ledger is/)).toBeNull();
    expect(screen.queryByText('Matches')).toBeNull();
  });

  it('opens filled in from the loan', () => {
    const at = (over) => defaultParams({ balance: 1000000, ratePct: 6, maturity: '2031-09-13', monthlyPi: null, ...over }, '2026-11-30');
    // The month after the balance, on the maturity's day.
    expect(at()).toMatchObject({ firstPaymentDate: '2026-12-13', termMonths: 58, paymentType: 'level', paymentSizing: 'standard', amortMonths: 360 });
    expect(at({ monthlyPi: 7164.31 })).toMatchObject({ paymentSizing: 'typed', paymentAmount: 7164.31, amortMonths: 240 });
    expect(at({ monthlyPi: 5095.89 })).toMatchObject({ paymentType: 'interest' });      // a 31-day month of interest
    expect(defaultParams({ balance: 1, ratePct: 6, maturity: '2031-01-31' }, '2027-01-31').firstPaymentDate).toBe('2027-02-28');
  });

  it('says when a built schedule no longer matches the loan', () => {
    const sched = { source: 'build', params: { ratePct: 6, termMonths: 60, firstPaymentDate: '2027-01-01' } };
    expect(staleWords(sched, { ratePct: 6, maturity: '2031-12-01' })).toEqual([]);
    expect(staleWords(sched, { ratePct: 6.5, maturity: '2032-06-01' })).toEqual(["The loan's rate is now 6.5%; this schedule was built at 6%.", 'The loan matures 06/01/2032; this schedule runs to 12/01/2031.']);
    expect(staleWords(null, { ratePct: 9 })).toEqual([]);
  });

  it('builds a schedule and saves it', async () => {
    render(<LoanAmortization loan={loan} canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /Build in Nexus/ }));
    expect(screen.getByText('Monthly Payment')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save Schedule' }));
    await waitFor(() => expect(api.saveLoanSchedule).toHaveBeenCalled());
    const [, body] = api.saveLoanSchedule.mock.calls[0];
    expect(body.source).toBe('build');
    expect(body.rows.length).toBeGreaterThan(0);
    expect(body.params.ratePct).toBe(6);
  });

  const CELLS = 'Due Date\tPayment\tInterest\tPrincipal\tBalance\n11/01/2026\t1,000.00\t400.00\t600.00\t99,400.00\n12/01/2026\t1,000.00\t397.00\t603.00\t98,797.00';
  const drop = (el, file) => { const dataTransfer = { types: ['Files'], files: [file] }; fireEvent.dragEnter(el, { dataTransfer }); fireEvent.dragOver(el, { dataTransfer }); fireEvent.drop(el, { dataTransfer }); };

  it('reads cells pasted from Excel, maps the columns, and goes on to build from them', async () => {
    render(<LoanAmortization loan={loan} canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /Upload Lender's Schedule/ }));
    fireEvent.paste(screen.getByText("Upload Lender's Schedule"), { clipboardData: { items: [], getData: () => CELLS } });
    expect(await screen.findByText(/2 payments read/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save and Build in Nexus' }));
    await waitFor(() => expect(api.saveLoanSchedule).toHaveBeenCalled());
    expect(api.saveLoanSchedule.mock.calls[0][1]).toMatchObject({ source: 'upload', fileName: 'Pasted from Excel' });
    expect(api.saveLoanSchedule.mock.calls[0][1].rows[1]).toMatchObject({ date: '2026-12-01', balance: 98797 });
    expect(await screen.findByLabelText('Calculation Method')).toBeInTheDocument();
  });

  it('takes a file dropped anywhere on it: Excel is read, and offers to build from it', async () => {
    const { container } = render(<LoanAmortization loan={loan} canEdit />);
    await screen.findByText(/Drop the lender's PDF or Excel file/);
    const csv = CELLS.replaceAll(',', '').replaceAll('\t', ',');
    const file = new File([csv], 'schedule.csv', { type: 'text/csv' });
    file.arrayBuffer = async () => new TextEncoder().encode(csv).buffer;      // jsdom's File has none
    drop(container.firstChild, file);
    expect(await screen.findByText(/2 payments read/, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByText('schedule.csv')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save and Build in Nexus' }).className).toContain('primary-btn');
  });

  it('a picture or a scan is kept with the loan though nothing can be read from it, never saved without its file', async () => {
    render(<LoanAmortization loan={loan} canEdit file={new File(['x'], 'schedule.png', { type: 'image/png' })} />);
    expect(await screen.findByText(/its payments cannot be read. It can still be kept with the loan/)).toBeInTheDocument();
    uploadToSupabase.mockResolvedValueOnce({ url: '', error: 'no room' });
    fireEvent.click(screen.getByRole('button', { name: 'Keep the Document' }));
    expect(await screen.findByText('The file could not be stored: no room.')).toBeInTheDocument();
    expect(api.saveLoanSchedule).not.toHaveBeenCalled();
    uploadToSupabase.mockResolvedValueOnce({ url: 'https://x/files/view?u=1', error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Keep the Document' }));
    await waitFor(() => expect(api.saveLoanSchedule).toHaveBeenCalled());
    expect(api.saveLoanSchedule.mock.calls[0][1]).toMatchObject({ source: 'upload', rows: [], fileName: 'schedule.png', fileUrl: 'https://x/files/view?u=1' });
    expect(await screen.findByText(/kept as a document, no payments read from it/)).toBeInTheDocument();
  });

  it('refuses a file it cannot keep, and a viewer drops nothing', async () => {
    const { container, unmount } = render(<LoanAmortization loan={loan} canEdit />);
    await screen.findByText(/Drop the lender's PDF/);
    drop(container.firstChild, new File(['x'], 'loan.exe'));
    expect((await screen.findByRole('alert')).textContent).toContain('is not a PDF, Word, Excel or CSV file, or a picture');
    unmount();
    const viewer = render(<LoanAmortization loan={loan} />);
    await screen.findByText(/No amortization schedule kept/);
    drop(viewer.container.firstChild, new File(['x'], 'a.pdf'));
    expect(screen.queryByText("Upload Lender's Schedule")).toBeNull();
  });

  it('a viewer cannot build or upload', async () => {
    render(<LoanAmortization loan={loan} />);
    expect(await screen.findByText(/No amortization schedule kept/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Build in Nexus/ })).toBeNull();
  });
});

describe('LoanStress', () => {
  it('shows the shocks side by side with the covenant result', async () => {
    render(<LoanStress loan={loan} canEdit />);
    expect(screen.getByText('Today')).toBeInTheDocument();
    expect(screen.getAllByText('+200 bps').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Pass').length).toBeGreaterThan(0);
    expect(screen.getByText(/Break-Even Rate/)).toBeInTheDocument();
    await waitFor(() => expect(api.getLoanStressScenarios).toHaveBeenCalledWith('FL1'));
    fireEvent.click(screen.getByRole('button', { name: /Save Scenario/ }));
    await waitFor(() => expect(api.saveLoanStressScenario).toHaveBeenCalled());
    expect(api.saveLoanStressScenario.mock.calls[0][1].params.shockBps).toBe(200);
  });

  it('asks for the NOI when none is on file', () => {
    render(<LoanStress loan={{ ...loan, noiT12: null }} />);
    expect(screen.getByText(/Enter the NOI/)).toBeInTheDocument();
  });

  it('stresses the portfolio entity by entity', () => {
    const loans = [loan, { ...loan, id: 'FL2', lender: 'Chase', entityCode: '56000', entityName: 'MCD Services, Inc.', balance: 400000, noiT12: 36000, monthlyPi: null }];
    render(<LoanStressPortfolio loans={loans} />);
    expect(screen.getByText('MCD Services, Inc.')).toBeInTheDocument();
    expect(screen.getAllByText('Below Covenant').length).toBeGreaterThan(0);
  });
});
