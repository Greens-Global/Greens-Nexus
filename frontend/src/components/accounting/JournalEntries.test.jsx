import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Accounting > Tools > Journal Entries (Neil, 12/30/2026): what is not posted
// yet, the templates and what went in from here, each row starting the ONE editor.
const api = vi.hoisted(() => ({}));
vi.mock('../../api', () => ({ api }));
const sheet = vi.hoisted(() => ({ seen: [] }));
vi.mock('./entryEditor/EntryEditor', () => ({ EntryEditorSheet: (p) => { sheet.seen.push(p.fresh); return <div role="dialog" aria-label="Editor" />; } }));
vi.mock('./EntryDetail', () => ({ default: (p) => <div data-testid="entry">{p.entryId} {p.entryNo}</div> }));
const { default: JournalEntries } = await import('./JournalEntries');

const P = (o) => ({ id: 'p1', entryId: 'd-p1', entryNo: 'IA-7002', number: '97478', description: '2026 Amortization', journal: 'GJCA', date: '2026-12-31', cents: 12166700, byName: 'Dana Cole', at: '2026-12-31T18:00:00Z', reverseOn: '', reversedBy: '', crosses: false, note: '', ...o });
const HOME = {
  drafts: [{ id: 'd1', description: 'Accrued Water', journal: 'GJCA', date: '2026-12-31', state: 'editing', savedAt: '2026-12-30T21:05:00Z', cents: 176500, owed: 41000, origin: { kind: 'template' } }],
  templates: [{ id: 't1', name: 'Accrued Electricity', journal: 'GJCA', repeats: 'month', next: '2027-01-31', lines: 6, amounts: true, lastUsed: '', mine: true }, { id: 't2', name: 'Depreciation', journal: 'GJCA', repeats: '', next: '', lines: 2, amounts: true, lastUsed: '2026-12-31', mine: false }],
  posted: [P(), P({ id: 'p2', description: 'Shared cost', number: '97479', entryNo: 'IA-7003', crosses: true }), P({ id: 'p3', description: 'Accrual', number: '97480', reverseOn: '2027-01-01', note: 'Intacct does not show the reversing entry for 01/01/2027.' })],
};
const row = (words) => screen.getByText(words).closest('tr');

beforeEach(() => {
  sheet.seen.length = 0;
  Object.assign(api, { journalEntryHome: vi.fn(async () => structuredClone(HOME)), entryDrafts: vi.fn(async () => ({ may: true, journals: ['GJCA'], drafts: [] })), searchAccountingLedger: vi.fn(async () => ({ rows: [{ batch_no: 7002, entry_id: 'led-1', entry_no: 'IA-7002' }] })), getAccountingPrefs: vi.fn(async () => ({ prefs: {} })) });
});
afterEach(cleanup);

describe('Journal Entries', () => {
  it('says what is waiting, what is out of balance and what repeats', async () => {
    render(<JournalEntries />);
    expect(await screen.findByText('1 draft not posted yet, 2 saved templates.')).toBeTruthy();
    expect(row('Accrued Water').textContent).toContain('Out by 410.00');
    expect(row('Accrued Electricity').textContent).toContain('next draft 01/31/2027');
    fireEvent.click(within(row('Accrued Water')).getByRole('button', { name: 'Finish It' }));
    expect(sheet.seen.at(-1)).toEqual({ draftId: 'd1' });
  });
  it('copies any entry, and reverses only one that can be', async () => {
    render(<JournalEntries />);
    await screen.findByText('2026 Amortization');
    fireEvent.click(within(row('2026 Amortization')).getByRole('button', { name: 'Reverse' }));
    expect(sheet.seen.at(-1)).toEqual({ reverseOf: 'd-p1', entryNo: 'IA-7002' });
    for (const x of ['Shared cost', 'Accrual']) {
      expect(within(row(x)).queryByRole('button', { name: 'Reverse' })).toBeNull();
      expect(within(row(x)).getByRole('button', { name: 'Copy' })).toBeTruthy();
    }
    expect(row('Accrual').textContent).toContain('Intacct does not show the reversing entry');
  });
  it('opens the ledger entry by its Intacct number, and says when the ledger does not have it yet', async () => {
    render(<JournalEntries />);
    fireEvent.click(await screen.findByRole('button', { name: '2026 Amortization' }));
    expect((await screen.findByTestId('entry')).textContent).toBe('led-1 IA-7002');
    fireEvent.click(screen.getByRole('button', { name: 'Shared cost' }));
    expect(await screen.findByText(/Entry 97479 is in Intacct. It opens here after the next Intacct sync/)).toBeTruthy();
  });
  it('changes a template of mine, and only uses somebody else\'s', async () => {
    api.changeEntryTemplate = vi.fn(async () => ({}));
    render(<JournalEntries />);
    await screen.findByText('Accrued Electricity');
    expect(within(row('Depreciation')).queryByRole('button', { name: 'Change' })).toBeNull();
    fireEvent.click(within(row('Accrued Electricity')).getByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByLabelText(/Every year/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.changeEntryTemplate).toHaveBeenCalledWith('t1', { name: 'Accrued Electricity', amounts: true, repeats: 'year' }));
  });
  it('a bell opens straight on the draft it is about', async () => {
    render(<JournalEntries open="draft:d1" />);
    await screen.findByRole('dialog', { name: 'Editor' });
    expect(sheet.seen[0]).toEqual({ draftId: 'd1' });
  });
});
