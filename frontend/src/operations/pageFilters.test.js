import { describe, it, expect } from 'vitest';
import { narrow } from './pageFilters';

// The totals, the chart's bars and the rows must always agree after a filter.
const row = (o) => ({ amount: 100, oldest: 'd30_60', buckets: { d30_60: 100 }, autoPay: false, overlocked: false, movedOut: false, ...o });
const DATA = {
  pastDue: { total: 450, tenants: 3, buckets: {}, rows: [
    row({ unit: 'A1' }), row({ unit: 'A2', autoPay: true, amount: 200, buckets: { d30_60: 150, d0_30: 50 } }),
    row({ unit: 'A3', movedOut: true, oldest: 'd120_plus', amount: 150, buckets: { d120_plus: 150 } })] },
  unitTypes: [{ name: '5x10', kind: 'storage', total: 10, rented: 8, vacant: 2, unavailable: 0, movingIn: 0, vacantPotential: 200 },
    { name: '10x10', kind: 'storage', total: 5, rented: 5, vacant: 0, unavailable: 0, movingIn: 0, vacantPotential: 0 }],
  belowStreet: [{ type: '5x10', rent: 80, street: 100 }, { type: '10x10', rent: 90, street: 100 }],
  offMarket: [{ type: '5x10', reason: 'REPAIRS_REQUIRED' }], units: {}, area: { total: 9, rented: 9 }, rent: { rentRoll: 1 },
  tasks: { open: 2, overdue: 1, rows: [{ title: 'x', overdue: true }, { title: 'y', overdue: false }] },
};

describe('Operations page filters', () => {
  it('leaves the figures alone when nothing is picked', () => {
    expect(narrow('collections', DATA, {})).toBe(DATA);
    expect(narrow('collections', DATA, { age: [] })).toBe(DATA);
  });
  it('Collections: rows, total, tenants and buckets are counted from the same tenants', () => {
    const { pastDue } = narrow('collections', DATA, { age: ['d30_60'] });
    expect([pastDue.rows.length, pastDue.tenants, pastDue.total]).toEqual([2, 2, 300]);
    expect([pastDue.buckets.d30_60, pastDue.buckets.d0_30, pastDue.buckets.d120_plus]).toEqual([250, 50, 0]);
    expect(Object.values(pastDue.buckets).reduce((a, b) => a + b, 0)).toBe(pastDue.total);
  });
  it('Collections: an age lists everyone who owes something that old, as the chart bar counts it', () => {
    const { pastDue } = narrow('collections', DATA, { age: ['d0_30'] });
    expect(pastDue.rows.map((r) => r.unit)).toEqual(['A2']);          // oldest 31-60, with some under 30
    expect(pastDue.chart).toMatchObject({ d0_30: 50, d30_60: 250, d120_plus: 150 });   // the chart keeps every age to pick from
    expect(pastDue.buckets).toMatchObject({ d0_30: 50, d30_60: 150, d120_plus: 0 });
  });
  it('Collections: a store that reports no tenants keeps its money under an age, and is named as left out of a tenant filter', () => {
    const d = { ...DATA, pastDue: { ...DATA.pastDue, total: 950, buckets: { d0_30: 50, d30_60: 750, d120_plus: 150 } } };   // 500 more at 31-60, no rows
    const aged = narrow('collections', d, { age: ['d30_60'] }).pastDue;
    expect([aged.total, aged.buckets.d30_60, aged.unlisted]).toEqual([800, 750, 0]);
    expect(aged.chart).toMatchObject({ d0_30: 50, d30_60: 750, d120_plus: 150 });
    expect(narrow('collections', d, { age: ['d120_plus'] }).pastDue.total).toBe(150);
    const auto = narrow('collections', d, { autopay: ['on'] }).pastDue;
    expect([auto.total, auto.unlisted]).toEqual([200, 500]);
  });
  it('Collections: a former tenant is neither on autopay nor off it', () => {
    expect(narrow('collections', DATA, { autopay: ['off'] }).pastDue.rows.map((r) => r.unit)).toEqual(['A1']);
    expect(narrow('collections', DATA, { who: ['former'] }).pastDue.rows.map((r) => r.unit)).toEqual(['A3']);
  });
  it('Units: a unit type narrows the units, the tenants under street and their gap', () => {
    const d = narrow('units', DATA, { type: ['5x10'] });
    expect([d.units.total, d.units.vacant, d.belowStreet.length, d.rent.belowStreetCount, d.rent.belowStreetGap, d.rent.vacantPotential]).toEqual([10, 2, 1, 1, 20, 200]);
  });
  it('Units: off market follows the reason picked, and mailboxes are counted when they are all that was picked', () => {
    const d = { ...DATA, units: { total: 20, vacant: 2, unavailable: 9 }, unitTypes: [...DATA.unitTypes, { name: 'Box', kind: 'mailbox', total: 30, rented: 20, vacant: 10, unavailable: 0, movingIn: 0, vacantPotential: 90 }] };
    expect(narrow('units', d, { reason: ['REPAIRS_REQUIRED'] }).units).toEqual({ total: 20, vacant: 2, unavailable: 1 });
    expect(narrow('units', d, { type: ['5x10'], reason: ['REPAIRS_REQUIRED'] }).units.unavailable).toBe(1);
    expect(narrow('units', d, { type: ['Box'] }).units).toMatchObject({ total: 30, vacant: 10 });
    expect(narrow('units', d, { type: ['Box', '5x10'] }).units).toMatchObject({ total: 10, vacant: 2 });
  });
  it('Facility Tasks: the open and overdue counts follow Task Due', () => {
    expect(narrow('worklist', DATA, { due: ['open'] }).tasks).toMatchObject({ open: 1, overdue: 0 });
  });
});
