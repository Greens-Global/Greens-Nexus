import { describe, it, expect, vi } from 'vitest';
import { searchPeople, groupByDepartment, buildTree, chainUp, myTeam, vCardOf, csvOf, downloadDirectoryCsv, presenceOf, splitTree, inheritedDivision, divisionNames, NO_DEPARTMENT, offsetFromViewer } from './lib';

const P = (email, name, dept, mgr = '', role = '') => ({
  email, name, firstName: name.split(' ')[0], lastName: name.split(' ')[1] || '', department: dept, managerEmail: mgr,
  departmentRole: role, jobTitle: 'Analyst', companyName: 'Co', location: 'Escondido Office',
});
const bo = P('bo@x', 'Bo Boss', 'Accounting', '', 'lead');
const sam = P('sam@x', 'Sam Staff', 'Accounting', 'bo@x');
const lee = P('lee@x', 'Lee Leave', 'IT', 'bo@x');
const kim = P('kim@x', 'Kim Kay', '', 'sam@x');
const ALL = [sam, lee, bo, kim];

describe('directory helpers', () => {
  it('matches every word anywhere and ranks name prefixes first', () => {
    expect(searchPeople(ALL, 'acc sam').map((p) => p.email)).toEqual(['sam@x']);
    expect(searchPeople(ALL, 'escondido').length).toBe(4);
    expect(searchPeople(ALL, 'b')[0].email).toBe('bo@x');       // "Bo" before "Bo"-less matches
    expect(searchPeople(ALL, '')).toBe(ALL);
  });

  it('groups by department A-Z, people A-Z by name (leads too), no-department last', () => {
    const g = groupByDepartment(ALL);
    expect(g.map((x) => x.name)).toEqual(['Accounting', 'IT', NO_DEPARTMENT]);
    expect(g[0].people.map((p) => p.email)).toEqual(['bo@x', 'sam@x']);
    const zed = P('zed@x', 'Zed Able', 'accounting', '', 'lead');          // a lead, and another company's casing
    const amy = P('amy@x', 'Amy Zulu', 'Accounting');
    const g2 = groupByDepartment([...ALL, zed, amy]);
    expect(g2[0].name).toBe('Accounting');
    expect(g2[0].people.map((p) => p.email)).toEqual(['amy@x', 'bo@x', 'sam@x', 'zed@x']);
  });

  it('builds the reporting tree and survives a manager cycle', () => {
    const tree = buildTree(ALL);
    expect(tree.length).toBe(1);
    expect(tree[0].person.email).toBe('bo@x');
    expect(tree[0].children.map((n) => n.person.email)).toEqual(['lee@x', 'sam@x']);
    expect(tree[0].children[1].children[0].person.email).toBe('kim@x');
    const a = { ...P('a@x', 'A A', 'X', 'b@x') };
    const b = { ...P('b@x', 'B B', 'X', 'a@x') };
    const cyc = buildTree([a, b]);
    const walk = (n) => [n.person.email, ...n.children.flatMap(walk)];
    expect(cyc.flatMap(walk).sort()).toEqual(['a@x', 'b@x']);   // both placed, nobody twice, no hang
    expect(chainUp(kim, new Map(ALL.map((p) => [p.email, p]))).map((p) => p.email)).toEqual(['sam@x', 'bo@x']);
  });

  it('splits the chart into trees and the people not connected to one', () => {
    const solo = P('solo@x', 'Sol Solo', 'Ops');                       // no manager at all
    const outside = P('out@x', 'Ozzy Out', 'Ops', 'nobody@elsewhere');   // manager the viewer cannot see
    const top = { ...P('top@x', 'Zoe Top', 'Ops'), jobTitle: 'Managing Principal' };   // the top by design, team or not
    const { trees, loose } = splitTree(buildTree([...ALL, solo, outside, top]));
    expect(trees.map((t) => t.person.email)).toEqual(['bo@x', 'top@x']);
    expect(loose.map((p) => p.email).sort()).toEqual(['out@x', 'solo@x']);
  });

  it('inherits a division from the nearest tagged manager, as the People chart does', () => {
    const head = { ...bo, division: 'Finance' };
    const people = [head, sam, lee, kim];
    const byEmail = new Map(people.map((p) => [p.email, p]));
    expect(divisionNames(people)).toEqual(['Finance']);
    expect(inheritedDivision(kim, byEmail)).toBe('Finance');           // kim -> sam -> bo (Finance)
    expect(inheritedDivision(head, byEmail)).toBe('Finance');
    const stranger = P('zed@x', 'Zed Zee', 'IT');
    expect(inheritedDivision(stranger, new Map([...byEmail, [stranger.email, stranger]]))).toBe('');
    const a = P('a@x', 'A A', 'X', 'b@x'), b = P('b@x', 'B B', 'X', 'a@x');   // a cycle must not hang
    expect(inheritedDivision(a, new Map([[a.email, a], [b.email, b]]))).toBe('');
  });

  it('my team is my manager, my peers and my reports', () => {
    expect(myTeam(sam, ALL).map((p) => p.email).sort()).toEqual(['bo@x', 'kim@x', 'lee@x']);
  });

  it('maps Teams presence to a dot and a label', () => {
    expect(presenceOf({ availability: 'Available', activity: 'Available' })).toEqual({ color: '#16a34a', label: 'Available' });
    expect(presenceOf({ availability: 'Busy', activity: 'InACall' })).toEqual({ color: '#dc2626', label: 'On a Call' });
    expect(presenceOf({ availability: 'Available', activity: 'Available', outOfOffice: true }).label).toBe('Out of Office');
    expect(presenceOf({ availability: 'Offline', activity: 'OutOfOffice' }).label).toBe('Out of Office');
    expect(presenceOf({ availability: 'DoNotDisturb', activity: 'Presenting' }).label).toBe('Presenting');
    expect(presenceOf({ availability: 'Away', activity: 'Away' }).label).toBe('Away');
    expect(presenceOf({ availability: 'PresenceUnknown' }).label).toBe('Offline');
    expect(presenceOf(null)).toBeNull();
  });

  it('exports a vCard and CSV with escaping', () => {
    const other = [{ kind: 'Work Mobile', number: '+1 (555) 010-0142' }];
    expect(vCardOf({ ...bo, otherPhones: other })).toContain('TEL;TYPE=CELL,WORK,VOICE:+1 (555) 010-0142');
    expect(csvOf([{ ...bo, otherPhones: other }])).toContain('Work Mobile +1 (555) 010-0142');
    const v = vCardOf({ ...bo, mobile: '(760) 555-0101', companyName: 'Greens, Inc' });
    expect(v).toContain('FN:Bo Boss');
    expect(v).toContain('ORG:Greens\\, Inc;Accounting');
    expect(v).toContain('TEL;TYPE=CELL,VOICE:+1 (760) 555-0101');   // the one way a number is shown (Neil, 12/29/2026)
    // The person's country reads ten bare digits; a number that is not understood stays as stored.
    expect(vCardOf({ ...bo, mobile: '9876543210', officePhone: '760-555-0100 x12', country: 'IN' })).toContain('TEL;TYPE=CELL,VOICE:+91 98765 43210');
    expect(vCardOf({ ...bo, mobile: '9876543210', officePhone: '760-555-0100 x12', country: 'IN' })).toContain('TEL;TYPE=WORK,VOICE:760-555-0100 x12');
    const csv = csvOf([{ ...sam, jobTitle: 'Analyst, Sr' }]);
    expect(csv.split('\r\n')[1]).toContain('"Analyst, Sr"');
  });

  // The one guarded writer (operations/csv.js): nothing a spreadsheet would
  // run as a formula, and the file marked so Excel reads accents.
  it('writes the CSV through the guarded writer', async () => {
    expect(csvOf([bo]).split('\r\n')[0]).toBe('Name,Title,Department,Company,Email,Work Phone,Mobile,Other Numbers,Reports To,Office,City,State,Country');
    const row = (p) => csvOf([p]).split('\r\n')[1];
    expect(row({ ...sam, jobTitle: '=HYPERLINK("http://x","Analyst")' })).toContain(`"'=HYPERLINK(""http://x"",""Analyst"")"`);
    expect(row({ ...sam, department: '@SUM(A1)' })).toContain(",'@SUM(A1),");
    // A number is written the one way it is shown (Neil, 12/29/2026), so it
    // starts with "+": every digit stays, behind the apostrophe.
    expect(row({ ...sam, mobile: '+919876543210' })).toContain(",'+91 98765 43210,");
    expect(row({ ...sam, mobile: '+1 (760) 555-0101' })).toContain(",'+1 (760) 555-0101,");
    expect(row({ ...sam, mobile: '(760) 555-0101', officePhone: '760-555-0100' })).toContain(",'+1 (760) 555-0100,'+1 (760) 555-0101,");
    expect(row({ ...sam, mobile: '9876543210', country: 'IN' })).toContain(",'+91 98765 43210,");   // by the person's country
    expect(row({ ...sam, mobile: '555-0101', officePhone: '760-555-0100 x12' })).toContain(',760-555-0100 x12,555-0101,');   // not understood: left alone
    expect(row({ ...sam, name: 'José Müller' })).toMatch(/^José Müller,/);

    // The download itself starts with the UTF-8 mark, then the same text.
    const blobs = [];
    const realCreate = URL.createObjectURL, realRevoke = URL.revokeObjectURL;
    URL.createObjectURL = (b) => { blobs.push(b); return 'blob:x'; };
    URL.revokeObjectURL = () => {};
    const names = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { names.push(this.download); });
    try {
      downloadDirectoryCsv('directory-2026-12-29.csv', [{ ...sam, name: 'José Müller', mobile: '+919876543210' }]);
    } finally { click.mockRestore(); URL.createObjectURL = realCreate; URL.revokeObjectURL = realRevoke; }
    expect(names).toEqual(['directory-2026-12-29.csv']);
    const bytes = new Uint8Array(await new Promise((done) => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsArrayBuffer(blobs[0]); }));
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    expect(text).toContain("José Müller,Analyst,Accounting,Co,sam@x,,'+91 98765 43210,");
  });
});

// Hours apart read as hours and minutes, never "5.5h" (Neil, 11/04/2026).
describe('offsetFromViewer', () => {
  it('says hours and minutes apart from a viewer on UTC', () => {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions;
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function () { return { ...real.call(this), timeZone: 'UTC' }; });
    const at = new Date('2026-11-04T12:00:00Z');
    try {
      expect(offsetFromViewer('Asia/Kolkata', at)).toBe('+5h 30m');
      expect(offsetFromViewer('Asia/Kathmandu', at)).toBe('+5h 45m');
      expect(offsetFromViewer('America/New_York', at)).toBe('-5h');
      expect(offsetFromViewer('UTC', at)).toBe('');
    } finally { spy.mockRestore(); }
  });

  // People review, 12/29/2026: the day of the month is not part of it, so a
  // month end (India already on the 1st while Pacific is on the 31st) reads
  // the same as any other day.
  const asViewer = (zone, run) => {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions;
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function () { return { ...real.call(this), timeZone: zone }; });
    try { run(); } finally { spy.mockRestore(); }
  };
  it('reads the same across a month end, from either side', () => {
    asViewer('America/Los_Angeles', () => {
      expect(offsetFromViewer('Asia/Kolkata', new Date('2026-12-15T20:00:00Z'))).toBe('+13h 30m');   // 12/15, noon Pacific
      expect(offsetFromViewer('Asia/Kolkata', new Date('2026-12-31T20:00:00Z'))).toBe('+13h 30m');   // 12/31 noon Pacific, 01/01 in India
      expect(offsetFromViewer('Asia/Kolkata', new Date('2026-11-30T20:00:00Z'))).toBe('+13h 30m');   // a 30-day month
      expect(offsetFromViewer('Asia/Kolkata', new Date('2027-02-28T20:00:00Z'))).toBe('+13h 30m');   // a 28-day month
      expect(offsetFromViewer('Asia/Kolkata', new Date('2026-07-31T19:00:00Z'))).toBe('+12h 30m');   // daylight time, a 31-day month
      expect(offsetFromViewer('America/New_York', new Date('2026-12-31T20:00:00Z'))).toBe('+3h');
      expect(offsetFromViewer('America/Los_Angeles', new Date('2026-12-31T20:00:00Z'))).toBe('');    // the same clock
    });
    asViewer('Asia/Kolkata', () => {
      // 01/01 at 1:30 AM in India is still 12/31 at noon in California.
      expect(offsetFromViewer('America/Los_Angeles', new Date('2026-12-31T20:00:00Z'))).toBe('-13h 30m');
      expect(offsetFromViewer('America/Los_Angeles', new Date('2026-12-01T02:00:00Z'))).toBe('-13h 30m');   // the 1st in India, 11/30 in California
      expect(offsetFromViewer('Asia/Kolkata', new Date('2026-12-31T20:00:00Z'))).toBe('');
    });
  });
  it('says nothing for a zone it cannot read or one more than 14 hours away', () => {
    asViewer('America/Los_Angeles', () => {
      expect(offsetFromViewer('Not/A_Zone', new Date('2026-12-31T20:00:00Z'))).toBe('');
      expect(offsetFromViewer('Pacific/Kiritimati', new Date('2026-12-31T20:00:00Z'))).toBe('');   // 22 hours ahead
    });
  });
});
