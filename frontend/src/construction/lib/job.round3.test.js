// The job page's pure rules added on 12/29/2026: where a need opens on each
// size of job, the History tab, what a phone still holds for the punch list,
// a drawing file's name read as a sheet, a budget typed with commas, the
// server's own overrun, and what is left to set up on Money. Figures are made
// up for the tests.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../api', () => ({ api: {} }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true }) }));

const { jobTabs, needTab, sheetFromFileName, splitTabs, tabFor, waitingPunch } = await import('./job');
const { parseBudgetPaste } = await import('./budget');
const { booksAllowed, booksReason, canKeep, leftToSetUp, spendTrack, usd } = await import('./money');
const { drawnWords, drawState } = await import('./draws');
const { overWhy } = await import('./budget');

describe('where a need opens', () => {
  it('a work order sends Schedule to Tasks and Permits to Closeout; a project keeps its own tabs', () => {
    expect(needTab('work_order', 'schedule')).toBe('punch');
    expect(needTab('work_order', 'permits')).toBe('closeout');
    expect(needTab('work_order', 'rfis')).toBe('');          // no place on a work order: the row is words
    expect(needTab('work_order', 'subs')).toBe('');
    expect(needTab('project', 'schedule')).toBe('schedule');
    expect(needTab('project', 'permits')).toBe('permits');
    expect(needTab('work_order', 'log')).toBe('log');
    expect(needTab('project', 'edit')).toBe('edit');
  });

  it('History is a tab for the job\'s managers only, under More', () => {
    expect(jobTabs('project').some((t) => t.key === 'history')).toBe(false);
    const tabs = jobTabs('project', { history: true });
    expect(tabs[tabs.length - 1]).toEqual({ key: 'history', label: 'History' });
    expect(splitTabs(tabs, 'overview').more.map((t) => t.key)).toContain('history');
    expect(tabFor('work_order', 'history', { history: true })).toBe('history');
    expect(tabFor('work_order', 'history')).toBe('overview');
  });
});

describe('what the phone still holds for the punch list', () => {
  it('brings back items added and items marked, and leaves out what was sent or belongs to another job', () => {
    const entries = [
      { id: 'e1', seq: 1, group: 'construction:punch:j1', state: 'parked', payload: { jobId: 'j1', body: { id: 'punch-1', title: 'Caulk the sill', location_text: 'Unit 4' } } },
      { id: 'e2', seq: 2, group: 'construction:punch:j1', state: 'pending', payload: { jobId: 'j1', taskId: 't9', done: true } },
      { id: 'e3', seq: 3, group: 'construction:punch:j1', state: 'parked', payload: { jobId: 'j1', taskId: 't7', verified: true } },
      { id: 'e4', seq: 4, group: 'construction:punch:j1', state: 'sent', payload: { jobId: 'j1', taskId: 't5', done: true } },
      { id: 'e5', seq: 5, group: 'construction:punch:j2', state: 'parked', payload: { jobId: 'j2', taskId: 't1', done: true } },
    ];
    const { added, over } = waitingPunch(entries, 'j1');
    expect(added).toEqual([{ id: 'punch-1', title: 'Caulk the sill', location_text: 'Unit 4', entryId: 'e1' }]);
    expect(over).toEqual({ t9: { state: 'done', entryId: 'e2' }, t7: { state: 'verified', entryId: 'e3' } });
    expect(waitingPunch(null, 'j1')).toEqual({ added: [], over: {} });
  });
});

describe('a drawing file read as a sheet', () => {
  it('takes the sheet number, the title and the revision from the name', () => {
    expect(sheetFromFileName('A-201 First Floor Plan Rev 3.pdf')).toEqual({ sheet: 'A-201', title: 'First Floor Plan', revision: '3' });
    expect(sheetFromFileName('S101.pdf')).toEqual({ sheet: 'S101', title: '', revision: '' });
    expect(sheetFromFileName('E-401_Panel_Schedules_rev2.PDF')).toEqual({ sheet: 'E-401', title: 'Panel Schedules', revision: '2' });
    expect(sheetFromFileName('Site Plan.pdf').sheet).toBe('SITE PLAN');
  });
});

describe('a budget typed with commas', () => {
  it('puts an amount with its thousands commas back together instead of making a $0 line', () => {
    expect(parseBudgetPaste('Sitework, 420,000').rows).toEqual([{ cost_code: '', label: 'Sitework', amount: 420000 }]);
    expect(parseBudgetPaste('02-100, Sitework, 420,000').rows).toEqual([{ cost_code: '02-100', label: 'Sitework', amount: 420000 }]);
    expect(parseBudgetPaste('Sitework, $1,420,000').rows).toEqual([{ cost_code: '', label: 'Sitework', amount: 1420000 }]);
    // What already worked still does.
    expect(parseBudgetPaste('02-100\tSitework\t420,000').rows).toEqual([{ cost_code: '02-100', label: 'Sitework', amount: 420000 }]);
    expect(parseBudgetPaste('Contingency, 150000').rows).toEqual([{ cost_code: '', label: 'Contingency', amount: 150000 }]);
    expect(parseBudgetPaste('02-100, Sitework, 500').rows).toEqual([{ cost_code: '02-100', label: 'Sitework', amount: 500 }]);
  });
});

describe('how far over budget', () => {
  const base = { budget: { amount: 100000 }, actual: { amount: 60000 }, committed: { amount: 0 }, commitments: { open: 50000 }, overBudget: true };
  it('is the server\'s figure, and never a negative one', () => {
    expect(spendTrack({ ...base, overBy: 10000 }).by).toBe(10000);
    // An older answer without overBy: worked out with the commitments not billed yet (it read "($40,000.00)").
    expect(spendTrack(base).by).toBe(10000);
    expect(usd(spendTrack(base).by)).toBe('$10,000.00');
    expect(spendTrack({ ...base, commitments: { open: 0 }, overBudget: false }).by).toBe(0);
  });
});

describe('what is left to set up on Money', () => {
  const project = { id: 'j1', clientId: '' };
  it('lists each step this reader can take, and nothing once the job is set up', () => {
    const empty = { allowed: true, canMap: true, mapped: false, budget: { contractValue: 0 }, budgetLines: { rows: [] }, commitments: { rows: [] }, books: { allowed: true } };
    expect(leftToSetUp(empty, project).map((x) => x.key)).toEqual(['contract', 'books', 'budget', 'commitments', 'client']);
    // Without Accounting access the books are not theirs to map.
    expect(leftToSetUp({ ...empty, books: { allowed: false } }, project).map((x) => x.key)).not.toContain('books');
    expect(booksAllowed({ books: { allowed: false } })).toBe(false);
    expect(booksAllowed({})).toBe(true);
    const done = { allowed: true, canMap: true, mapped: true, budget: { contractValue: 500000 }, budgetLines: { rows: [{ id: 'b1' }] }, commitments: { rows: [{ id: 'c1' }] } };
    expect(leftToSetUp(done, { id: 'j1', clientId: 'C-1' })).toEqual([]);
    expect(leftToSetUp({ allowed: false }, project)).toEqual([]);
  });

  it('uses the server\'s own list when it sends one, each step going to its place', () => {
    const m = { allowed: true, canEdit: true, canMap: false, setup: [{ key: 'budget', text: 'Add the budget lines' }, { key: 'contract', text: 'Set the contract value' }, { key: 'later', text: 'Something new' }] };
    expect(leftToSetUp(m, project)).toEqual([
      { key: 'budget', text: 'Add the budget lines', do: 'budget' }, { key: 'contract', text: 'Set the contract value', do: 'edit' }, { key: 'later', text: 'Something new', do: '' }]);
    expect(leftToSetUp({ allowed: true, setup: [] }, project)).toEqual([]);
  });

  it('who keeps the budget is canEdit; canMap is only the mapping; the books say why in the server\'s words', () => {
    expect(canKeep({ canEdit: true, canMap: false })).toBe(true);
    expect(canKeep({ canEdit: false, canMap: true })).toBe(false);
    expect(canKeep({ canMap: true })).toBe(true);            // an answer from before the split
    expect(booksReason({ books: { allowed: false, reason: 'This job books to an entity outside your accounting access.' } })).toBe('This job books to an entity outside your accounting access.');
    expect(booksReason({ books: { allowed: false } })).toBe('Actual cost needs Accounting access.');
  });
});

describe('draws and budget lines in words', () => {
  it('says what was asked for and not funded, and a draw funded short', () => {
    expect(drawnWords({ budget: 75000, drawn: 54000, funded: 30000, unfunded: 10000, left: 21000 }))
      .toBe('$54,000.00 drawn of a $75,000.00 budget - $30,000.00 funded - $10,000.00 asked for and not funded - $21,000.00 left to draw.');
    expect(drawState({ status: 'funded', amount: 40000, fundedAmount: 30000, fundedOn: '2026-11-05', shortfall: 10000 })).toBe('Funded $30,000.00 on 11/05/2026, $10,000.00 short of what was asked');
    expect(drawState({ status: 'funded', amount: 40000, fundedAmount: 40000, fundedOn: '2026-11-05', shortfall: 0 })).toBe('Funded $40,000.00 on 11/05/2026');
  });

  it('measures a line that ran over against its budget with the approved changes on it', () => {
    // 46,000 actual on a 40,000 line that carries 8,000 of changes: inside its 48,000 budget; the commitments are what ran past.
    expect(overWhy({ over: 2000, amount: 40000, changes: 8000, budget: 48000, actual: 46000, committed: 50000 })).toBe('Worked out: the commitments coded here run past this line.');
  });
});
