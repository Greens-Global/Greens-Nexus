// Draws on a job's budget (Neil, 11/28/2026 - the development money plan):
// the Draws section on the Money tab (where the budget stands in one
// sentence, one row per draw, starting the next one) and the draw sheet
// (This Draw is the only thing typed, and only on a draft; Submit, Mark
// Funded, Void held). The rules live on the server
// (backend/test_construction_draws.py). Every figure is made up for the test.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {
  getJobDraws: vi.fn(), startJobDraw: vi.fn(async () => ({ ok: true, id: 'd3', number: 3 })), getDraw: vi.fn(),
  updateDraw: vi.fn(async () => ({ ok: true })), proposeDraw: vi.fn(async () => ({ ok: true })), setDrawStatus: vi.fn(async () => ({ ok: true })),
} }));
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true), alert: vi.fn() } }));
// DateField as a plain box, so a test can type a day.
vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../../components/accounting/reportModel', () => ({ downloadCsv: vi.fn() }));

const { api } = await import('../../api');
const { downloadCsv } = await import('../../components/accounting/reportModel');
const { default: Draws } = await import('./Draws');
const { default: DrawSheet } = await import('./DrawSheet');
const { drawnWords, drawState, drawCsvRows, changedLines } = await import('../lib/draws');

const project = { id: 'j1', name: 'Sample Build' };
const LIST = {
  allowed: true, canEdit: true, hasBudget: true, hasDraft: false, budget: 75000, today: '2026-11-28', drawn: 64000, funded: 40000, left: 11000,
  draws: [
    { id: 'd2', number: 2, throughOn: '2026-11-20', status: 'submitted', amount: 24000, lender: 'F&M Bank', submittedAt: '2026-11-21T17:00:00Z', fundedOn: '', fundedAmount: null },
    { id: 'd1', number: 1, throughOn: '2026-10-31', status: 'funded', amount: 40000, lender: 'F&M Bank', submittedAt: '2026-11-01T17:00:00Z', fundedOn: '2026-11-05', fundedAmount: 40000 },
  ],
};
const ROWS = [
  { lineId: 'a', code: '02-100', label: 'Sitework', budget: 50000, previous: 28000, amount: 24000, toDate: 52000, left: -2000, over: 2000, actual: 52000 },
  { lineId: 'b', code: '03-300', label: 'Concrete', budget: 20000, previous: 12000, amount: 0, toDate: 12000, left: 8000, over: 0, actual: 12000 },
  { lineId: 'c', code: '', label: 'Contingency', budget: 5000, previous: 0, amount: 0, toDate: 0, left: 5000, over: 0, actual: null },
];
const draw = (over = {}) => ({
  id: 'd2', number: 2, jobId: 'j1', jobName: 'Sample Build', throughOn: '2026-11-20', status: 'draft', amount: 24000, lender: 'F&M Bank', notes: '',
  submittedAt: '', fundedOn: '', fundedAmount: null, canEdit: true, booksRead: true, mapped: true, waiversMissing: [], rows: ROWS,
  totals: { budget: 75000, previous: 40000, amount: 24000, toDate: 64000, left: 11000, over: 1 }, ...over,
});

beforeEach(() => { vi.clearAllMocks(); api.getJobDraws.mockResolvedValue(LIST); api.getDraw.mockResolvedValue(draw()); });

describe('the words', () => {
  it('say where the budget stands and what state a draw is in', () => {
    expect(drawnWords(LIST)).toBe('$64,000.00 drawn of a $75,000.00 budget - $40,000.00 funded - $11,000.00 left to draw.');
    expect(drawnWords({ budget: 100, drawn: 130, funded: 0, left: -30 })).toBe('$130.00 drawn of a $100.00 budget - $30.00 drawn past the budget.');
    expect(drawnWords({ budget: 0 })).toBe('');
    expect(drawState(LIST.draws[1])).toBe('Funded $40,000.00 on 11/05/2026');
    expect(drawState(LIST.draws[0])).toMatch(/^Submitted 11\/2\d\/2026$/);
    expect(drawState({ status: 'draft' })).toBe('Draft');
  });

  it('send only the lines whose amount was changed, and export the draw as rows', () => {
    expect(changedLines(ROWS, { a: '22000', b: '0', c: '' })).toEqual([{ lineId: 'a', amount: 22000 }]);
    expect(changedLines(ROWS, {})).toEqual([]);
    const csv = drawCsvRows(draw());
    expect(csv[0]).toEqual(['Cost Code', 'Line', 'Budget', 'Previously Drawn', 'This Draw', 'Drawn to Date', 'Left to Draw']);
    expect(csv[1]).toEqual(['02-100', 'Sitework', '50000.00', '28000.00', '24000.00', '52000.00', '-2000.00']);
    expect(csv[csv.length - 1]).toEqual(['', 'Total', '75000.00', '40000.00', '24000.00', '64000.00', '11000.00']);
  });
});

describe('the Draws section', () => {
  it('says where the budget stands, lists each draw in words, and starts the next one', async () => {
    const onChanged = vi.fn();
    render(<Draws project={project} onChanged={onChanged} />);
    expect(await screen.findByText('$64,000.00 drawn of a $75,000.00 budget - $40,000.00 funded - $11,000.00 left to draw.')).toBeTruthy();
    const rows = screen.getAllByRole('listitem').map((r) => r.textContent);
    expect(rows[1]).toBe('Draw 1Through 10/31/2026 - Funded $40,000.00 on 11/05/2026 - F&M Bank$40,000.00');
    expect(rows[0]).toMatch(/^Draw 2Through 11\/20\/2026 - Submitted 11\/2\d\/2026 - F&M Bank\$24,000\.00$/);
    fireEvent.click(screen.getByRole('button', { name: 'Start a Draw' }));
    expect(screen.getByLabelText('Cost Through').value).toBe('2026-11-28');      // today, to start
    fireEvent.change(screen.getByLabelText('Cost Through'), { target: { value: '2026-11-25' } });
    fireEvent.change(screen.getByLabelText('Asked Of'), { target: { value: ' F&M Bank ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start the Draw' }));
    await waitFor(() => expect(api.startJobDraw).toHaveBeenCalledWith('j1', { through_on: '2026-11-25', lender: 'F&M Bank' }));
    await waitFor(() => expect(api.getDraw).toHaveBeenCalledWith('d3'));         // the new draw opens
    expect(onChanged).toHaveBeenCalled();
  });

  it('shows nothing without budget lines, holds Start while a draft is open, and gives a viewer no button', async () => {
    api.getJobDraws.mockResolvedValueOnce({ allowed: true, canEdit: true, hasBudget: false, draws: [] });
    const none = render(<Draws project={project} />);
    await waitFor(() => expect(api.getJobDraws).toHaveBeenCalled());
    await waitFor(() => expect(none.container.querySelector('[data-money-draws]')).toBeNull());
    expect(none.container.textContent).toBe('');
    none.unmount();
    api.getJobDraws.mockResolvedValueOnce({ ...LIST, hasDraft: true });
    const held = render(<Draws project={project} />);
    expect((await screen.findByRole('button', { name: 'Start a Draw' })).disabled).toBe(true);
    held.unmount();
    api.getJobDraws.mockResolvedValueOnce({ ...LIST, canEdit: false, draws: [] });
    render(<Draws project={project} />);
    expect(await screen.findByText(/No draw yet\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start a Draw' })).toBeNull();
  });
});

describe('the draw sheet', () => {
  it('lets a draft line be changed, works the row out as it is typed, and saves only that line', async () => {
    const onChanged = vi.fn();
    render(<DrawSheet drawId="d2" onClose={() => {}} onChanged={onChanged} />);
    const table = await screen.findByRole('table', { name: 'Draw lines' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Line', 'Budget', 'Previously Drawn', 'This Draw', 'Drawn to Date', 'Left to Draw', 'Posted Cost']);
    const cellsOf = (key) => [...table.querySelector(`[data-draw-line="${key}"]`).cells].map((c) => c.textContent || c.querySelector('input')?.value);
    expect(cellsOf('02-100')).toEqual(['02-100Sitework', '50,000.00', '28,000.00', '24000', '52,000.00', 'Over by $2,000.00', '52,000.00']);
    expect(cellsOf('Contingency').slice(4)).toEqual(['-', '5,000.00', '-']);
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    // The lender holds 4,000 back: the row and the total follow as it is typed.
    fireEvent.change(screen.getByLabelText('This Draw for Sitework'), { target: { value: '20000' } });
    expect(cellsOf('02-100').slice(4, 6)).toEqual(['48,000.00', '2,000.00']);
    expect(table.querySelector('[data-draw-total]').textContent).toBe('20,000.00');
    expect(screen.getByRole('button', { name: 'Submit' }).disabled).toBe(true);    // save the lines first
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateDraw).toHaveBeenCalledWith('d2', { lines: [{ lineId: 'a', amount: 20000 }] }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(api.setDrawStatus).toHaveBeenCalledWith('d2', { action: 'submit' }));
    // The sheet stays busy until Submit's check has been seen; a press before then does nothing.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Propose From the Books' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Propose From the Books' }));
    await waitFor(() => expect(api.proposeDraw).toHaveBeenCalledWith('d2'));
    fireEvent.click(screen.getByRole('button', { name: 'Export as CSV' }));
    expect(downloadCsv).toHaveBeenCalledWith('Draw 2 - Sample Build.csv', expect.any(Array));
    expect(screen.getByRole('button', { name: 'Void Draw 2, press and hold' })).toBeTruthy();
  });

  it('a submitted draw is read only, names missing lien waivers, and is marked funded with the day and the amount', async () => {
    api.getDraw.mockResolvedValue(draw({ status: 'submitted', submittedAt: '2026-11-21T17:00:00Z',
      waiversMissing: [{ vendorId: 'V-100', vendorName: 'Acme Grading', billed: 30000 }] }));
    render(<DrawSheet drawId="d2" onClose={() => {}} onChanged={() => {}} />);
    const table = await screen.findByRole('table', { name: 'Draw lines' });
    expect(within(table).queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(document.querySelector('[data-draw-waivers]').textContent).toBe('1 vendor has billed with no lien waiver on file: Acme Grading ($30,000.00). A lender asks for them with the draw.');
    expect(screen.getByRole('button', { name: 'Mark Funded' }).disabled).toBe(true);   // no day yet
    fireEvent.change(screen.getByLabelText('Funded On'), { target: { value: '2026-11-25' } });
    fireEvent.change(screen.getByLabelText('Amount Funded'), { target: { value: '23000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark Funded' }));
    await waitFor(() => expect(api.setDrawStatus).toHaveBeenCalledWith('d2', { action: 'fund', funded_on: '2026-11-25', funded_amount: 23000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    await waitFor(() => expect(api.setDrawStatus).toHaveBeenCalledWith('d2', { action: 'reopen' }));
  });

  it('a funded draw keeps the lender\'s answer; a viewer changes nothing; unread books are said', async () => {
    api.getDraw.mockResolvedValue(draw({ status: 'funded', fundedOn: '2026-11-25', fundedAmount: 23000 }));
    const funded = render(<DrawSheet drawId="d2" onClose={() => {}} onChanged={() => {}} />);
    expect((await screen.findByText(/Funded \$23,000\.00 on 11\/25\/2026/)).textContent).toContain('asked of F&M Bank');
    expect(screen.getByRole('button', { name: 'Take the Funding Off' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Void Draw/ })).toBeNull();             // a funded draw is kept
    funded.unmount();
    api.getDraw.mockResolvedValue(draw({ canEdit: false, booksRead: false, mapped: false }));
    render(<DrawSheet drawId="d2" onClose={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText(/This job is not mapped to the books, so nothing could be proposed\./)).toBeTruthy();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Export as CSV' })).toBeTruthy();
  });
});
