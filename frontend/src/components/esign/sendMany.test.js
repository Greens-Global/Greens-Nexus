import { describe, it, expect } from 'vitest';
import { parsePeople, addPeople, personOk, kindOf, titleFor, MAX_PEOPLE } from './sendMany';

// Send To Many (Neil, 12/01/2026): the list's rules.
describe('parsePeople', () => {
  it('reads commas, tabs, angle brackets and a bare email', () => {
    const { people, skipped } = parsePeople([
      'Name, Email, Unit',
      'Jordan Avery, jordan.avery@example.com, Unit 214',
      'Marcus Lee\tmarcus.lee@example.com\tUnit 118',
      'Elena Ruiz <Elena.Ruiz@Example.com>',
      'sam.okafor@example.com',
      'unit 122\twei.chen@example.com\tWei Chen',
      'No email on this line',
      '',
    ].join('\n'));
    expect(people).toEqual([
      { name: 'Jordan Avery', email: 'jordan.avery@example.com', note: 'Unit 214' },
      { name: 'Marcus Lee', email: 'marcus.lee@example.com', note: 'Unit 118' },
      { name: 'Elena Ruiz', email: 'elena.ruiz@example.com', note: '' },
      { name: 'Sam Okafor', email: 'sam.okafor@example.com', note: '' },
      { name: 'unit 122', email: 'wei.chen@example.com', note: 'Wei Chen' },
    ]);
    expect(skipped).toEqual(['No email on this line']);
  });
});

describe('addPeople', () => {
  it('keeps one row per email and says what it left out', () => {
    const start = [{ name: 'Jordan Avery', email: 'jordan.avery@example.com', note: '' }];
    const out = addPeople(start, [{ name: 'J. Avery', email: 'JORDAN.AVERY@example.com' }, { name: 'Marcus Lee', email: 'marcus.lee@example.com', note: 'Unit 118' }]);
    expect(out.list.map(p => p.email)).toEqual(['jordan.avery@example.com', 'marcus.lee@example.com']);
    expect([out.added, out.repeats, out.over]).toEqual([1, 1, 0]);
    expect(start).toHaveLength(1);
  });
  it('keeps a note that a repeat brings for a row that had none', () => {
    const out = addPeople([{ name: 'Jordan Avery', email: 'jordan.avery@example.com', note: '' }], [{ name: 'Jordan Avery', email: 'jordan.avery@example.com', note: 'Unit 214' }]);
    expect(out.list).toEqual([{ name: 'Jordan Avery', email: 'jordan.avery@example.com', note: 'Unit 214' }]);
    expect(out.added).toBe(0);
  });
  it('stops at the cap', () => {
    const many = Array.from({ length: MAX_PEOPLE + 5 }, (_, i) => ({ name: `P ${i}`, email: `p${i}@example.com` }));
    const out = addPeople([], many);
    expect(out.list).toHaveLength(MAX_PEOPLE);
    expect(out.over).toBe(5);
  });
});

describe('the small rules', () => {
  it('needs a name and a real email', () => {
    expect(personOk({ name: 'A', email: 'a@b.co' })).toBe(true);
    expect(personOk({ name: '', email: 'a@b.co' })).toBe(false);
    expect(personOk({ name: 'A', email: 'a@b' })).toBe(false);
  });
  it('signs a teammate inside Nexus and anyone else on a link', () => {
    const emps = [{ workEmail: 'Priya@greensglobal.com' }];
    expect(kindOf('priya@greensglobal.com', emps)).toBe('internal');
    expect(kindOf('tenant@example.com', emps)).toBe('external');
  });
  it('names each envelope by its note', () => {
    expect(titleFor('Rate Change Addendum', { note: 'Unit 214' })).toBe('Rate Change Addendum - Unit 214');
    expect(titleFor('Rate Change Addendum', { note: '' })).toBe('Rate Change Addendum');
  });
});
