// One Person (Neil, 12/05/2026): who an asset's typed manager name is in People.
import { describe, it, expect } from 'vitest';
import { findPeople, isManagerLabel, matchPerson, personByEmail, personLine } from './managerPeople.js';

const PEOPLE = [
  { email: 'jordan@x.com', name: 'Jordan Avery', title: 'Site Lead', department: 'Operations' },
  { email: 'sam1@x.com', name: 'Sam Lee', title: 'Manager' },
  { email: 'sam2@x.com', name: 'Sam Lee', title: 'Technician' },
  { email: 'guest@y.com', name: 'Gil Guest', external: true },
];

describe('managerPeople', () => {
  it('knows the manager fields by their label, however it is written', () => {
    expect(isManagerLabel('PM / Asset Manager')).toBe(true);
    expect(isManagerLabel('Assigned to / Operator')).toBe(true);
    expect(isManagerLabel('General Contractor')).toBe(false);
  });

  it('offers the ONE person of exactly that name, and nobody when two share it', () => {
    expect(matchPerson('  jordan   AVERY ', PEOPLE)?.email).toBe('jordan@x.com');
    expect(matchPerson('Sam Lee', PEOPLE)).toBeNull();
    expect(matchPerson('Jordan', PEOPLE)).toBeNull();
    expect(matchPerson('Gil Guest', PEOPLE)).toBeNull();          // never an outside guest
    expect(matchPerson('', PEOPLE)).toBeNull();
  });

  it('finds people by the words typed and reads a row in one line', () => {
    expect(findPeople('sam', PEOPLE).map((p) => p.email)).toEqual(['sam1@x.com', 'sam2@x.com']);
    expect(findPeople('s', PEOPLE)).toEqual([]);
    expect(findPeople('gil', PEOPLE)).toEqual([]);
    expect(personByEmail('JORDAN@x.com', PEOPLE)?.name).toBe('Jordan Avery');
    expect(personLine(PEOPLE[0])).toBe('Site Lead, Operations');
  });
});
