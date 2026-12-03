import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// MRE, Neil's asks of 12/02/2026 (part one): Over reads red with an arrow and
// says by how much; the counts in the summary line filter the lines; the edit
// window and Add From the Ledger stay open on a click outside.

const line = (over = {}) => ({
  id: 'L1', entityCode: '15000', entityName: 'Greens Escondido, LLC.', vendorId: 'V-SDGE', vendorName: 'San Diego Gas & Electric', expenseAccounts: ['62100'],
  category: 'utilities', frequency: 'monthly', expectedAmount: 410, startDate: '2026-01-01', endDate: '', status: 'active', notes: '', source: 'ledger',
  egnyteFolder: '', egnyteUrl: null, possiblyEnded: null, ...over,
});
const months = (statuses, paid) => statuses.map((status, i) => ({ month: `2026-${String(i + 1).padStart(2, '0')}`, due: status !== 'none', expected: status === 'none' ? 0 : 410, paid: paid[i] || 0, status }));
const row = (l, statuses, paid, more = {}) => ({ line: l, months: months(statuses, paid), paidTotal: paid.reduce((s, n) => s + n, 0), expectedYear: 4920, expectedToDate: 3690,
  paidToDate: paid.reduce((s, n) => s + n, 0), balance: 0, monthsMissed: statuses.filter((s) => s === 'missed').length, unread: false, vendorInactive: false, ...more });
const UP = ['upcoming', 'upcoming', 'upcoming'];
const grid = {
  year: 2026, asOf: '2026-10-06',
  rows: [
    row(line(), ['paid', 'short', 'missed', 'over', 'paid', 'paid', 'paid', 'paid', 'paid', ...UP], [410, 200, 0, 600, 410, 410, 410, 410, 410]),
    row(line({ id: 'L2', vendorId: 'V-ATT', vendorName: 'AT&T' }), [...Array(9).fill('paid'), ...UP], Array(9).fill(410)),
    row(line({ id: 'L3', vendorId: 'V-COX', vendorName: 'Cox', possiblyEnded: { since: '2026-07-01', months: 3 } }), [...Array(9).fill('paid'), ...UP], Array(9).fill(410)),
    // An inactive vendor's line: hidden until Customize > Show Inactive, yet it has a missed month.
    row(line({ id: 'L4', vendorId: 'V-GONE', vendorName: 'Gone Co' }), ['missed', ...Array(8).fill('paid'), ...UP], [0, ...Array(8).fill(410)], { vendorInactive: true }),
  ],
  totals: Array.from({ length: 12 }, (_v, i) => ({ month: `2026-${String(i + 1).padStart(2, '0')}`, expected: 410, paid: 0 })),
  summary: { lines: 4, expectedToDate: 3690, paidToDate: 3280, balance: 410, missed: 2 },
};

vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../../api', () => ({
  api: {
    getMreGrid: vi.fn(async () => grid),
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '15000', name: 'Greens Escondido, LLC.' }] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    getMreProposals: vi.fn(async () => ({ from: '2025-11-01', to: '2026-10-31', minCount: 3, entitiesScanned: 1, notes: [], proposals: [] })),
  },
}));

import MreTab, { MreFromLedger, monthTitle, visibleRows } from './MreTab';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private mode */ }
});
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

const cellOf = (id, i) => document.querySelector(`[data-row-id="${id}"]`).querySelectorAll('td.mre-m')[i];

describe('MRE, 12/02/2026: Over is red', () => {
  it('an Over month is red, bold, with an up arrow, and its tooltip says by how much', async () => {
    render(<MreTab />);
    await screen.findByText('AT&T');
    const over = cellOf('L1', 3);
    expect(over.getAttribute('data-status')).toBe('over');
    expect(over.style.color).toContain('--bad-fg');
    expect(over.style.color).not.toContain('--info-fg');
    expect(String(over.style.fontWeight)).toBe('700');
    expect(over.querySelector('svg')).toBeTruthy();
    expect(over.getAttribute('title')).toBe('Apr 2026 - Over by 190.00. Expected 410.00, paid 600.00.');
    // A short month keeps its amber and has no arrow.
    const short = cellOf('L1', 1);
    expect(short.style.color).toContain('--warn-fg');
    expect(short.querySelector('svg')).toBeNull();
    expect(short.getAttribute('title')).toBe('Feb 2026 - Short by 210.00. Expected 410.00, paid 200.00.');
    // The legend's Over chip follows.
    const chip = within(screen.getByRole('group', { name: /Legend/ })).getByRole('button', { name: 'Over' });
    expect(chip.style.color).toContain('--bad-fg');
  });

  it('the amount a month is off by leaves out what settles another month', () => {
    expect(monthTitle({ month: '2026-03', expected: 100, paid: 250, status: 'over', applied: 100, appliedTo: ['2026-02'] }, 'Over'))
      .toBe('Mar 2026 - Over by 50.00. Expected 100.00, paid 250.00. 100.00 of it settles Feb 2026.');
    expect(monthTitle({ month: '2026-01', expected: 100, paid: 100, status: 'paid' }, 'Paid')).toBe('Jan 2026 - Paid. Expected 100.00, paid 100.00.');
  });
});

describe('MRE, 12/02/2026: the counts are filters', () => {
  it('counts the lines on screen, so a click shows exactly that many', async () => {
    render(<MreTab />);
    await screen.findByText('AT&T');
    // The server says 2 lines have a missed month; one is an inactive vendor's, hidden by default.
    expect(screen.queryByText('Gone Co')).toBeNull();
    const missed = screen.getByTestId('missed-count');
    expect(missed.textContent).toBe('1 line with a missed month');
    expect(screen.getByTestId('over-count').textContent).toBe('1 line with a month over');
    expect(screen.getByTestId('possibly-ended-count').textContent).toBe('1 Possibly Ended');
    expect(screen.queryByRole('button', { name: 'Show All' })).toBeNull();

    fireEvent.click(missed);
    expect(screen.getByTestId('missed-count').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('AT&T')).toBeNull();
    expect(screen.getByText('San Diego Gas & Electric')).toBeTruthy();
    expect(document.querySelectorAll('tr[data-row-id]').length).toBe(1);
    // One filter, two ways in: the legend's chip follows.
    expect(within(screen.getByRole('group', { name: /Legend/ })).getByRole('button', { name: 'Missed' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Show All' }));
    expect(screen.getByText('AT&T')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show All' })).toBeNull();
  });

  it('Possibly Ended filters to the flagged lines; a second click brings every line back', async () => {
    render(<MreTab />);
    await screen.findByText('AT&T');
    fireEvent.click(screen.getByTestId('possibly-ended-count'));
    expect(document.querySelectorAll('tr[data-row-id]').length).toBe(1);
    expect(document.querySelector('[data-row-id="L3"]')).toBeTruthy();
    // The picked count stays to click again even though the others are at zero now.
    expect(screen.queryByTestId('missed-count')).toBeNull();
    fireEvent.click(screen.getByTestId('possibly-ended-count'));
    expect(document.querySelectorAll('tr[data-row-id]').length).toBe(3);
  });

  it('visibleRows keeps only flagged lines when asked', () => {
    expect(visibleRows(grid.rows, { possiblyEnded: true }).map((r) => r.line.id)).toEqual(['L3']);
    expect(visibleRows(grid.rows, {}).map((r) => r.line.id)).toEqual(['L1', 'L2', 'L3']);
  });
});

describe('MRE, 12/02/2026: a click outside never closes a window', () => {
  it('the edit window stays open, nudges, and Close still closes it', async () => {
    render(<MreTab canEdit />);
    await screen.findByText('AT&T');
    fireEvent.click(screen.getByRole('button', { name: 'Edit AT&T' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit recurring expense' });
    const overlay = dialog.parentElement;
    expect(overlay.className).toContain('modal-overlay');
    fireEvent.click(overlay);
    expect(screen.getByRole('dialog', { name: 'Edit recurring expense' })).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Edit recurring expense' }).className).toMatch(/nx-nudge-[ab]/);
    expect(within(dialog).getByRole('button', { name: 'Close' }).className).toMatch(/nx-close-nudge-[ab]/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit recurring expense' })).toBeNull());
  });

  it('Add From the Ledger stays open on a click outside', async () => {
    const onClose = vi.fn();
    render(<MreFromLedger entities={['15000']} onClose={onClose} onCreated={vi.fn()} pollMs={5} />);
    const dialog = await screen.findByRole('dialog', { name: 'Add recurring expenses from the ledger' });
    fireEvent.click(dialog.parentElement);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
