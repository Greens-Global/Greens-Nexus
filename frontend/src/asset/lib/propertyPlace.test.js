// The words the property page says about its place (One Place, merge 2).
import { describe, expect, it } from 'vitest';
import {
  adsOver, adsWords, hasConnections, listingWords, onSiteState, onSiteSummary, operationsWords, siteWords, taskDue,
} from './propertyPlace.js';

describe('operationsWords', () => {
  it('says the units as a sentence, with US dates', () => {
    const w = operationsWords({ unitsTotal: 1480, unitsRented: 1212, unitsVacant: 260, unitsUnavailable: 8, pastDueTenants: 9, occupancyPct: 82, asOf: '2026-12-04' });
    expect(w.rented).toBe('1,212 of 1,480 units rented (82%)');
    expect(w.rest).toBe('260 vacant, 8 unavailable');
    expect(w.pastDue).toBe('9 tenants past due');
    expect(w.asOf).toBe('From Cubby, as of 12/04/2026');
  });
  it('leaves out a line with nothing to say', () => {
    const w = operationsWords({ unitsTotal: 10, unitsRented: 10, unitsVacant: 0, unitsUnavailable: 0, pastDueTenants: 0, occupancyPct: 100, asOf: '' });
    expect([w.rest, w.pastDue, w.asOf]).toEqual(['', '', '']);
    expect(operationsWords({ pastDueTenants: 1, unitsTotal: 1, unitsRented: 1 }).pastDue).toBe('1 tenant past due');
  });
  it('has nothing to say before the first snapshot', () => {
    expect(operationsWords({ unitsTotal: 0 }).rented).toBe('');
    expect(operationsWords(null).rented).toBe('');
  });
});

describe('who is on site', () => {
  it('sums up in one quiet line', () => {
    expect(onSiteSummary({ here: 2, scheduled: 3 })).toBe("2 here now - 3 on today's schedule");
    expect(onSiteSummary({ here: 0, scheduled: 1 })).toBe("1 on today's schedule");
    expect(onSiteSummary({ here: 0, scheduled: 0 })).toBe('');
  });
  it('says each person in 12-hour time', () => {
    expect(onSiteState({ state: 'in', start: '08:00', end: '16:30' })).toBe('Here now, scheduled 8:00 AM - 4:30 PM');
    expect(onSiteState({ state: 'in', start: '', end: '' })).toBe('Here now');
    expect(onSiteState({ state: 'break', start: '', end: '' })).toBe('On break');
    expect(onSiteState({ state: 'scheduled', start: '12:00', end: '20:00' })).toBe('Scheduled 12:00 PM - 8:00 PM');
  });
  it('joins site names like a sentence', () => {
    expect(siteWords(['Temecula Office'])).toBe('Temecula Office');
    expect(siteWords(['A', 'B', 'C'])).toBe('A, B and C');
  });
});

describe('taskDue', () => {
  const today = new Date(2026, 11, 5);
  it('says a due date the US way and an overdue one in days', () => {
    expect(taskDue({ dueOn: '2026-12-08', overdue: false }, today)).toEqual({ text: 'Due 12/08/2026', overdue: false });
    expect(taskDue({ dueOn: '2026-12-02', overdue: true }, today)).toEqual({ text: '3 days overdue', overdue: true });
    expect(taskDue({ dueOn: '2026-12-04', overdue: true }, today).text).toBe('1 day overdue');
    expect(taskDue({ dueOn: '', overdue: false }, today).text).toBe('No due date');
  });
});

describe('marketing', () => {
  it('says the listing and the month of ads', () => {
    expect(listingWords({ rating: 4.8, reviews: 212 })).toBe('4.8 stars from 212 reviews');
    expect(listingWords({ rating: 5, reviews: 1 })).toBe('5.0 stars from 1 review');
    expect(listingWords({ rating: 0, reviews: 0 })).toBe('No reviews yet');
    expect(adsWords({ campaigns: 1, month: '2026-12', spend: 150.75, budget: 1200 })).toBe('$150.75 of $1,200.00 spent in December - 1 campaign');
    expect(adsWords({ campaigns: 2, month: '2026-12', spend: 80, budget: 0 })).toBe('$80.00 spent in December, no budget set - 2 campaigns');
    expect(adsWords(null)).toBe('');
  });
  it('knows a month over its budget, never one with no budget', () => {
    expect(adsOver({ spend: 1300, budget: 1200 })).toBe(true);
    expect(adsOver({ spend: 100, budget: 1200 })).toBe(false);
    expect(adsOver({ spend: 100, budget: 0 })).toBe(false);
  });
});

describe('hasConnections', () => {
  it('is quiet for a property connected to nothing', () => {
    expect(hasConnections({ company: { id: 'c', name: 'Co' }, entity: null, facility: null, workSites: [], deals: null })).toBe(false);
    expect(hasConnections({ facility: { id: 'f', name: 'F' }, workSites: [] })).toBe(true);
    expect(hasConnections({ workSites: [{ id: 's', name: 'S' }] })).toBe(true);
    expect(hasConnections(null)).toBe(false);
  });
});
