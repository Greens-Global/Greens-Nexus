import { describe, it, expect } from 'vitest';
import { facilityName, facilityOptions, rowState, siteChoices, siteNames, splitIds, summaryLine } from './places.js';

// One Place (Neil, 12/05/2026): the pick lists a property's Details offer and
// the words the confirm screen says about each facility, work site and deal.

const PLACES = {
  facilities: [
    { id: 'f1', name: 'Greens Storage Temecula', holder: null },
    { id: 'f2', name: 'Greens Storage Fairfield', holder: { id: 'p2', name: 'Fairfield (East)' } },
    { id: 'f3', name: 'Greens Storage Murrieta', holder: { id: '', name: 'A property you cannot open', hidden: true } },
  ],
  workSites: [
    { id: 's1', name: 'Temecula Office', address: '41605 Elm St', holder: null },
    { id: 's2', name: 'Head Office', address: '', holder: { id: 'p9', name: 'HQ' } },
    { id: 's3', name: 'Yard', address: '', holder: { id: 'p1', name: 'Temecula' } },
  ],
};

describe('a property\'s pick lists', () => {
  it('offers its own facility and every one no other property holds', () => {
    expect(facilityOptions(PLACES, '', 'p1').map((o) => o.l)).toEqual(['Not Connected', 'Greens Storage Temecula']);
    expect(facilityOptions(PLACES, 'f2', 'p2').map((o) => o.l)).toEqual(['Not Connected', 'Greens Storage Temecula', 'Greens Storage Fairfield']);
  });

  it('keeps a connection it cannot name on the list, so the value reads right', () => {
    expect(facilityOptions({ facilities: [] }, 'f9', 'p1')).toEqual([{ v: '', l: 'Not Connected' }, { v: 'f9', l: 'Connected' }]);
    expect(facilityName(PLACES, 'f1')).toBe('Greens Storage Temecula');
    expect(facilityName(PLACES, '')).toBe('');
    expect(facilityName(null, 'f1')).toBe('Connected');
  });

  it('offers the work sites not chosen yet and not on another property', () => {
    expect(siteChoices(PLACES, [], 'p1').map((s) => s.id)).toEqual(['s1', 's3']);
    expect(siteChoices(PLACES, ['s1'], 'p1').map((s) => s.id)).toEqual(['s3']);
    expect(siteNames(PLACES, 's1, s3')).toBe('Temecula Office, Yard');
    expect(splitIds(' s1,,s1 , s2')).toEqual(['s1', 's2']);
  });
});

describe('the confirm screen\'s words', () => {
  it('says what is connected and never names a property the person cannot open', () => {
    expect(rowState({ property: { id: 'p1', name: 'Temecula' } })).toEqual({ state: 'connected', words: 'Connected to Temecula.', suggestion: null });
    expect(rowState({ property: { id: '', name: 'A property you cannot open', hidden: true } }).state).toBe('hidden');
  });

  it('offers the one match for a click and says what Nexus uses today', () => {
    const fit = { id: 'p1', name: 'Temecula', why: 'same name' };
    const s = rowState({ property: null, uses: { id: 'p1', name: 'Temecula' }, fits: [fit] });
    expect(s.state).toBe('confirm');
    expect(s.suggestion).toBe(fit);
    expect(s.words).toBe('Not confirmed yet. Nexus matches it to Temecula today - same name.');
    expect(rowState({ property: null, uses: null, fits: [fit] }).words).toBe('Suggested: Temecula - same name.');
  });

  it('suggests the lead property when the old match is one of its parcels', () => {
    const s = rowState({ property: null, uses: { id: 'p7', name: 'North Parcel' }, fits: [{ id: 'p1', name: 'Valley Center', why: 'same parcel number as its site model' }] });
    expect(s.suggestion.id).toBe('p1');
    expect(s.words).toBe('Not confirmed yet. Nexus matches it to North Parcel today. Suggested: Valley Center - same parcel number as its site model.');
  });

  it('never offers one click when several properties fit', () => {
    const s = rowState({ property: null, uses: { id: 'a', name: 'Fairfield (East)' },
      fits: [{ id: 'a', name: 'Fairfield (East)', why: 'x' }, { id: 'b', name: 'Fairfield (West)', why: 'x' }] });
    expect(s.state).toBe('several');
    expect(s.suggestion).toBeNull();
    expect(s.words).toBe('Fits 2 properties: Fairfield (East), Fairfield (West). Pick the right one. Nexus uses Fairfield (East) today.');
  });

  it('says so when nothing fits', () => {
    expect(rowState({ property: null, uses: null, fits: [] })).toEqual({ state: 'none', suggestion: null, words: 'No property found for it. Pick one, or leave it.' });
  });

  it('sums a list in one quiet line', () => {
    const rows = [
      { property: { id: 'p1', name: 'A' } },
      { property: null, uses: null, fits: [{ id: 'p2', name: 'B', why: 'same name' }] },
      { property: null, uses: null, fits: [{ id: 'p3', name: 'C', why: 'x' }, { id: 'p4', name: 'D', why: 'x' }] },
      { property: null, uses: null, fits: [] },
    ];
    expect(summaryLine(rows)).toBe('1 of 4 connected - 1 to confirm - 1 needs a pick - 1 with no property found');
    expect(summaryLine([])).toBe('');
  });
});
