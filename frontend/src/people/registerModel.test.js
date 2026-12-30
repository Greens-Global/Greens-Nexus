import { describe, it, expect } from 'vitest';
import { stateWords, subLine, registerLookups, sortPeople, sentenceCounts, walkOf, peopleCsv, personSub, personOfSub, COLUMNS } from './registerModel';

// The People register's rules (Neil, 12/27/2026).
const person = (o) => ({ status: 'active', identityType: 'internal', employmentType: 'full_time', company: 'co1', ...o });
const PEOPLE = [
  person({ id: 'a', firstName: 'Ana', lastName: 'Ash', workEmail: 'ana@x.com', department: 'Operations', startDate: '2020-03-01', location: 'Vista' }),
  person({ id: 'b', firstName: 'Bo', lastName: 'Birch', workEmail: 'bo@x.com', managerEmail: 'ANA@x.com', employmentType: 'contractor', startDate: '2024-01-15' }),
  person({ id: 'c', firstName: 'Cy', lastName: 'Cole', workEmail: 'cy@x.com', managerEmail: 'ana@x.com', department: 'Accounting',
    probation: { status: 'in_probation', endDate: '2027-01-09', ending: true } }),
  person({ id: 'd', firstName: 'Dee', lastName: 'Dunn', workEmail: 'dee@out.com', identityType: 'guest', company: '', externalCompany: 'Acme', jobTitle: 'Advisor' }),
  person({ id: 'e', firstName: 'Eli', lastName: 'Elm', workEmail: 'eli@x.com', status: 'offboarded', statusLog: [{ to: 'offboarded', effectiveDate: '2026-08-05' }] }),
  person({ id: 'f', firstName: 'Flo', lastName: 'Fir', workEmail: 'flo@x.com', probation: { status: 'passed' }, paperwork: 'Paperwork not done', scheduledExit: { lastDay: '2027-01-15' } }),
];
const x = registerLookups({ people: PEOPLE, entityName: (id) => (id === 'co1' ? 'Greens Co' : ''), checklists: { a: [{ checklistId: 'k', kindLabel: 'Onboarding', done: 3, total: 12, overdue: 2 }] } });

describe('what a row says', () => {
  it('says nothing about someone with nothing going on', () => {
    expect(stateWords(PEOPLE[1])).toEqual([]);
  });
  it('says each thing in words, the pressing ones first, dates the US way', () => {
    expect(x.stateOf(PEOPLE[5]).map(s => [s.words, s.tone])).toEqual([['Leaving 01/15/2027', 'live'], ['Paperwork not done', 'bad']]);
    expect(x.stateOf(PEOPLE[2])).toEqual([{ key: 'probation', tone: 'warn', words: 'Probation ends 01/09/2027' }]);
    expect(x.stateOf(PEOPLE[0])[0]).toMatchObject({ words: 'Onboarding 3 of 12, 2 late', tone: 'bad', open: 'checklists' });
  });
  it('someone who left says when, and nothing else', () => {
    expect(stateWords({ ...PEOPLE[4], paperwork: 'x', scheduledExit: { lastDay: '2027-01-01' } })).toEqual([{ key: 'left', words: 'Left 08/05/2026' }]);
  });
  it('someone who left twice says the latest time - the status log is newest first (People review, 12/29/2026)', () => {
    const twice = { ...PEOPLE[4], statusLog: [
      { to: 'offboarded', effectiveDate: '2026-11-20' },
      { to: 'onboarding', effectiveDate: '' },
      { to: 'offboarded', effectiveDate: '2025-03-14' },
    ] };
    expect(stateWords(twice)).toEqual([{ key: 'left', words: 'Left 11/20/2026' }]);
  });
  it('a role change waiting opens the decision, and says whose move it is', () => {
    expect(stateWords(PEOPLE[1], { pendingRole: { toRoleName: 'Site Manager', canDecide: true } })[0])
      .toMatchObject({ open: 'role', tone: 'warn', words: 'Role change to Site Manager waits on you' });
  });
  it('external is said in the line under the name, in words', () => {
    expect(subLine(PEOPLE[3])).toBe('Advisor, external');
    expect(subLine({ identityType: 'guest' })).toBe('External');
    expect(subLine(PEOPLE[1])).toBe('No job title');
  });
});

describe('the lookups', () => {
  it('names the company (an external their own) and the manager, whatever the case of the address', () => {
    expect(x.companyOf(PEOPLE[0])).toBe('Greens Co');
    expect(x.companyOf(PEOPLE[3])).toBe('Acme');
    expect(x.managerOf(PEOPLE[1])).toBe('Ana Ash');
    expect(x.managerOf(PEOPLE[0])).toBe('');
  });
});

describe('sorting', () => {
  const names = (rows) => rows.map(e => e.firstName);
  it('by name to start with', () => {
    expect(names(sortPeople([...PEOPLE].reverse(), { key: 'name', dir: 1 }, x))).toEqual(['Ana', 'Bo', 'Cy', 'Dee', 'Eli', 'Flo']);
  });
  it('a blank sorts last whichever way the column runs', () => {
    expect(names(sortPeople(PEOPLE, { key: 'department', dir: 1 }, x)).slice(0, 2)).toEqual(['Cy', 'Ana']);
    expect(names(sortPeople(PEOPLE, { key: 'department', dir: -1 }, x)).slice(0, 2)).toEqual(['Ana', 'Cy']);
    expect(names(sortPeople(PEOPLE, { key: 'started', dir: -1 }, x)).slice(0, 2)).toEqual(['Bo', 'Ana']);
  });
  it('Status brings the people with something going on to the top, the red ones first', () => {
    expect(names(sortPeople(PEOPLE, { key: 'state', dir: 1 }, x)).slice(0, 4)).toEqual(['Ana', 'Cy', 'Flo', 'Eli']);
  });
  it('an unknown column falls back to the name', () => {
    expect(names(sortPeople(PEOPLE, { key: 'nope', dir: 1 }, x))[0]).toBe('Ana');
  });
  it('every column has a heading in Title Case words', () => {
    for (const c of COLUMNS) expect(c.label).toMatch(/^[A-Z][a-z]+( [A-Z][a-z]+)*$/);
  });
});

describe('the sentence', () => {
  it('counts each way to narrow the list', () => {
    expect(sentenceCounts(PEOPLE)).toMatchObject({ current: 5, employee: 3, contractor: 1, external: 1, probation: 1, probationEnding: 1, probationPassed: 1,
      probationPast: 0, leaving: 1, paperwork: 1, onboarding: 0, inactive: 1 });
  });
  it('follows the search and the two pickers', () => {
    expect(sentenceCounts(PEOPLE, { departments: ['Accounting'] })).toMatchObject({ current: 1, employee: 1, probation: 1, inactive: 0 });
    expect(sentenceCounts(PEOPLE, { companies: ['co1'] })).toMatchObject({ current: 4, external: 0 });
    expect(sentenceCounts(PEOPLE, { search: ' eli ' })).toMatchObject({ current: 0, inactive: 1 });
  });
  it('counts only who the list shows when it carries another filter (People review, 12/29/2026)', () => {
    // The More Details field filter: the list keeps Vista only, so the sentence does too.
    const keep = (e) => e.location === 'Vista';
    expect(sentenceCounts(PEOPLE, { keep })).toMatchObject({ current: 1, employee: 1, contractor: 0, external: 0, probation: 0, inactive: 0 });
    // It narrows with the search and the pickers, never in place of them.
    expect(sentenceCounts(PEOPLE, { keep, departments: ['Accounting'] })).toMatchObject({ current: 0 });
    // Anything that is not a function changes nothing.
    expect(sentenceCounts(PEOPLE, { keep: null })).toMatchObject({ current: 5, inactive: 1 });
  });
});

describe('walking the list', () => {
  it('knows where a person stands and the way to the next', () => {
    const opened = [];
    const w = walkOf(PEOPLE, 'b', (id) => opened.push(id));
    expect([w.index, w.total]).toEqual([1, 6]);
    w.onNext(); w.onPrev();
    expect(opened).toEqual(['c', 'a']);
  });
  it('has no way past either end, and no walker for someone not in the list', () => {
    expect(walkOf(PEOPLE, 'a', () => {}).onPrev).toBeNull();
    expect(walkOf(PEOPLE, 'f', () => {}).onNext).toBeNull();
    expect(walkOf(PEOPLE, 'zz', () => {})).toBeNull();
  });
});

describe('the export and the address', () => {
  it('writes who they are and how to reach them - never pay', () => {
    const csv = peopleCsv([{ ...PEOPLE[1], jobTitle: 'The "Fixer"', compensation: { base: 99 }, bank: [{ n: 1 }] }], x, () => 'Active');
    const [head, row] = csv.split('\n');
    expect(head).toBe('"Name","Job Title","Department","Company","Reports To","Work Email","Mobile Phone","Location","Start Date","Status"');
    expect(row).toBe('"Bo Birch","The ""Fixer""","","Greens Co","Ana Ash","bo@x.com","","","01/15/2024","Active"');
    expect(csv).not.toMatch(/99|bank|compensation/);
  });
  it('a person has an address inside People', () => {
    expect(personSub('e1')).toBe('hr-p:e1');
    expect(personOfSub('hr-p:e1')).toBe('e1');
    for (const sub of ['hr-people', 'hr-probation-e1', '', undefined]) expect(personOfSub(sub)).toBe('');
  });
});
