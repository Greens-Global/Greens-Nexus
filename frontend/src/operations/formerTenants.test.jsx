// What someone who moved out still owes is shown under their own name, and
// never with the new tenant's autopay, lock or paid-through date; a unit
// leased from a later day is Moving In, not Off Market (12/27/2026).
import { narrow } from './pageFilters';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { combine, periodRange } from './model';
import { Collections, Units } from './OpsTabs';
import Lookup from './Lookup';

const lookup = vi.fn();
vi.mock('../api', () => ({ api: { facilityOpsLookup: (...a) => lookup(...a) } }));

const buckets = { d0_30: 0, d30_60: 0, d60_90: 0, d90_120: 0, d120_plus: 46000, unknown: 0 };
const debt = (tenant, amount, more) => ({ unit: 'A1', tenant, amount, oldest: 'd120_plus', buckets: { d120_plus: amount }, autoPay: false,
  overlocked: false, paidThrough: '', url: '', ...more });
const facility = {
  id: 'vc', shortName: 'Valley Center', asOf: '2026-12-27',
  units: { total: 10, rented: 7, vacant: 1, movingIn: 1, unavailable: 1 }, mailboxes: { total: 0 }, excludedUnits: 0,
  area: { total: 1000, rented: 700 },
  rent: { rentRoll: 100000, mailboxRentRoll: 0, streetRented: 0, vacantPotential: 0, belowStreetGap: 0, belowStreetCount: 0 },
  autoPay: 5, protected: 0,
  pastDue: { total: 46000, tenants: 2, buckets, rows: [debt('Otto Oldman', 45000, { movedOut: true }), debt('Tenant One', 1000, { paidThrough: '2026-11-30' })] },
  locks: { toPlace: [], toRemove: [], applied: 0 }, history: [], moves: { insMtd: 0, outsMtd: 0, movingOut: [], movingIn: [], daily: [] },
  rentChanges: { count: 0, lift: 0 }, unitTypes: [], belowStreet: [], offMarket: [],
  leads: { total: 0, open: 0, reserved: 0, converted: 0, rows: [] }, tasks: { open: 0, overdue: 0, rows: [] },
  payments: { collectedMtd: 0, daily: [], failed: [] },
};
const data = combine([facility]);
const range = periodRange('this-month', '2026-12-27');
const rowOf = (name) => within(screen.getByText(name).closest('tr'));

describe('a former tenant who still owes', () => {
  it('reads Moved out in place of the new tenant\'s details', () => {
    render(<Collections data={data} scope={[facility]} trend={[]} range={range} focus={null} go={vi.fn()} />);
    expect(rowOf('Otto Oldman').getByText('Moved out')).toBeTruthy();
    expect(rowOf('Otto Oldman').queryByText('Off')).toBeNull();
    expect(rowOf('Tenant One').getByText('11/30/2026')).toBeTruthy();
    expect(rowOf('Tenant One').getByText('Off')).toBeTruthy();
  });

  it('is not on the list of tenants to put on autopay', () => {
    render(<Collections data={narrow('collections', data, { autopay: ['off'] })} scope={[facility]} trend={[]} range={range} focus={null} go={vi.fn()} />);
    expect(screen.queryByText('Otto Oldman')).toBeNull();
    expect(screen.getByText('Tenant One')).toBeTruthy();
  });

  it('is found by the search, beside whoever has the unit now', async () => {
    const hit = { facility: 'Valley Center', facilityId: 'vc', unit: 'A1', type: '10x10', street: 0, rent: 0, paidThrough: '', moveIn: '', autoPay: false, overlocked: false };
    lookup.mockResolvedValue({ results: [
      { ...hit, status: 'moving-in', tenant: 'Nia New', moveIn: '2027-01-05', rent: 19000, balance: 0, url: 'https://x.test/1' },
      { ...hit, status: 'moved-out', tenant: 'Otto Oldman', balance: 45000, url: 'https://x.test/2' }] });
    render(<Lookup />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'a1' } });
    expect(await screen.findByText('Moved Out')).toBeTruthy();
    expect(screen.getByText('$450.00')).toBeTruthy();
    expect(screen.getByText('Moving In')).toBeTruthy();
    expect(screen.getByText('01/05/2027')).toBeTruthy();
    expect(screen.queryByText('Off Market')).toBeNull();
  });
});

it('a unit leased for later is said on Units & Pricing and opens the move-ins', () => {
  const go = vi.fn();
  render(<Units data={data} focus={null} go={go} />);
  fireEvent.click(screen.getByText('1 leased for a later move-in'));
  expect(go).toHaveBeenCalledWith('worklist', 'move-ins');
});
