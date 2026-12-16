import { onTestFinished, describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// MRE > Exceptions and the note on a month, on the screen (Neil, 12/02/2026):
// "an exceptions report and review ... which would eventually create a task
// directly", "a notes option when you click on the monthly payment ...
// summarized on the exceptions report".

const NOW = new Date('2026-12-02T20:00:00Z');       // 12/02/2026 from California to India
const key = (i) => `2026-${String(i + 1).padStart(2, '0')}`;
const line = (over = {}) => ({
  id: 'ONE', entityCode: '15000', entityName: 'Greens Escondido, LLC.', vendorId: 'V-SPEC', vendorName: 'Spectrum', expenseAccounts: ['62100'],
  category: 'utilities', frequency: 'monthly', frequencyMonths: 0, expectedAmount: 100, variancePct: 5, startDate: '2026-01-01', endDate: '', status: 'active', notes: '', source: 'manual',
  egnyteFolder: '', egnyteUrl: null, possiblyEnded: null, ...over,
});
const monthly = (l, cells) => {
  const months = cells.map((c, i) => {
    if (typeof c === 'string') return { month: key(i), due: true, expected: l.expectedAmount, paid: 0, status: c };
    const tol = Math.max(0.01, l.expectedAmount * (l.variancePct || 0) / 100);
    return { month: key(i), due: true, expected: l.expectedAmount, paid: c, status: Math.abs(c - l.expectedAmount) <= tol ? 'paid' : c > l.expectedAmount ? 'over' : 'short' };
  });
  return { line: l, months, paidTotal: months.reduce((s, c) => s + c.paid, 0), expectedYear: l.expectedAmount * 12, expectedToDate: l.expectedAmount * 11, paidToDate: 0, balance: 0,
    monthsMissed: months.filter((c) => c.status === 'missed').length, unread: false, vendorInactive: false };
};
const UP = 'upcoming';
const rows = () => [
  // One month over: a one-off.
  monthly(line(), [100, 100, 100, 100, 150, 100, 100, 100, 100, 100, 100, UP]),
  // Varies more than its 5%: the line's own setting is out of date.
  monthly(line({ id: 'FIX', vendorId: 'V-GAS', vendorName: 'So Cal Gas' }), [100, 112, 88, 115, 100, 118, 84, 110, 90, 100, 100, UP]),
  // November reads Missed on 12/02: the books may still be open.
  monthly(line({ id: 'WAIT', vendorId: 'V-WM', vendorName: 'Waste Management' }), [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 'missed', UP]),
];
let grid;
let notes;

vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
// New Task's one door, stood in for: what it was opened with, and a Create that hands a task back.
vi.mock('../../forms/entryMounts', () => ({
  TaskComposer: ({ defaults, onCreated, onClose }) => (
    <div role="dialog" aria-label="New Task">
      <span data-testid="task-title">{defaults.title}</span>
      <span data-testid="task-due">{defaults.dueOn}</span>
      <span data-testid="task-people">{(defaults.assigneeIds || []).join(',')}</span>
      <button type="button" onClick={() => { onCreated({ id: 't9', code: 'TSK-9' }); onClose(); }}>Create</button>
    </div>
  ),
}));
vi.mock('./reportModel', async (importOriginal) => ({ ...(await importOriginal()), downloadBlob: vi.fn() }));
vi.mock('../../api', () => ({
  withFreshReads: (fn) => fn(),
  api: {
    getMreGrid: vi.fn(async () => grid),
    getMreGridRows: vi.fn(async () => ({ rows: [] })),
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Greens Escondido, LLC.' }] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    searchAccountingLedger: vi.fn(async () => ({ rows: [] })),
    getMreMonths: vi.fn(async () => ({ year: 2026, months: notes })),
    saveMreMonthNote: vi.fn(async (id, body) => ({ lineId: id, asked: body.months,
      months: body.note || body.reason ? body.months.map((m) => ({ lineId: id, month: m, note: body.note, reason: body.reason, noteBy: 'Charmi Patel', noteAt: '2026-12-02T20:00:00+00:00', reviewedAt: null, reviewedPaid: null, task: null })) : [] })),
    reviewMreMonths: vi.fn(async (id, months, reviewed) => ({ lineId: id, asked: months.map((m) => m.month),
      months: reviewed ? months.map((m) => ({ lineId: id, month: m.month, note: '', reason: '', reviewedBy: 'Charmi Patel', reviewedAt: '2026-12-02T20:00:00+00:00', reviewedPaid: m.paid, task: null })) : [] })),
    setMreMonthTask: vi.fn(async (id, months, taskId) => ({ lineId: id, asked: months,
      months: months.map((m) => ({ lineId: id, month: m, note: '', reason: '', reviewedAt: null, reviewedPaid: null, taskId, task: { id: taskId, code: 'TSK-9', done: false, dueOn: '2026-12-09' } })) })),
    getMreAssignees: vi.fn(async () => ({ emails: ['accountant@greensglobal.com'] })),
    fixMreLine: vi.fn(async (id, body) => ({ ...grid.rows.find((r) => r.line.id === id).line, ...body })),
  },
}));

import MreTab from './MreTab';
import { clearNoteDrafts } from './MreExceptions';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  resetAccountingPrefs();
  clearNoteDrafts();
  try { localStorage.clear(); } catch { /* private mode */ }
  grid = { year: 2026, asOf: '2026-12-02', rows: rows(), totals: Array.from({ length: 12 }, (_v, i) => ({ month: key(i), expected: 0, paid: 0 })), summary: { lines: 3, expectedToDate: 0, paidToDate: 0, balance: 0, missed: 1 } };
  notes = [];
});
afterEach(() => { vi.useRealTimers(); });
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

const cellOf = (id, i) => document.querySelector(`[data-row-id="${id}"]`).querySelectorAll('td.mre-m')[i];
const openExceptions = async () => {
  await screen.findAllByText('Spectrum');
  fireEvent.click(screen.getByRole('button', { name: /^Exceptions:/ }));
  return screen.findByRole('dialog', { name: 'Exceptions' });
};
const entryOf = (panel, id) => panel.querySelector(`[data-exception="${id}"]`);

describe('MRE, 12/02/2026: Exceptions', () => {
  it('the button counts the months that need a person; the sheet sorts them by what to do', async () => {
    render(<MreTab canEdit />);
    await screen.findAllByText('Spectrum');
    expect(screen.getByTestId('exceptions-count').textContent).toBe('1 To Review');
    const panel = await openExceptions();
    expect(within(panel).getByTestId('exceptions-sentence').textContent).toBe('1 month to review on 1 line - 1 line to fix - 1 waiting on the books.');
    const fix = within(panel).getByRole('region', { name: 'Fix The Line' });
    expect(within(fix).getByText('So Cal Gas')).toBeTruthy();
    expect(within(fix).getByText('Allow 20% instead of 5%: 7 of 7 months would read Paid.')).toBeTruthy();
    const look = within(panel).getByRole('region', { name: 'Needs A Look' });
    expect(within(look).getByText('May 2026 over by 50.00 (150.00 against 100.00)')).toBeTruthy();
    const wait = within(panel).getByRole('region', { name: 'Waiting On The Books' });
    expect(within(wait).getByText('Waste Management')).toBeTruthy();
    expect(within(wait).getByText('Nov 2026 just ended and the books may still be open. These count from the 15th.')).toBeTruthy();
  });

  it('follows the 11/17 design rule: plain rows, no box, bar or pill, no uppercase eyebrow', async () => {
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    panel.querySelectorAll('[data-exception]').forEach((li) => {
      expect(li.style.borderLeft).toBe('');
      expect(li.style.background).toBe('');
      expect(li.style.borderRadius).toBe('');
      expect(li.style.borderTop).toContain('1px');            // a hairline between rows, nothing else
    });
    panel.querySelectorAll('section, h4, p, span').forEach((el) => expect(el.style.textTransform).toBe(''));
  });

  it('a suggested fix changes the line only when its button is pressed', async () => {
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    expect(api.fixMreLine).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole('button', { name: 'Allow 20% for So Cal Gas' }));
    await waitFor(() => expect(api.fixMreLine).toHaveBeenCalledWith('FIX', { variancePct: 20 }));
    expect(await within(panel).findByRole('status')).toHaveProperty('textContent', 'So Cal Gas: the line is updated. Its months are read again.');
    await waitFor(() => expect(api.getMreGridRows).toHaveBeenCalledWith(2026, ['FIX']));
  });

  it('a note from the sheet is saved on the months ticked and summarized on top', async () => {
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    fireEvent.click(within(entryOf(panel, 'ONE')).getByRole('button', { name: 'Add Note' }));
    const box = within(panel).getByLabelText('Note');
    fireEvent.change(box, { target: { value: 'Modem replaced' } });
    fireEvent.change(within(panel).getByLabelText('Reason (Optional)'), { target: { value: 'one_time' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Save Note' }));
    await waitFor(() => expect(api.saveMreMonthNote).toHaveBeenCalledWith('ONE', { months: ['2026-05'], note: 'Modem replaced', reason: 'one_time' }));
    const says = await within(panel).findByRole('region', { name: 'What The Notes Say' });
    expect(within(says).getByText('One-Time Charge: 1 month on 1 line, 50.00 over.')).toBeTruthy();
    expect(says.textContent).toContain('Spectrum, May 2026: Modem replaced');
    // The month still needs a person until it is marked reviewed: a note is a fact, not a state.
    expect(screen.getByTestId('exceptions-count').textContent).toBe('1 To Review');
    // And the grid carries the note: a folded corner on the month, its words in
    // the cell's label and its hover card (12/03/2026), not repeated in the tooltip.
    const may = cellOf('ONE', 4);
    expect(within(may).getByTestId('note-mark')).toBeTruthy();
    expect(within(may).queryByTestId('note-hint')).toBeNull();
    expect(may.getAttribute('aria-label')).toMatch(/ Note: One-Time Charge: Modem replaced$/);
    expect(may.getAttribute('title')).not.toMatch(/Modem replaced/);
  });

  it('Mark Reviewed sends the figure that was seen; the month leaves the count and can come back', async () => {
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    fireEvent.click(within(entryOf(panel, 'ONE')).getByRole('button', { name: 'Mark Reviewed' }));
    await waitFor(() => expect(api.reviewMreMonths).toHaveBeenCalledWith('ONE', [{ month: '2026-05', paid: 150 }], true));
    await waitFor(() => expect(screen.getByTestId('exceptions-count').textContent).toBe('1 To Fix'));
    expect(within(panel).queryByRole('region', { name: 'Needs A Look' })).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: /Show Reviewed - 1 month/ }));
    expect(within(panel).getByText(/Reviewed by Charmi Patel, 12\/02\/2026/)).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Back To Review' }));
    await waitFor(() => expect(api.reviewMreMonths).toHaveBeenLastCalledWith('ONE', [{ month: '2026-05', paid: 150 }], false));
    await waitFor(() => expect(screen.getByTestId('exceptions-count').textContent).toBe('1 To Review'));
  });

  it('a month reviewed at another figure is back on the list', async () => {
    notes = [{ lineId: 'ONE', month: '2026-05', note: '', reason: '', reviewedBy: 'Charmi Patel', reviewedAt: '2026-11-20T18:00:00+00:00', reviewedPaid: 120, task: null }];
    render(<MreTab canEdit />);
    await screen.findAllByText('Spectrum');
    await waitFor(() => expect(api.getMreMonths).toHaveBeenCalled());
    expect(screen.getByTestId('exceptions-count').textContent).toBe('1 To Review');
  });

  it('Create Task opens New Task filled in, and the task is kept on the month', async () => {
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    fireEvent.click(within(entryOf(panel, 'ONE')).getByRole('button', { name: 'Create Task' }));
    const form = await screen.findByRole('dialog', { name: 'New Task' });
    expect(api.getMreAssignees).toHaveBeenCalledWith('ONE');
    expect(within(form).getByTestId('task-title').textContent).toBe('Expense Roll: Spectrum - Over May 2026');
    expect(within(form).getByTestId('task-due').textContent).toBe('2026-12-09');
    expect(within(form).getByTestId('task-people').textContent).toBe('accountant@greensglobal.com');
    fireEvent.click(within(form).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.setMreMonthTask).toHaveBeenCalledWith('ONE', ['2026-05'], 't9'));
    expect(await within(panel).findByText('Task open, due 12/09/2026')).toBeTruthy();
    // One task on the month is enough: the button steps aside while it is open.
    expect(within(entryOf(panel, 'ONE')).queryByRole('button', { name: 'Create Task' })).toBeNull();
  });

  it('one note and one task on every month of a line are said once, not under each month', async () => {
    grid.rows[0] = monthly(line(), [100, 100, 100, 100, 150, 100, 160, 100, 100, 100, 100, UP]);
    const n = (m) => ({ lineId: 'ONE', month: key(m), note: 'Extra service call', reason: 'one_time', noteBy: 'Charmi Patel', noteAt: '2026-12-01T18:00:00+00:00', reviewedAt: null, reviewedPaid: null,
      taskId: 't1', task: { id: 't1', code: 'TSK-1', done: false, dueOn: '2026-12-09' } });
    notes = [n(4), n(6)];
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    await within(panel).findByRole('region', { name: 'What The Notes Say' });
    const row = entryOf(within(panel).getByRole('region', { name: 'Needs A Look' }), 'ONE');
    expect(within(row).getAllByText('Extra service call')).toHaveLength(1);
    expect(within(row).getAllByText('Task open, due 12/09/2026')).toHaveLength(1);
    expect(within(row).getByText('May 2026 over by 50.00 (150.00 against 100.00)')).toBeTruthy();
    expect(within(row).getByText('Jul 2026 over by 60.00 (160.00 against 100.00)')).toBeTruthy();
  });

  it('Export to Excel hands over a workbook of the list as it stands', async () => {
    const { downloadBlob } = await import('./reportModel');
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    fireEvent.click(within(panel).getByRole('button', { name: /Export to Excel/ }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalled(), { timeout: 15000 });
    const [name, file] = downloadBlob.mock.calls[0];
    expect(name).toMatch(/Exceptions.*\.xlsx$/i);
    expect(file.size).toBeGreaterThan(1000);
    expect(within(panel).queryByRole('alert')).toBeNull();
  }, 20000);

  it('someone who can only read sees the list and no buttons that change anything', async () => {
    render(<MreTab />);
    const panel = await openExceptions();
    expect(within(panel).getByText('So Cal Gas')).toBeTruthy();
    ['Add Note', 'Create Task', 'Mark Reviewed', 'Edit Line', 'Allow 20% for So Cal Gas'].forEach((name) => expect(within(panel).queryByRole('button', { name })).toBeNull());
  });

  it('notes that could not be read are said, never shown as none', async () => {
    api.getMreMonths.mockRejectedValueOnce(new Error('offline'));
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    await waitFor(() => expect(panel.textContent).toMatch(/notes/i));
    expect(within(panel).getAllByRole('status').some((s) => /note/i.test(s.textContent))).toBe(true);
  });
});

describe('MRE, 12/02/2026: the note on a month', () => {
  it('every month opens - a posted one on its ledger lines, an empty one too - with the note above', async () => {
    render(<MreTab canEdit />);
    await screen.findAllByText('Spectrum');
    // Nothing posted in November for Waste Management: it still opens.
    fireEvent.click(within(cellOf('WAIT', 10)).getByRole('button', { name: 'Open Nov 2026' }));
    let panel = await screen.findByRole('dialog', { name: 'Waste Management, Nov 2026' });
    expect(within(panel).getByTestId('month-note')).toBeTruthy();
    expect(within(panel).queryByRole('button', { name: /Exceptions$/ })).toBeNull();      // it was opened from the table
    fireEvent.click(within(cellOf('ONE', 4)).getByRole('button', { name: 'Ledger lines for May 2026' }));
    panel = await screen.findByRole('dialog', { name: 'Spectrum, May 2026' });
    const note = within(panel).getByTestId('month-note');
    expect(note.textContent).toContain('May 2026 - Over');
    fireEvent.change(within(note).getByLabelText('Note'), { target: { value: 'Extra service call' } });
    fireEvent.click(within(note).getByRole('button', { name: 'Save Note' }));
    await waitFor(() => expect(api.saveMreMonthNote).toHaveBeenCalledWith('ONE', { months: ['2026-05'], note: 'Extra service call', reason: '' }));
    await waitFor(() => expect(within(cellOf('ONE', 4)).getByTestId('note-mark')).toBeTruthy());
    expect(await within(panel).findByText(/Note by Charmi Patel, 12\/02\/2026/)).toBeTruthy();
  });

  it('12/03/2026: an editor\'s empty month says it takes a note; a noted month shows its note on hover', async () => {
    const saved = [{ lineId: 'ONE', month: '2026-05', reason: 'usage', note: 'Heat wave', noteBy: 'Charmi Patel', noteAt: '2026-06-10T17:00:00Z', reviewedBy: '', reviewedAt: '', reviewedPaid: null, taskId: '', task: null }];
    api.getMreMonths.mockImplementation(async () => ({ year: 2026, months: saved }));
    onTestFinished(() => api.getMreMonths.mockImplementation(async () => ({ year: 2026, months: notes })));
    render(<MreTab canEdit />);
    await screen.findAllByText('Spectrum');
    const jan = cellOf('ONE', 0);
    expect(within(jan).getByTestId('note-hint')).toBeTruthy();
    expect(jan.getAttribute('title')).toMatch(/Click to add a note\.$/);
    const may = await waitFor(() => { const c = cellOf('ONE', 4); expect(within(c).getByTestId('note-mark')).toBeTruthy(); return c; });
    fireEvent.mouseEnter(may);
    const card = await screen.findByRole('tooltip', { name: 'Note on May 2026' });
    expect(card.textContent).toContain('Usage');
    expect(card.textContent).toContain('Heat wave');
    expect(card.textContent).toContain('Charmi Patel, 06/10/2026');
    expect(card.textContent).toContain('Click the amount to change it.');
  });

  it('12/03/2026: a reader sees the note but no add-a-note hint', async () => {
    render(<MreTab />);
    await screen.findAllByText('Spectrum');
    expect(within(cellOf('ONE', 0)).queryByTestId('note-hint')).toBeNull();
    expect(cellOf('ONE', 0).getAttribute('title') || '').not.toMatch(/add a note/);
  });

  it('one note can go on the line\'s other open months', async () => {
    grid.rows[0] = monthly(line(), [100, 100, 100, 100, 150, 100, 160, 100, 100, 100, 100, UP]);
    render(<MreTab canEdit />);
    await screen.findAllByText('Spectrum');
    fireEvent.click(within(cellOf('ONE', 4)).getByRole('button', { name: 'Ledger lines for May 2026' }));
    const note = within(await screen.findByRole('dialog', { name: 'Spectrum, May 2026' })).getByTestId('month-note');
    fireEvent.change(within(note).getByLabelText('Note'), { target: { value: 'Extra service call' } });
    fireEvent.click(within(note).getByLabelText('Also Jul 2026 - Over'));
    fireEvent.click(within(note).getByRole('button', { name: 'Save Note' }));
    await waitFor(() => expect(api.saveMreMonthNote).toHaveBeenCalledWith('ONE', { months: ['2026-05', '2026-07'], note: 'Extra service call', reason: '' }));
  });

  it('opened from Exceptions, the month has a way back to the list', async () => {
    render(<MreTab canEdit />);
    const panel = await openExceptions();
    fireEvent.click(within(panel).getByRole('button', { name: 'Open May 2026 of Spectrum: Over' }));
    const month = await screen.findByRole('dialog', { name: 'Spectrum, May 2026' });
    expect(screen.queryByRole('dialog', { name: 'Exceptions' })).toBeNull();
    fireEvent.click(within(month).getByRole('button', { name: /Exceptions$/ }));
    expect(await screen.findByRole('dialog', { name: 'Exceptions' })).toBeTruthy();
  });

  it('words typed and not saved are still there when the month is opened again', async () => {
    render(<MreTab canEdit />);
    await screen.findAllByText('Spectrum');
    fireEvent.click(within(cellOf('ONE', 4)).getByRole('button', { name: 'Ledger lines for May 2026' }));
    let month = await screen.findByRole('dialog', { name: 'Spectrum, May 2026' });
    fireEvent.change(within(month).getByLabelText('Note'), { target: { value: 'Half a thought' } });
    fireEvent.click(within(month).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Spectrum, May 2026' })).toBeNull());
    fireEvent.click(within(cellOf('ONE', 4)).getByRole('button', { name: 'Ledger lines for May 2026' }));
    month = await screen.findByRole('dialog', { name: 'Spectrum, May 2026' });
    expect(within(month).getByLabelText('Note').value).toBe('Half a thought');
    expect(api.saveMreMonthNote).not.toHaveBeenCalled();
  });

  it('a reader sees the note and cannot change it', async () => {
    notes = [{ lineId: 'ONE', month: '2026-05', note: 'Modem replaced', reason: 'one_time', noteBy: 'Charmi Patel', noteAt: '2026-12-01T18:00:00+00:00', reviewedAt: null, reviewedPaid: null, task: null }];
    render(<MreTab />);
    await screen.findAllByText('Spectrum');
    await waitFor(() => expect(within(cellOf('ONE', 4)).getByTestId('note-mark')).toBeTruthy());
    fireEvent.click(within(cellOf('ONE', 4)).getByRole('button', { name: 'Ledger lines for May 2026' }));
    const month = await screen.findByRole('dialog', { name: 'Spectrum, May 2026' });
    expect(within(month).getByTestId('month-note').textContent).toContain('One-Time Charge. Note by Charmi Patel, 12/01/2026: Modem replaced');
    expect(within(month).queryByLabelText('Note')).toBeNull();
    expect(within(month).queryByRole('button', { name: 'Create Task' })).toBeNull();
  });
});
