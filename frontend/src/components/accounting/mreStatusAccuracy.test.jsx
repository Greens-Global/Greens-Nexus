import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

// Accounting -> MRE status accuracy (12/01/2026, the production pass): a month
// settled by a later payment reads Covered and says which month paid it, the
// month that carried the extra says where it went, Covered months stay in the
// to-date figures, and a row whose price moved says what it has been posting
// with Update Amount opening the editor on that change (nothing saved).

const line = (over = {}) => ({
  id: 'L1', entityCode: '67001', entityName: 'Greens Austin, LLC.', vendorId: 'V-MGMT', vendorName: 'Site Management Co', expenseAccounts: ['61401'],
  category: 'other', frequency: 'monthly', expectedAmount: 100, startDate: '2026-01-01', endDate: '', status: 'active', notes: '', source: 'manual', amountChanges: [], ...over,
});
const cell = (m, status, paid, extra = {}) => ({ month: `2026-${String(m).padStart(2, '0')}`, due: true, expected: 100, paid, status, ...extra });
const MONTHS = [
  cell(1, 'paid', 100),
  cell(2, 'covered', 0, { covered: 100, coveredBy: ['2026-03'] }),
  cell(3, 'paid', 200, { applied: 100, appliedTo: ['2026-02'] }),
  cell(4, 'missed', 0, { covered: 60, coveredBy: ['2026-05'] }),
  cell(5, 'paid', 160, { applied: 60, appliedTo: ['2026-04'] }),
  cell(6, 'over', 120), cell(7, 'over', 120), cell(8, 'over', 120),
  cell(9, 'upcoming', 0), cell(10, 'upcoming', 0), cell(11, 'upcoming', 0), cell(12, 'upcoming', 0),
];
const grid = {
  year: 2026, asOf: '2026-09-10',
  rows: [{ line: line(), months: MONTHS, paidTotal: 820, expectedYear: 1200, expectedToDate: 800, paidToDate: 820, balance: -20, monthsMissed: 1, unread: false, vendorInactive: false,
    drift: { amount: 120, from: '2026-06', months: 3, expected: 100 } }],
  totals: MONTHS.map((c) => ({ month: c.month, expected: 100, paid: c.paid })),
  summary: { lines: 1, expectedToDate: 800, paidToDate: 820, balance: -20, missed: 1 },
};

vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../../api', () => ({
  api: {
    getMreGrid: vi.fn(async () => grid),
    getAccountingLocations: vi.fn(async () => ({ entities: [{ code: '67001', name: 'Greens Austin, LLC.' }] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
    getMreVendor: vi.fn(async () => ({ available: true, vendor: null })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
  },
}));

import MreTab, { JUDGED, LEGEND, driftText, monthTitle, spanFigures, withDrift } from './MreTab';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private mode */ }
});
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

describe('MRE status accuracy', () => {
  it('a month settled by a later payment says so, and so does the month that paid it', () => {
    expect(monthTitle(MONTHS[1], 'Covered')).toBe('Feb 2026 - Covered. Expected 100.00, paid 0.00. Settled by the payment in Mar 2026.');
    expect(monthTitle(MONTHS[2], 'Paid')).toBe('Mar 2026 - Paid. Expected 100.00, paid 200.00. 100.00 of it settles Feb 2026.');
    expect(monthTitle(MONTHS[3], 'Missed')).toBe('Apr 2026 - Missed. Expected 100.00, paid 0.00. 60.00 settled by the payment in May 2026.');
    expect(monthTitle(cell(9, 'upcoming', 0, { covered: 100, coveredBy: ['2026-08'], prepaid: true }), 'Upcoming'))
      .toBe('Sep 2026 - Upcoming. Expected 100.00, paid 0.00. Settled by the payment in Aug 2026 (paid ahead).');
    expect(monthTitle(MONTHS[0], 'Paid')).toBe('Jan 2026 - Paid. Expected 100.00, paid 100.00.');
  });

  it('Covered is on the legend and counts in the to-date figures', () => {
    expect(LEGEND).toEqual(['paid', 'covered', 'short', 'over', 'missed', 'upcoming']);
    expect(JUDGED).toContain('covered');
    // Jan - Mar: expected 300, paid 300 - the Covered month's 100 is in it.
    expect(spanFigures(grid.rows[0], [0, 2])).toEqual({ paid: 300, balance: 0 });
  });

  it('the drift note and the change the editor opens on', () => {
    expect(driftText(grid.rows[0].drift)).toBe('Posting 120.00 since Jun 2026');
    expect(driftText(null)).toBe('');
    const kept = line({ amountChanges: [{ from: '2026-03-01', amount: 105 }, { from: '2026-06-01', amount: 110 }] });
    expect(withDrift(kept, grid.rows[0].drift).amountChanges).toEqual([{ from: '2026-03-01', amount: 105 }, { from: '2026-06-01', amount: 120 }]);
    expect(kept.amountChanges).toHaveLength(2);       // the row's own line is never changed
  });

  it('renders Covered months and the drift note; Update Amount opens the editor', async () => {
    render(<MreTab canEdit />);
    const row = (await screen.findByText('Site Management Co')).closest('tr');
    const feb = within(row).getByLabelText(/Feb 2026 - Covered\..*Settled by the payment in Mar 2026\./);
    expect(feb.getAttribute('data-status')).toBe('covered');
    expect(feb.textContent).toBe('Covered');
    expect(within(row).getByLabelText(/Apr 2026 - Missed\..*60\.00 settled by the payment in May 2026\./).getAttribute('data-status')).toBe('missed');
    expect(within(row).getByTestId('amount-drift').textContent).toContain('Posting 120.00 since Jun 2026');
    fireEvent.click(within(row).getByRole('button', { name: 'Update the amount for Site Management Co' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('a viewer sees the drift note without the button', async () => {
    render(<MreTab />);
    const row = (await screen.findByText('Site Management Co')).closest('tr');
    expect(within(row).getByTestId('amount-drift')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /Update the amount/ })).toBeNull();
  });
});
