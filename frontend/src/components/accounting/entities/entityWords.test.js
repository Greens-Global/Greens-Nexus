import { describe, it, expect } from 'vitest';
import { lookLikePerson, peopleOf, isPerson, stateName } from './entityWords';

// People are entities too (Neil, 12/17/2026): the names in the books that read
// as a person or a married couple, and only those, are offered to be marked.
describe('lookLikePerson', () => {
  it('reads the people in our books as people', () => {
    expect(lookLikePerson('Rajesh & Darshana Kadakia')).toBe('joint');
    expect(lookLikePerson('Neil & Archana Kadakia')).toBe('joint');
    expect(lookLikePerson('Shivani & Nicholas Hawkins')).toBe('joint');
    expect(lookLikePerson('Rajesh Kadakia')).toBe('individual');
    expect(lookLikePerson('Vani Kadakia')).toBe('individual');
    expect(lookLikePerson('Aarna Desai')).toBe('individual');
  });

  it('never reads a company as a person', () => {
    ['Greens Global, Inc.', 'Darshana R. Kadakia MD Inc.', 'Greens Family Limited Partnership', 'Verdant Corporation Pvt. Ltd.', 'CLPL', 'GVDC',
      'GGCon Private Limited', 'Greens Austin, LLC.', 'Oversite Inv1, LLC.', 'Valley Center Inv 1, LLC.', 'MCD Service, Inc.', 'Greens Heritage, LLC.',
      'Gurudev Family Limited Partnership', 'Oversite Management, Inc.']
      .forEach((n) => expect(lookLikePerson(n)).toBe(''));
  });
});

describe('peopleOf', () => {
  it('names each person of a couple with the shared last name', () => {
    expect(peopleOf('Neil & Archana Kadakia', 'joint')).toEqual(['Neil Kadakia', 'Archana Kadakia']);
    expect(peopleOf('Rajesh Kadakia', 'individual')).toEqual(['Rajesh Kadakia']);
  });
});

describe('words', () => {
  it('knows a person and names a state', () => {
    expect(isPerson('joint')).toBe(true);
    expect(isPerson('individual')).toBe(true);
    expect(isPerson('llc_multi')).toBe(false);
    expect(stateName('CA')).toBe('California');
    expect(stateName('IN')).toBe('IN');
  });
});
