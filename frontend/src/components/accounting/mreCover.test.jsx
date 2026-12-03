import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

// MRE covered periods (Neil, 12/02/2026): "It should highlight the whole year
// that applies to that payment so it doesn't look like payments are getting
// missed. It should show what period it covers." A line that is not monthly
// reads Covered across the months a payment covers, with both ends named.

const line = (over = {}) => ({
  id: 'L1', entityCode: '15000', entityName: 'Greens Escondido, LLC.', vendorId: 'V-FAIR', vendorName: 'California Fair Plan', expenseAccounts: ['62507'],
  category: 'insurance', frequency: 'annual', expectedAmount: 1035, startDate: '2026-01-01', endDate: '', status: 'active', notes: '', source: 'manual',
  egnyteFolder: '', egnyteUrl: null, possiblyEnded: null, variancePct: 0, ...over,
});
const key = (i) => `2026-${String(i + 1).padStart(2, '0')}`;
const COVER = { from: '2026-07', to: '2027-06', paidIn: '2026-07', paid: 1035 };
// Paid in July: nothing before it, the payment in July, Covered from August on.
const annualMonths = Array.from({ length: 12 }, (_v, i) => {
  if (i < 6) return { month: key(i), due: false, expected: 0, paid: 0, status: 'none', period: { from: '2026-01', to: '2026-12', expected: 1035, paid: 1035 } };
  if (i === 6) return { month: key(i), due: true, expected: 1035, paid: 1035, status: 'paid', cover: COVER, period: { from: '2026-01', to: '2026-12', expected: 1035, paid: 1035 } };
  return { month: key(i), due: false, expected: 0, paid: 0, status: 'covered', cover: COVER, period: { from: '2026-01', to: '2026-12', expected: 1035, paid: 1035 } };
});
const quiet = Array.from({ length: 12 }, (_v, i) => ({ month: key(i), due: i === 5, expected: i === 5 ? 30 : 0, paid: 0, status: i < 5 ? 'covered' : i === 5 ? 'upcoming' : 'none',
  ...(i < 5 ? { cover: { from: '2025-06', to: '2026-05', paidIn: '2025-06', paid: 75 } } : {}) }));
const row = (l, months, more = {}) => ({ line: l, months, paidTotal: months.reduce((s, c) => s + c.paid, 0), expectedYear: 1035, expectedToDate: 1035, paidToDate: 1035, balance: 0, monthsMissed: 0,
  unread: false, vendorInactive: false, ...more });
const grid = {
  year: 2026, asOf: '2026-12-02',
  rows: [
    row(line(), annualMonths, { cover: { from: '2026-07', to: '2027-06', ended: false } }),
    row(line({ id: 'L2', vendorId: 'V-RIV', vendorName: 'County Of Riverside', expectedAmount: 30 }), quiet, { cover: { from: '2025-06', to: '2026-05', ended: true } }),
  ],
  totals: Array.from({ length: 12 }, (_v, i) => ({ month: key(i), expected: 0, paid: 0 })),
  summary: { lines: 2, expectedToDate: 1035, paidToDate: 1035, balance: 0, missed: 0 },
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
  },
}));

import MreTab, { coverCaption, coverSpan, customHint, monthTitle, mreViewColumns } from './MreTab';
import { viewTable } from './tableView/model';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private mode */ }
});
beforeAll(async () => { await import('./tableView/panels'); }, 30000);

const cellOf = (id, i) => document.querySelector(`[data-row-id="${id}"]`).querySelectorAll('td.mre-m')[i];

describe('MRE, 12/02/2026: covered periods', () => {
  it('the months a payment covers read Covered, lighter than the payment, and say both ends', async () => {
    render(<MreTab />);
    await screen.findByText('California Fair Plan');
    const aug = cellOf('L1', 7);
    expect(aug.textContent).toBe('Covered');
    expect(aug.getAttribute('data-cover')).toBe('true');
    expect(aug.getAttribute('title')).toBe('Aug 2026 - Covered. The 1,035.00 paid in Jul 2026 covers Jul 2026 to Jun 2027.');
    expect(String(aug.style.fontWeight)).toBe('400');
    // The month that paid keeps its amount and says what it covers.
    const jul = cellOf('L1', 6);
    expect(jul.textContent).toContain('1,035.00');
    expect(jul.getAttribute('data-cover')).toBeNull();
    expect(jul.getAttribute('title')).toMatch(/^Jul 2026 - Paid\..*Covers Jul 2026 to Jun 2027\.$/);
    // A month before the payment, with no cover, is still a dash.
    expect(cellOf('L1', 0).textContent).not.toContain('Covered');
  });

  it('the line under the vendor names the period, or says the cover ended', async () => {
    render(<MreTab />);
    await screen.findByText('California Fair Plan');
    const caps = [...document.querySelectorAll('[data-testid="cover-caption"]')];
    expect(caps.map((c) => c.textContent)).toEqual(['Covered Jul 2026 to Jun 2027', 'Cover Ended May 2026']);
    expect(caps[0].style.color).toContain('--ok-fg');
    expect(caps[1].style.color).toContain('--bad-fg');           // over since May, today is December
    // Plain words on the row's own line: no pill, no box.
    caps.forEach((c) => { expect(c.style.borderRadius).toBe(''); expect(c.style.background).toBe(''); expect(c.style.border).toBe(''); });
  });

  it('the caption is red only once a whole month has gone by', () => {
    const r = { line: line(), cover: { from: '2025-12', to: '2026-11', ended: true } };
    expect(coverCaption(r, '2026-12')).toMatchObject({ text: 'Cover Ended Nov 2026', tone: 'muted' });    // due this month, still open
    expect(coverCaption(r, '2027-01')).toMatchObject({ text: 'Cover Ended Nov 2026', tone: 'bad' });
    expect(coverCaption({ line: line({ status: 'ended' }), cover: r.cover }, '2027-01')).toBeNull();
    expect(coverCaption({ line: line() })).toBeNull();
    expect(coverSpan({ from: '2026-05', to: '2027-04' })).toBe('May 2026 to Apr 2027');
  });

  it('the Covered chip in the legend finds the covered lines', async () => {
    render(<MreTab />);
    await screen.findByText('California Fair Plan');
    fireEvent.click(within(screen.getByRole('group', { name: /Legend/ })).getByRole('button', { name: 'Covered' }));
    expect(document.querySelectorAll('tr[data-row-id]').length).toBe(2);
  });

  it('a catch-up month on a monthly line keeps its own wording', () => {
    expect(monthTitle({ month: '2026-03', expected: 100, paid: 0, status: 'covered', covered: 100, coveredBy: ['2026-04'] }, 'Covered'))
      .toBe('Mar 2026 - Covered. Expected 100.00, paid 0.00. Settled by the payment in Apr 2026.');
  });

  it('the export says Covered in the month and names the period', () => {
    const t = viewTable(grid.rows, mreViewColumns(), { title: 'Monthly Recurring Expenses' });
    const at = (label) => t.columns.findIndex((c) => c.label === label);
    expect(at('Covered')).toBeGreaterThan(-1);
    expect(t.rows[0][at('Covered')]).toBe('Jul 2026 to Jun 2027');
    expect(t.rows[1][at('Covered')]).toBe('Ended: Jun 2025 to May 2026');
    expect(t.rows[0][at('Aug')]).toBe('Covered');
    expect(t.rows[0][at('Jul')]).toBe(1035);
    expect(t.rows[0][at('Jan')]).toBe(0);
  });

  it('the editor explains the cover for each frequency', () => {
    expect(customHint(3)).toBe('A payment covers 3 months from the month it posts: those months read Covered, and the next one is due the month after.');
  });
});
