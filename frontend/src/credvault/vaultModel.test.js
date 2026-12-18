import { describe, it, expect } from 'vitest';
import {
  healthFlags, healthTone, inCollection, sortCredentials, sentenceCounts, listLogins, matchesQuery, flagWords, rotationRows,
  parseSub, verifiedLabel, timeLeft, logMatches, rotationDaysLeft, suggestFacets, inFacet, companyNamesOf,
  defaultDept, withPick, pickOf, readDeptPick, writeDeptPick,
} from './vaultModel';

const me = 'olive@x.com';
const cred = (over = {}) => ({
  id: 'c1', name: 'Stripe', dept: 'Accounting', type: 'Password', tier: 'Standard', username: 'pay@x.com', url: '', note: '',
  owner: me, backupOwner: '', strength: 'strong', reused: false, rotatedDays: 10, rotationMax: 90,
  expiresInDays: null, access: 'owner', canReveal: true, canEdit: true, deletedAt: null, ...over,
});

describe('health', () => {
  it('is clean for a fresh strong password', () => {
    expect(healthFlags(cred())).toEqual([]);
    expect(healthTone(cred())).toBe('ok');
  });
  it('names what is wrong, worst first', () => {
    const flags = healthFlags(cred({ strength: 'weak', reused: true, rotatedDays: 95 }));
    expect(flags.map((f) => f.key)).toEqual(['weak', 'overdue', 'reused']);
    expect(healthTone(cred({ reused: true }))).toBe('warn');
    expect(healthTone(cred({ rotatedDays: 100 }))).toBe('bad');
  });
  it('warns ten days out and on the day', () => {
    expect(healthFlags(cred({ rotatedDays: 85 }))[0].label).toBe('Rotation Due in 5d');
    expect(healthFlags(cred({ rotatedDays: 90 }))[0].label).toBe('Rotation Due Today');
    expect(rotationDaysLeft(cred({ rotatedDays: 90 }))).toBe(0);
  });
  it('tracks a hard expiry', () => {
    expect(healthFlags(cred({ expiresInDays: 12 }))[0]).toMatchObject({ key: 'expiring', tone: 'warn' });
    expect(healthFlags(cred({ expiresInDays: -1 }))[0]).toMatchObject({ key: 'expired', tone: 'bad' });
  });
});

describe('collections', () => {
  const rows = [
    cred(), cred({ id: 'c2', name: 'Jira', dept: 'IT', owner: 'ben@x.com', access: 'shared', canEdit: false }),
    cred({ id: 'c3', name: 'Old', deletedAt: 1 }), cred({ id: 'c4', name: 'Weak', strength: 'weak', owner: 'ben@x.com', backupOwner: me }),
    cred({ id: 'c5', name: 'Hidden', owner: 'ben@x.com', access: 'request', canReveal: false, strength: 'weak' }),
  ];
  const ctx = { favorites: new Set(['c2']), myEmail: me };
  it('needs attention only counts what you can actually open', () => {
    expect(inCollection(rows[4], 'attention', ctx)).toBe(false);
    expect(inCollection(rows[3], 'attention', ctx)).toBe(true);
  });
  it('Mine matches the owner or backup owner whatever the case of the email', () => {
    expect(inCollection(cred({ owner: me.toUpperCase() }), 'mine', ctx)).toBe(true);
    expect(inCollection(cred({ owner: 'ben@x.com', backupOwner: me }), 'mine', { myEmail: me.toUpperCase() })).toBe(true);
    expect(inCollection(cred({ owner: 'ben@x.com' }), 'mine', ctx)).toBe(false);
    expect(inCollection(cred({ owner: '' }), 'mine', { myEmail: '' })).toBe(false);
  });
  it('the sentence counts each phrase over what the API returned', () => {
    expect(sentenceCounts(rows, me)).toEqual({ open: 3, mine: 2, shared: 1, attention: 1, nobackup: 2, locked: 1, trash: 1 });
  });
  it('search is the filter: every word typed is found somewhere on the login', () => {
    const nameOf = (e) => ({ 'ben@x.com': 'Ben Builder' }[e] || e);
    const names = (query, view = 'all') => listLogins(rows, { view, query, myEmail: me, nameOf }).sections.flatMap((s) => s.rows.map((c) => c.name));
    expect(names('jira')).toEqual(['Jira']);
    expect(names('ben builder')).toEqual(['Jira', 'Weak']);                 // the owner's name, not just the email
    expect(names('accounting weak')).toEqual(['Weak']);                     // department AND state
    expect(names('it password')).toEqual(['Jira']);                         // department AND type
    expect(names('critical')).toEqual([]);                                  // tier
    expect(matchesQuery({ ...rows[0], companyName: 'Greens Storage', siteName: 'Austin', tier: 'Critical' }, 'austin greens critical')).toBe(true);
    expect(listLogins(rows, { view: 'trash', myEmail: me }).sections[0].rows.map((c) => c.name)).toEqual(['Old']);
    // What I cannot open follows the search and never mixes with what I can.
    expect(listLogins(rows, { query: 'hidden', myEmail: me }).locked.map((c) => c.name)).toEqual(['Hidden']);
    expect(names('hidden')).toEqual([]);
  });
  it('reads Favorites, Recently Used, All with nothing typed - one flat list otherwise', () => {
    const g = listLogins(rows, { favorites: new Set(['c2']), recents: ['c4', 'c2', 'zzz'], myEmail: me });
    expect(g.sections.map((s) => [s.title, s.rows.map((c) => c.id)])).toEqual([['Favorites', ['c2']], ['Recently Used', ['c4']], ['All', ['c1']]]);
    expect(g.flat).toBe(false);
    expect(listLogins(rows, { myEmail: me }).sections.map((s) => s.title)).toEqual(['']);          // nothing starred or used: no headings
    const mine = listLogins(rows, { view: 'mine', favorites: new Set(['c2']), myEmail: me });
    expect(mine.flat).toBe(true);
    expect(mine.sections[0].rows.map((c) => c.name)).toEqual(['Stripe', 'Weak']);
    expect(listLogins(rows, { view: 'attention', myEmail: me }).sections[0].rows.map((c) => c.name)).toEqual(['Weak']);
    expect(listLogins(rows, { view: 'nobackup', myEmail: me }).sections[0].rows.map((c) => c.name)).toEqual(['Hidden', 'Stripe']);   // whatever I manage, openable or not
    expect(listLogins(rows, { view: 'shared', myEmail: me }).sections[0].rows.map((c) => c.name)).toEqual(['Jira']);
    expect(listLogins(rows, { sort: 'owner', myEmail: me }).flat).toBe(true);
  });
  it('a state reads as words, and the audit file lists what rotates next', () => {
    const late = cred({ rotatedDays: 102 });
    expect(healthFlags(late).map((f) => flagWords(f, late))).toEqual(['rotation 12 days overdue']);
    const soon = cred({ rotatedDays: 89, expiresInDays: 0 });
    expect(healthFlags(soon).map((f) => flagWords(f, soon))).toEqual(['rotation due in 1 day', 'expires today']);
    const out = rotationRows([cred({ name: 'Fresh', rotatedDays: 5 }), late, cred({ name: 'Hidden', rotatedDays: 200, canReveal: false })]);
    expect(out.map((r) => [r.Name, r['Days Left']])).toEqual([['Stripe', -12], ['Fresh', 85]]);
  });
  it('sorts by name, department, owner, rotation age and health', () => {
    const live = rows.filter((c) => !c.deletedAt);
    expect(sortCredentials(live, 'name')[0].name).toBe('Hidden');
    expect(sortCredentials(live, 'name').at(-1).name).toBe('Weak');
    expect(sortCredentials(live, 'health')[0].strength).toBe('weak');
    expect(sortCredentials(live, 'dept').at(-1).dept).toBe('IT');
  });
});

describe('deep links and labels', () => {
  it('reads every kind of sub', () => {
    expect(parseSub('cred-abc')).toEqual({ tab: 'vault', credId: 'abc', collection: null });
    expect(parseSub('approvals').tab).toBe('approvals');
    expect(parseSub('new')).toEqual({ tab: 'vault', credId: null, collection: null, create: true });   // the header's Create menu
    expect(parseSub('personal').tab).toBe('personal');
    expect(parseSub('trash')).toEqual({ tab: 'vault', credId: null, collection: 'trash' });
    expect(parseSub('')).toEqual({ tab: null, credId: null, collection: null });
  });
  it('says until when the identity check holds, in 12-hour time', () => {
    const until = new Date(2026, 9, 14, 14, 45).getTime();
    expect(verifiedLabel(until, until - 60000)).toBe('Verified until 2:45 PM');
    expect(verifiedLabel(until, until + 1)).toBe('');
  });
  it('formats time left', () => {
    expect(timeLeft(3900000)).toBe('1h 05m');
    expect(timeLeft(272000)).toBe('04:32');
    expect(timeLeft(-5)).toBe('00:00');
  });
  it('filters the activity log', () => {
    const e = { actor: 'Olive', cred: 'Stripe', dept: 'Accounting', action: 'Revealed', ts: new Date(2026, 9, 10).getTime() };
    expect(logMatches(e, { query: 'stripe' })).toBe(true);
    expect(logMatches(e, { action: 'Edited' })).toBe(false);
    expect(logMatches(e, { from: '2026-10-11' })).toBe(false);
    expect(logMatches(e, { to: '2026-10-10' })).toBe(true);
  });
});

// Narrow to one value (Ankush, 12/08/2026): what is typed offers the
// departments, companies and owners that match; a pick is an exact filter.
describe('narrowing to one value', () => {
  const nameOf = (e) => ({ 'olive@x.com': 'Olive Owner', 'ben@x.com': 'Ben Builder' }[e] || e);
  const rows = [
    cred({ id: 'a', name: 'Reddit Ads', dept: 'Marketing', companyNames: ['Greens'] }),
    cred({ id: 'b', name: 'Router', dept: 'IT', companyNames: ['Greens', 'Oversite'], owner: 'ben@x.com' }),
    cred({ id: 'c', name: 'GitHub', dept: 'IT', companyNames: ['Greens'], tier: 'Critical' }),
    cred({ id: 'd', name: 'Old', dept: 'IT', deletedAt: 5 }),
  ];
  it('offers the values that match what is typed, with their counts, never from the trash', () => {
    expect(suggestFacets(rows, 'it', nameOf).map((f) => [f.kind, f.label, f.count])).toEqual([['dept', 'IT', 2]]);
    expect(suggestFacets(rows, 'gre', nameOf).map((f) => [f.kind, f.label, f.count])).toEqual([['company', 'Greens', 3]]);
    expect(suggestFacets(rows, 'builder', nameOf).map((f) => [f.kind, f.value])).toEqual([['owner', 'ben@x.com']]);   // a later word of the name too
    expect(suggestFacets(rows, '', nameOf)).toEqual([]);
    expect(suggestFacets(rows, 'zzz', nameOf)).toEqual([]);
  });
  it('a picked value is exact: IT is the department, not every login with "it" in it', () => {
    const names = (opts) => listLogins(rows, { myEmail: me, nameOf, ...opts }).sections.flatMap((s) => s.rows.map((c) => c.name));
    expect(names({ query: 'it' })).toEqual(['GitHub', 'Reddit Ads', 'Router']);                 // the words alone find "Reddit" too
    expect(names({ facet: { kind: 'dept', value: 'IT' } })).toEqual(['GitHub', 'Router']);
    expect(names({ facet: { kind: 'company', value: 'Oversite' } })).toEqual(['Router']);       // any company the login is filed under
    expect(names({ facet: { kind: 'dept', value: 'IT' }, query: 'git' })).toEqual(['GitHub']);  // and the search still narrows inside it
    expect(inFacet(rows[0], null)).toBe(true);
  });
  it('sorted by department the list is one titled group per department', () => {
    const g = listLogins([...rows, cred({ id: 'e', name: 'Loose', dept: '' })], { sort: 'dept', myEmail: me, nameOf });
    expect(g.sections.map((s) => [s.title, s.rows.map((c) => c.name)])).toEqual([['IT', ['GitHub', 'Router']], ['Marketing', ['Reddit Ads']], ['No Department', ['Loose']]]);
    expect(g.sections.map((s) => s.dept)).toEqual(['IT', 'Marketing', '']);
  });
  it('names every company a login is filed under: its home, its company rows and its department rows', () => {
    const cos = { 'co-a': 'Greens', 'co-b': 'Oversite', 'co-c': 'GGCon' };
    expect(companyNamesOf({ companyId: 'co-a', audiences: [{ kind: 'department', value: 'co-a:IT' }, { kind: 'department', value: 'co-b:IT' }, { kind: 'company', value: 'co-c' }] }, cos))
      .toEqual(['Greens', 'Oversite', 'GGCon']);
    expect(companyNamesOf({ companyId: 'co-a', audiences: [{ kind: 'company', value: '' }] }, cos)).toEqual(['All Companies']);
    expect(companyNamesOf({ companyId: '', audiences: [{ kind: 'department', value: 'IT' }, { kind: 'person', value: 'ben@x.com' }] }, cos)).toEqual([]);
    expect(matchesQuery({ ...rows[1] }, 'oversite', nameOf)).toBe(true);                        // the search finds the second company
  });
});

describe('the department the list opens on (Neil, 12/18/2026)', () => {
  const r = (dept, canReveal = true, deletedAt = null) => ({ dept, canReveal, deletedAt });
  const rows = [r('IT'), r('IT'), r('Accounting'), r('Operations', false)];
  it('their own department, any case - but only one they can open a login in', () => {
    expect(defaultDept(rows, { mine: 'accounting' })).toBe('Accounting');
    expect(defaultDept(rows, { mine: 'Operations' })).toBe('');          // nothing there they can open: All Departments
    expect(defaultDept(rows, { mine: 'HR' })).toBe('');
    expect(defaultDept(rows, { mine: '' })).toBe('');
  });
  it('Administrators and Super Administrators open on All Departments', () => {
    expect(defaultDept(rows, { mine: 'IT', wide: true })).toBe('');
  });
  it('the last pick in this browser wins, All Departments included; a department gone from sight is All', () => {
    expect(defaultDept(rows, { mine: 'IT', stored: 'Accounting' })).toBe('Accounting');
    expect(defaultDept(rows, { mine: 'IT', stored: '' })).toBe('');
    expect(defaultDept(rows, { mine: 'IT', stored: 'Legal' })).toBe('');
    expect(defaultDept(rows, { wide: true, stored: 'Operations' })).toBe('Operations');
  });
  it('one department in sight: no pick at all', () => {
    expect(defaultDept([r('IT'), r('IT')], { mine: 'IT' })).toBe('');
  });
  it('kept per person', () => {
    expect(readDeptPick('a@x.com')).toBeNull();
    writeDeptPick('A@x.com', 'IT');
    expect(readDeptPick('a@x.com')).toBe('IT');
    expect(readDeptPick('b@x.com')).toBeNull();
    writeDeptPick('a@x.com', '');
    expect(readDeptPick('a@x.com')).toBe('');
    localStorage.clear();
  });
  it('a pick replaces only its own kind; one pick reads as it always has', () => {
    const co = { kind: 'company', value: 'Greens Global', label: 'Greens Global' };
    expect(withPick(null, 'dept', { value: 'IT' })).toEqual({ kind: 'dept', value: 'IT', label: 'IT' });
    const both = withPick(co, 'dept', { value: 'IT' });
    expect(both).toEqual([co, { kind: 'dept', value: 'IT', label: 'IT' }]);
    expect(pickOf(both, 'dept').value).toBe('IT');
    expect(withPick(both, 'dept', null)).toEqual(co);
    expect(withPick(co, 'company', null)).toBeNull();
    expect(inFacet({ dept: 'IT', companyNames: ['All Companies'] }, both)).toBe(true);   // open to every company
    expect(inFacet({ dept: 'IT', companyNames: ['GGCon'] }, both)).toBe(false);
  });
});
