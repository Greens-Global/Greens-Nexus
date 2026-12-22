import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Ask My Accountant: Who Should Answer (Neil, 12/21/2026). A column with a
// person picker per line and the quiet "Set by ... MM/DD/YYYY" line, the
// Who Should Answer filter on the first line (Me, Nobody Yet, a person), the
// address keeps it, and the bell's Open My Lines lands on Me.

const ME = 'raj.rajesh@greensglobal.com';
const CHARMI = 'charmi@greensglobal.com';
const DARSHANA = 'darshana@greensglobal.com';
const row = (over = {}) => ({
  id: 'line:L1', kind: 'line', entityCode: '15000', entryId: 'e1', entryNo: 'GJ-100', lineId: 'L1', accountNo: '99999', accountTitle: 'Ask My Accountant',
  date: '2026-09-15', debit: 125, credit: 0, amount: 125, description: 'Home Depot card', memo: '', party: '', journal: 'GJ', source: 'ama',
  status: 'Open', question: '', askedBy: '', accountant: '', reclassed: false, lastReplyAt: '', replies: 0,
  answerBy: '', answerByName: '', answerSetBy: '', answerSetByName: '', answerSetAt: '', ...over,
});
const items = () => ({
  from: '2026-09-01', to: '2026-09-30', entity: '', accounts: [{ code: '99999', title: 'Ask My Accountant' }], autoDetected: false, ledgerError: null, canEdit: false, me: ME,
  rows: [
    row({ answerBy: ME, answerByName: 'Rajesh Shah', answerSetBy: CHARMI, answerSetByName: 'Charmi Patel', answerSetAt: '2026-12-21T18:00:00Z' }),
    row({ id: 'line:L2', lineId: 'L2', entryNo: 'GJ-101', description: 'Unknown deposit', amount: -40, debit: 0, credit: 40 }),
    row({ id: 'line:L3', lineId: 'L3', entryNo: 'GJ-102', description: 'Lowes card', answerBy: DARSHANA, answerByName: 'Darshana Rao', answerSetBy: CHARMI, answerSetByName: 'Charmi Patel', answerSetAt: '2026-12-20T18:00:00Z' }),
  ],
  counts: { Open: 3, Answered: 0, Resolved: 0, All: 3 },
});

vi.mock('../PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../../api', () => ({
  api: {
    getAskItems: vi.fn(),
    getAskThread: vi.fn(),
    getPeopleDirectory: vi.fn(async () => [{ email: ME, name: 'Rajesh Shah' }, { email: DARSHANA, name: 'Darshana Rao' }, { email: CHARMI, name: 'Charmi Patel' }]),
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Greens Escondido, LLC.' }] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
    getAskOffsets: vi.fn(async () => ({ offsets: {}, errors: {} })),
    saveAskNote: vi.fn(async () => ({})),
    saveAskAnswerBy: vi.fn(),
  },
}));

import AskAccountantTab, { amaFiltersFrom, amaSearchFor, visibleRows } from './AskAccountantTab';
import { answerMatches, answerOptions, answerSetText } from './AmaAnswerBy';
import { setPendingOpen, __clearPendingOpen } from '../../lib/pendingOpen';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.clearAllMocks();
  __clearPendingOpen();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private mode */ }
  api.getAskItems.mockImplementation(async () => items());
});
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

const pickAnswer = (label) => {
  fireEvent.click(screen.getByRole('button', { name: 'Who Should Answer' }));
  const list = screen.getByRole('listbox', { name: 'Who Should Answer' });
  fireEvent.click(within(list).getAllByRole('option').find((o) => o.textContent === label));
};

describe('Who Should Answer', () => {
  it('filters by Me, Nobody Yet and a person, and keeps the pick in the address', () => {
    const rows = items().rows;
    expect(visibleRows(rows, { status: 'All', me: ME, answer: 'me' }).map((r) => r.lineId)).toEqual(['L1']);
    expect(visibleRows(rows, { status: 'All', me: ME, answer: 'nobody' }).map((r) => r.lineId)).toEqual(['L2']);
    expect(visibleRows(rows, { status: 'All', me: ME, answer: DARSHANA }).map((r) => r.lineId)).toEqual(['L3']);
    expect(visibleRows(rows, { status: 'All', me: ME }).length).toBe(3);
    expect(answerMatches(rows[0], 'me', '')).toBe(false);
    expect(answerOptions(rows, ME).map((o) => o.label)).toEqual(['Who Should Answer', 'Me', 'Nobody Yet', 'Darshana Rao']);
    expect(answerSetText(rows[0])).toBe('Set by Charmi Patel 12/21/2026');
    expect(answerSetText(rows[1])).toBe('');
    expect(amaSearchFor('', { answer: 'me' })).toBe('?answer=me');
    expect(amaSearchFor('?answer=me', {})).toBe('');
    expect(amaFiltersFrom('?answer=nobody').answer).toBe('nobody');
    expect(amaFiltersFrom(`?answer=${encodeURIComponent(DARSHANA)}`).answer).toBe(DARSHANA);
    expect(amaFiltersFrom('?answer=<script>').answer).toBe('all');
  });

  it('shows the column with who set it and when, and saves a pick', async () => {
    api.saveAskAnswerBy.mockImplementation(async (body) => ({ answerBy: body.person, answerByName: 'Darshana Rao', answerSetBy: ME, answerSetByName: 'Rajesh Shah', answerSetAt: '2026-12-22T17:00:00Z' }));
    render(<AskAccountantTab />);
    const tr = (await screen.findByText('Unknown deposit')).closest('tr');
    expect(screen.getByRole('columnheader', { name: 'Who Should Answer' })).toBeTruthy();
    expect(screen.getByText('Set by Charmi Patel 12/21/2026')).toBeTruthy();
    await waitFor(() => expect(api.getPeopleDirectory).toHaveBeenCalled());
    fireEvent.click(within(tr).getByRole('button', { name: 'Who should answer GJ-101: Nobody Yet' }));
    const option = (await screen.findAllByRole('option')).find((o) => o.textContent.includes('Darshana Rao'));
    fireEvent.click(option);
    await waitFor(() => expect(api.saveAskAnswerBy).toHaveBeenCalledWith(expect.objectContaining({ lineId: 'L2', entryNo: 'GJ-101', entityCode: '15000', person: DARSHANA })));
    expect(await within(tr).findByText('Set by Rajesh Shah 12/22/2026')).toBeTruthy();
    // Picking a row's person never opens the line's side panel.
    expect(screen.queryByRole('dialog', { name: 'Ask My Accountant Question' })).toBeNull();
  });

  it('narrows the list from the first line', async () => {
    render(<AskAccountantTab />);
    await screen.findByText('Unknown deposit');
    pickAnswer('Me');
    expect(screen.queryByText('Unknown deposit')).toBeNull();
    expect(screen.getByText('Home Depot card')).toBeTruthy();
    pickAnswer('Nobody Yet');
    expect(screen.getByText('Unknown deposit')).toBeTruthy();
    expect(screen.queryByText('Home Depot card')).toBeNull();
    pickAnswer('Darshana Rao');
    expect(screen.getByText('Lowes card')).toBeTruthy();
    expect(screen.queryByText('Unknown deposit')).toBeNull();
  });

  it('opens on the reader\'s own lines from the bell, mounted or not', async () => {
    setPendingOpen('amaAnswerBy', 'me');
    const { unmount } = render(<AskAccountantTab />);
    expect(await screen.findByText('Home Depot card')).toBeTruthy();
    expect(screen.queryByText('Unknown deposit')).toBeNull();
    unmount();
    render(<AskAccountantTab />);
    expect(await screen.findByText('Unknown deposit')).toBeTruthy();
    act(() => { window.dispatchEvent(new CustomEvent('nexus:ama-answer-by', { detail: { who: 'me' } })); });
    await waitFor(() => expect(screen.queryByText('Unknown deposit')).toBeNull());
    expect(screen.getByText('Home Depot card')).toBeTruthy();
  });
});
