import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

// Untracked Recurring and the Recurring Overview (12/01/2026, the production
// pass): the line under MRE / MRI's toolbar and its review list, the line the
// editor opens on, and MRI and MRE added up on one page with one list of what
// needs a person.

vi.mock('./LinesPanel', () => ({ default: ({ title, queries, onClose }) => <div data-testid="lines-panel" data-queries={JSON.stringify(queries)}>{title}<button type="button" onClick={onClose}>Close Lines</button></div> }));
vi.mock('../../api', () => ({ api: { getMreGrid: vi.fn(), getLeasingRentRoll: vi.fn(), getAccountingLocations: vi.fn(), getAccountingPrefs: vi.fn(async () => ({ prefs: {} })), saveAccountingPrefs: vi.fn(async () => ({})) } }));

import UntrackedRecurring, { untrackedQueries, untrackedText } from './UntrackedRecurring';
import RecurringOverview from './RecurringOverview';
import { attention, baseEntity, byEntity, mriToDate } from './recurringOverviewModel';
import { untrackedLine } from './MreTab';
import { untrackedSource } from './LeasingTab';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

const coverage = {
  available: true, from: '2025-12', to: '2026-11', minMonths: 9, tracked: { count: 132, amount: 3177917 }, untracked: { count: 2, amount: 590950 },
  rows: [
    { entityCode: '12019', entityName: 'GS Valley Center', partyId: 'V01835', partyName: 'Greens Valley Center, LLC.', months: 9, of: 12, amount: 471750, typical: 52416.67, firstMonth: '2026-01', lastMonth: '2026-11', accounts: [{ accountNo: '62401', title: 'Rent' }] },
    { entityCode: '12020', entityName: 'GS Escondido', partyId: 'V03323', partyName: 'Oversite Management, Inc.', months: 12, of: 12, amount: 119200, typical: 9933.33, firstMonth: '2025-12', lastMonth: '2026-11', accounts: [{ accountNo: '61108', title: 'Management Fees' }] },
  ],
};

beforeEach(() => { vi.clearAllMocks(); resetAccountingPrefs(); try { localStorage.clear(); } catch { /* private mode */ } });

describe('Untracked Recurring', () => {
  it('says how many and how much, or nothing at all', () => {
    expect(untrackedText('mre', coverage)).toBe('2 recurring vendors are not tracked here - 590,950.00 over the last 12 months.');
    expect(untrackedText('mri', { ...coverage, untracked: { count: 1, amount: 1200 } })).toBe('1 recurring payer is not tracked here - 1,200.00 over the last 12 months.');
    expect(untrackedText('mre', { available: false })).toBe('');
    expect(untrackedText('mre', { ...coverage, untracked: { count: 0, amount: 0 } })).toBe('');
  });

  it('an amount opens its ledger lines: the accounts, the party, the entity, the window', () => {
    expect(untrackedQueries('mre', coverage.rows[0], coverage)).toEqual([{ account: '62401', party_kind: 'vendor', party: 'V01835', location: '12019', from: '2025-12-01', to: '2026-11-30' }]);
    expect(untrackedQueries('mri', coverage.rows[0], coverage)[0].party_kind).toBe('customer');
  });

  it('shows nothing when the ledger does not answer', async () => {
    const { container } = render(<UntrackedRecurring kind="mre" load={async () => { throw new Error('down'); }} />);
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });

  it('Review lists them largest first; Add hands the row to the screen; an amount opens the lines', async () => {
    const onAdd = vi.fn();
    render(<UntrackedRecurring kind="mre" load={async () => coverage} canEdit onAdd={onAdd} />);
    expect((await screen.findByTestId('untracked-recurring')).textContent).toContain('2 recurring vendors are not tracked here');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const rows = await screen.findAllByTestId('untracked-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Greens Valley Center, LLC.');
    expect(rows[0].textContent).toContain('9 of 12');
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Ledger lines for Greens Valley Center, LLC. at GS Valley Center' }));
    expect(JSON.parse(screen.getByTestId('lines-panel').getAttribute('data-queries'))[0].account).toBe('62401');
    fireEvent.click(screen.getByRole('button', { name: 'Close Lines' }));
    fireEvent.click(within((await screen.findAllByTestId('untracked-row'))[1]).getByRole('button', { name: 'Add Oversite Management, Inc. at GS Escondido' }));
    expect(onAdd).toHaveBeenCalledWith(coverage.rows[1]);
    expect(screen.queryByTestId('untracked-row')).toBeNull();
  });

  it('a viewer gets the list without Add', async () => {
    render(<UntrackedRecurring kind="mri" load={async () => coverage} onAdd={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
    await screen.findAllByTestId('untracked-row');
    expect(screen.queryByRole('button', { name: /^Add / })).toBeNull();
  });

  it('the editor opens already filled in, on both screens', () => {
    const line = untrackedLine(coverage.rows[1], [{ code: '12020', name: 'GS Escondido' }]);
    expect(line).toMatchObject({ id: '', entityCode: '12020', vendorId: 'V03323', vendorName: 'Oversite Management, Inc.', expenseAccounts: ['61108'], expectedAmount: 9933.33, startDate: '2025-12-01', frequency: 'monthly', status: 'active' });
    const fee = untrackedSource({ ...coverage.rows[1], partyId: 'C00132' });
    expect(fee).toMatchObject({ incomeType: 'other', entityCode: '12020', customerId: 'C00132', incomeAccounts: ['61108'], leaseStart: '2025-12-01' });
    expect(fee.rates).toEqual([{ startDate: '2025-12-01', rent: 9933.33, cam: 0, other: 0, note: '' }]);
    expect(untrackedSource(coverage.rows[0]).incomeType).toBe('lease');
    expect(untrackedSource({ ...coverage.rows[0], accounts: [{ accountNo: '81104', title: 'Interest Income (T)' }] }).incomeType).toBe('interest');
  });
});

const cell = (m, status, expected, received, extra = {}) => ({ month: `2026-${String(m).padStart(2, '0')}`, inForce: true, expected, received, balance: expected - received, status, ...extra });
const mri = { year: 2026, asOf: '2026-12-01', rows: [
  { lease: { id: 'A', status: 'active', entityCode: '12027-3', tenantName: 'Trust Co', propertyName: 'Ste 200', leaseEnd: '2026-12-31' }, months: [cell(1, 'paid', 1000, 1000), cell(2, 'unpaid', 1000, 0), cell(3, 'upcoming', 1000, 0)], monthsBehind: 1, owed: 1000 },
  { lease: { id: 'B', status: 'active', entityCode: '12027', tenantName: 'Old Tenant', propertyName: 'Ste 100', leaseEnd: '2025-06-30' }, months: [cell(1, 'paid', 500, 500), cell(2, 'outside', 0, 75, { outside: true })], monthsBehind: 0, owed: 0 },
  { lease: { id: 'C', status: 'ended', entityCode: '12027', tenantName: 'Gone', propertyName: 'Ste 300', leaseEnd: '2026-01-31' }, months: [], monthsBehind: 3, owed: 900 },
] };
const mre = { year: 2026, asOf: '2026-12-01', rows: [
  { line: { id: 'L1', status: 'active', entityCode: '12027', entityName: '910 S. El Camino Real', vendorName: 'City Water' }, expectedToDate: 300, paidToDate: 200, balance: 100, monthsMissed: 1 },
  { line: { id: 'L2', status: 'active', entityCode: '15001', entityName: 'Greens Escondido', vendorName: 'Gate Co' }, expectedToDate: 400, paidToDate: 480, balance: -80, monthsMissed: 0, drift: { amount: 120, from: '2026-08', months: 4, expected: 100 } },
  { line: { id: 'L3', status: 'active', entityCode: '15001', entityName: 'Greens Escondido', vendorName: 'Fine Co' }, expectedToDate: 50, paidToDate: 50, balance: 0, monthsMissed: 0 },
] };

describe('Recurring Overview', () => {
  it('adds each screen up by entity, suites and parcels under their entity', () => {
    expect(baseEntity('12027-3')).toBe('12027');
    expect(mriToDate(mri.rows[0])).toEqual({ expected: 2000, actual: 1000 });
    expect(mriToDate(mri.rows[1])).toEqual({ expected: 500, actual: 500 });       // a receipt outside the lease is not counted
    const { rows, totals } = byEntity(mre, mri, { 12027: '910 S. El Camino Real, SC' });
    expect(rows.map((r) => r.code)).toEqual(['910 S. El Camino Real, SC', 'Greens Escondido'].map((n) => rows.find((r) => r.name === n).code));
    expect(rows.find((r) => r.code === '12027')).toMatchObject({ incomeExpected: 2500, incomeReceived: 1500, expenseExpected: 300, expensePosted: 200, netExpected: 2200, netActual: 1300 });
    expect(rows.find((r) => r.code === '15001')).toMatchObject({ incomeExpected: 0, expenseExpected: 450, expensePosted: 530, netActual: -530 });
    expect(totals).toEqual({ incomeExpected: 2500, incomeReceived: 1500, expenseExpected: 750, expensePosted: 730, netExpected: 1750, netActual: 770 });
  });

  it('one list of what needs a person, the most money first; ended lines and clean ones stay out', () => {
    const items = attention(mre, mri, '2026-12-01', { money: (n) => `$${n}`, day: (d) => d });
    expect(items.map((i) => i.key)).toEqual(['mri-A', 'mre-L1', 'mre-L2', 'mri-B']);
    expect(items[0].parts.map((p) => p.text)).toEqual(['1 month behind, $1000 owed', 'ends 2026-12-31']);
    expect(items[1].parts).toEqual([{ text: '1 month missed', tone: 'bad' }]);
    expect(items[2].parts[0].text).toBe('posting $120 since Aug 2026 against $100 expected');
    expect(items[3].parts).toEqual([{ text: 'ended 2025-06-30 and still active', tone: 'bad' }]);
  });

  it('renders the sentence, the list and the table; a posted figure opens its screen', async () => {
    api.getMreGrid.mockResolvedValue(mre);
    api.getLeasingRentRoll.mockResolvedValue(mri);
    api.getAccountingLocations.mockResolvedValue({ entities: [{ code: '12027', name: '910 S. El Camino Real, SC' }, { code: '15001', name: 'Greens Escondido, LLC.' }] });
    const seen = [];
    const onNav = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', onNav);
    render(<RecurringOverview />);
    const page = await screen.findByTestId('recurring-overview');
    expect(page.textContent).toContain('recurring income 1,500.00 received of 2,500.00 expected');
    expect(page.textContent).toContain('net 770.00 against 1,750.00 expected');
    expect(screen.getAllByTestId('attention-item')).toHaveLength(4);
    expect(screen.getAllByTestId('entity-row')).toHaveLength(2);
    expect(screen.getByTestId('entity-total').textContent).toContain('730.00');
    // 12/10/2026 (Neil): a posted figure opens how it is made - line by line,
    // adding up to the figure - with the screen one press further.
    fireEvent.click(screen.getByRole('button', { name: /^Expenses posted at Greens Escondido, LLC\.:/ }));
    const panel = await screen.findByTestId('acct-explain');
    expect(within(panel).getByText('Gate Co')).toBeTruthy();
    expect(within(panel).getByText('Fine Co')).toBeTruthy();
    expect(panel.textContent).toContain('530.00');
    fireEvent.click(within(panel).getByRole('button', { name: /The whole grid, month by month: Open/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Monthly Recurring Income for Trust Co' }));
    window.removeEventListener('nexus:navigate', onNav);
    expect(seen).toEqual([{ view: 'accounting', sub: 'mre' }, { view: 'accounting', sub: 'mri' }]);
  });

  it('one screen that cannot be read is said, and the other still shows', async () => {
    api.getMreGrid.mockResolvedValue(mre);
    api.getLeasingRentRoll.mockRejectedValue(new Error('down'));
    api.getAccountingLocations.mockResolvedValue({ entities: [] });
    render(<RecurringOverview />);
    const page = await screen.findByTestId('recurring-overview');
    expect(page.textContent).toContain('Monthly Recurring Income could not be read just now');
    expect(screen.getAllByTestId('entity-row')).toHaveLength(2);
  });

  it('both unreadable is an honest message, never a blank page', async () => {
    api.getMreGrid.mockRejectedValue(new Error('down'));
    api.getLeasingRentRoll.mockRejectedValue(new Error('down'));
    api.getAccountingLocations.mockRejectedValue(new Error('down'));
    render(<RecurringOverview />);
    expect((await screen.findByRole('alert')).textContent).toContain('could not be read');
  });
});
