// Passwords - the one list (Neil, 11/18/2026): what a row shows and does.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import LoginList from './LoginList';
import { healthByDept, auditRows, listLogins, siteOf, noteRecent } from './vaultModel';

const row = (over) => ({ id: 'c1', name: 'Wi-Fi', dept: 'IT', type: 'Password', tier: 'Standard', username: 'staff', url: '', owner: 'o@x.com', backupOwner: '',
  access: 'department', canReveal: true, canEdit: false, strength: 'strong', reused: false, rotatedDays: 10, rotationMax: 90, expiresInDays: null, sharedWith: 1, audiences: [], ...over });
const ROWS = [
  row(),
  row({ id: 'c2', name: 'GoDaddy', url: 'https://dcc.godaddy.com/x', username: 'dns', rotatedDays: 100, hasTotp: true }),
  row({ id: 'c3', name: 'Intacct', dept: 'Accounting', access: 'shared', grantUntil: Date.now() + 3600000 }),
  row({ id: 'c4', name: 'Chase', dept: 'Accounting', tier: 'Critical', access: 'request', canReveal: false, username: '' }),
  row({ id: 'c5', name: 'Ramp', dept: 'Accounting', access: 'view', canReveal: false, username: 'ap@x.com' }),
];

describe('helpers', () => {
  it('site host, recents list, health by department, audit rows without passwords', () => {
    expect(siteOf('https://www.chase.com/business')).toBe('chase.com');
    expect(siteOf('')).toBe('');
    expect(noteRecent('b', ['a', 'b', 'c'])).toEqual(['b', 'a', 'c']);
    const h = healthByDept(ROWS);
    expect(h.find((x) => x.dept === 'IT')).toMatchObject({ total: 2, overdue: 1, noBackup: 2 });
    expect(h.find((x) => x.dept === 'Accounting')).toMatchObject({ total: 3, critical: 1 });
    const a = auditRows(ROWS, (e) => e.split('@')[0]);
    expect(a[0]).toMatchObject({ Name: 'Wi-Fi', Owner: 'o', 'Who Can Open': 'Everyone in IT', Health: 'Healthy' });
    expect(Object.keys(a[0]).some((k) => /secret/i.test(k))).toBe(false);   // the Type column says Password; no value ever is one
    expect(JSON.stringify(a)).not.toMatch(/Corr3ct|secret_enc/);
  });
});

describe('LoginList', () => {
  const props = () => ({
    rows: ROWS, depts: ['IT', 'Accounting'], favorites: new Set(['c3']), recents: ['c2'], query: '', onQuery: vi.fn(), view: 'all', onView: vi.fn(), sort: 'name', onSort: vi.fn(),
    selectedId: null, now: Date.now(), nameOf: (e) => e, myEmail: 'me@x.com', done: '', clipLeft: 0, autoFocus: false,
    onOpen: vi.fn(), onCopyUser: vi.fn(), onCopyPassword: vi.fn(), onOpenSite: vi.fn(), onCopyCode: vi.fn(), onRequest: vi.fn(),
  });
  // The register (11/25/2026): a row's facts are cells of their own, so a computer lines them up as columns.
  it('a row carries its facts as cells; the heading row sorts with the same sorts as "..."', () => {
    const p = props();
    render(<LoginList {...p} rows={[...ROWS, row({ id: 'c6', name: 'Mine', owner: 'ME@x.com', siteName: 'Kyle', strength: 'weak' })]} />);
    const cell = (id, k) => document.querySelector(`[data-login="${id}"] .cv-c-${k}`);
    expect(['user', 'owner', 'state'].map((k) => cell('c2', k).textContent)).toEqual(['dns', 'o@x.com', 'rotation 10 days overdue']);
    expect(cell('c6', 'owner').textContent).toBe('You');                         // your own login says so, whatever the email's case
    expect(cell('c6', 'dept')).toBeNull();                                        // no Department column (Neil, 12/11/2026) - search finds it
    expect(cell('c6', 'state').querySelector('.tone-bad').textContent).toBe('weak password');
    fireEvent.click(document.querySelector('.cv-fold'));                          // the rows I cannot open are folded
    expect(cell('c1', 'owner').className).toContain('cv-wide');                  // a narrow row does not repeat the owner...
    expect(cell('c4', 'owner').className).not.toContain('cv-wide');              // ...except where you have to ask them
    expect(cell('c4', 'owner').textContent).toBe('owned by o@x.com');
    // the tier stands after the name (12/09/2026), so the Status cell is the state alone
    expect(document.querySelector('[data-login="c4"] .cv-l-tier').textContent).toBe('Critical');
    expect(cell('c4', 'state').textContent).toBe('Request Access');
    // a narrow row reads as one line: a separator only between facts that are there
    expect(document.querySelector('[data-login="c4"] .cv-l-cells').textContent).toBe('owned by o@x.com - Request Access');
    // nothing wrong with a login: Status says nothing (Neil, 12/11/2026), so the ones that need a hand stand out
    render(<LoginList {...p} rows={[row({ id: 'c9', name: 'Calm', owner: 'o@x.com', rotatedDays: 10, rotationMax: 90 })]} />);
    expect(cell('c9', 'state').textContent).toBe('');
    const head = within(document.querySelector('[data-head]'));
    expect(head.getAllByRole('button').map((b) => b.textContent)).toEqual(['Login', 'Owner', 'Status']);
    fireEvent.click(head.getByRole('button', { name: 'Owner' }));
    expect(p.onSort).toHaveBeenCalledWith('owner');
    fireEvent.click(head.getByRole('button', { name: 'Login' }));                 // the sort in force, pressed again, stays by name
    expect(p.onSort).toHaveBeenLastCalledWith('name');
  });

  // One list, A to Z, however long (Neil, 12/11/2026 - replaces Pranshu's 12/09/2026 folded
  // departments): search finds a login faster than opening a department did.
  it('a long list is one list A to Z, never folded by department; search narrows it', () => {
    const many = Array.from({ length: 24 }, (_, i) => row({ id: `m${i}`, name: `Login ${String(i).padStart(2, '0')}`, dept: i % 2 ? 'IT' : 'Ops', canEdit: true }));
    const g = listLogins(many, {});
    expect(g.folds).toBeFalsy();
    expect(g.sections.map((x) => x.key)).toEqual(['all']);
    const p = { ...props(), rows: many, favorites: new Set(), recents: [], onCheck: vi.fn(), onCheckAll: vi.fn() };
    const { rerender } = render(<LoginList {...p} />);
    expect(screen.queryByRole('button', { name: /^IT/ })).toBeNull();
    expect(document.querySelectorAll('[data-login]')).toHaveLength(24);
    expect([...document.querySelectorAll('[data-login]')].slice(0, 2).map((r) => r.dataset.login)).toEqual(['m0', 'm1']);
    rerender(<LoginList {...p} query="Login 23" />);
    expect([...document.querySelectorAll('[data-login]')].map((r) => r.dataset.login)).toEqual(['m23']);
  });

  // Neil, 11/18/2026 (kept 12/01/2026): the sentence is the menu on every width; no
  // rail of views or departments. Personal is a section of the same list, reached by
  // the sentence's last phrase, Personal Vault (Pranshu, 12/03/2026).
  it('the sentence is the menu; Personal Vault is its last phrase, no rail', () => {
    const p = props();
    const { rerender } = render(<LoginList {...p}><button type="button">Personal Section</button></LoginList>);
    expect(document.querySelector('[data-rail], .cv-rail, .cv-personal-btn')).toBeNull();
    const sentence = within(document.querySelector('[data-sentence]'));
    expect(sentence.getAllByRole('button').map((b) => b.textContent.trim())).toEqual(['3 you can open', '1 needs attention', 'Personal Vault']);   // the problems and the trash only (12/11/2026); a phrase at zero is not shown
    fireEvent.click(sentence.getByRole('button', { name: '1 needs attention' }));
    expect(p.onView).toHaveBeenCalledWith('attention');
    expect(screen.queryByRole('button', { name: 'Personal Section' })).toBeNull();    // company logins only
    fireEvent.click(sentence.getByRole('button', { name: 'Personal Vault' }));
    expect(p.onView).toHaveBeenCalledWith('personal');
    rerender(<LoginList {...p} view="personal"><button type="button">Personal Section</button></LoginList>);
    expect(screen.getByRole('button', { name: 'Personal Section' })).toBeTruthy();
    expect(document.querySelector('[data-login]')).toBeNull();                         // and nothing else
  });

  it('a site logo comes through our own cached copy first, never straight from an outside service', () => {
    render(<LoginList {...props()} />);
    const img = document.querySelector('[data-login="c2"] img.cv-site-icon');
    expect(img.getAttribute('src')).toMatch(/\/external-links\/icon\?d=dcc\.godaddy\.com$/);
    fireEvent.error(img);
    expect(document.querySelector('[data-login="c2"] img.cv-site-icon').getAttribute('src')).toMatch(/^https:\/\/icon\.horse\//);
  });

  it('reads Favorites, Recently Used, All; one leading button a row; the rest on the row too', () => {
    const p = props();
    render(<LoginList {...p} />);
    expect([...document.querySelectorAll('.cv-sec')].map((h) => h.textContent)).toEqual(['Favorites', 'Recently Used', 'All']);
    expect(document.querySelector('[data-sentence]').textContent).toBe('3 you can open - 1 needs attention');
    // No site: the row's one button copies the password.
    const wifi = within(document.querySelector('[data-login="c1"]'));
    expect(wifi.getByRole('button', { name: 'Copy password for Wi-Fi' }).textContent).toMatch(/Copy$/);
    fireEvent.click(wifi.getByRole('button', { name: 'Copy password for Wi-Fi' }));
    expect(p.onCopyPassword).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
    fireEvent.click(wifi.getByRole('button', { name: 'Copy username for Wi-Fi' }));
    expect(p.onCopyUser).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
    expect(wifi.queryByRole('button', { name: 'Open Wi-Fi' })).toBeNull();
    // A site: Open leads; User, Password and Code are the quiet extras.
    const dns = within(document.querySelector('[data-login="c2"]'));
    expect(dns.getAllByRole('button').slice(1).map((b) => [b.textContent.trim(), b.className.includes('is-x')])).toEqual([['User', true], ['Password', true], ['Code', true], ['Open', false]]);
    fireEvent.click(dns.getByRole('button', { name: 'Open GoDaddy' }));
    expect(p.onOpenSite).toHaveBeenCalledWith(expect.objectContaining({ id: 'c2' }));
    fireEvent.click(dns.getByRole('button', { name: 'Copy code for GoDaddy' }));
    expect(p.onCopyCode).toHaveBeenCalledWith(expect.objectContaining({ id: 'c2' }));
    expect(dns.getByText('rotation 10 days overdue').className).toContain('tone-bad');
    expect(within(document.querySelector('[data-login="c3"]')).getByText(/shared with you, .* left/)).toBeTruthy();
    // What I cannot open is folded; opened, it offers Request Access and no copy buttons.
    expect(screen.queryByText('Chase')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Not shared with you/ }));
    const chase = within(document.querySelector('[data-login="c4"]'));
    fireEvent.click(chase.getByRole('button', { name: 'Request access to Chase' }));
    expect(p.onRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 'c4' }));
    expect(chase.queryByRole('button', { name: /Copy password/ })).toBeNull();
    expect(screen.getByText(/ap@x.com/)).toBeTruthy();                           // view only still shows the username
    fireEvent.click(screen.getByRole('button', { name: 'Wi-Fi details' }));
    expect(p.onOpen).toHaveBeenCalledWith('c1');
    fireEvent.click(screen.getByRole('button', { name: '1 needs attention' }));
    expect(p.onView).toHaveBeenCalledWith('attention');
  });
  it('says so when nothing can be opened, shows the clipboard countdown and the sort in force', () => {
    const { rerender } = render(<LoginList {...props()} rows={[]} />);
    expect(screen.getByText('Nothing you can open yet')).toBeTruthy();
    rerender(<LoginList {...props()} clipLeft={12} verified="Verified until 3:40 PM" sort="rotated" />);
    expect(screen.getByText('Clipboard clears in 12s')).toBeTruthy();
    expect(screen.getByText('Verified until 3:40 PM')).toBeTruthy();
    expect(screen.getByText(/sorted by oldest rotation/)).toBeTruthy();
    expect(document.querySelectorAll('.cv-sec')).toHaveLength(0);                // a sorted list is flat
  });
  it('Select Several puts a box on what I may edit and a line to move them to the trash', () => {
    const p = { ...props(), rows: [row({ canEdit: true }), ROWS[1]], selecting: true, checked: new Set(['c1']), onCheck: vi.fn(), onTrashChecked: vi.fn(), onDoneSelecting: vi.fn() };
    render(<LoginList {...p} />);
    expect(screen.getAllByRole('checkbox').map((b) => b.getAttribute('aria-label'))).toEqual(['Clear the selection', 'Select Wi-Fi']);   // the heading's box, then mine - GoDaddy is not mine to edit
    expect(document.querySelector('[data-selecting]').textContent).toMatch(/^1 selected/);
    fireEvent.click(screen.getByRole('button', { name: /Move to Trash/ }));
    expect(p.onTrashChecked).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(p.onDoneSelecting).toHaveBeenCalled();
  });

  // Ankush, 12/08/2026: "filters are hard to find" and "need a bulk edit option".
  it('offers what the words typed can narrow to; a pick is said beside the sentence with Clear', () => {
    const p = { ...props(), query: 'acc', onFacet: vi.fn() };
    const { rerender } = render(<LoginList {...p} />);
    const box = screen.getByRole('combobox', { name: 'Search logins' });
    expect(screen.queryByRole('option')).toBeNull();                              // only while the box has the cursor
    fireEvent.focus(box);
    const opt = screen.getByRole('option');
    expect(opt.textContent).toBe('DepartmentAccounting3 logins');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(opt.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(box, { key: 'Enter' });                                     // Enter on a suggestion picks it, not the first login
    expect(p.onFacet).toHaveBeenCalledWith({ kind: 'dept', value: 'Accounting', label: 'Accounting' });
    expect(p.onQuery).toHaveBeenCalledWith('');
    expect(p.onOpen).not.toHaveBeenCalled();
    rerender(<LoginList {...p} query="" facet={{ kind: 'dept', value: 'Accounting', label: 'Accounting' }} />);
    expect(document.querySelector('[data-facet]').textContent).toBe('Department: Accounting - 1 login - Clear');   // Intacct is the one I can open there
    expect(document.querySelector('[data-login="c1"]')).toBeNull();
    fireEvent.click(within(document.querySelector('[data-facet]')).getByRole('button', { name: 'Clear' }));
    expect(p.onFacet).toHaveBeenLastCalledWith(null);
  });
  it('Department stands on the first line, every department with its count, and narrows like a search pick (Neil, 12/18/2026)', () => {
    const p = { ...props(), onFacet: vi.fn() };
    const { rerender } = render(<LoginList {...p} />);
    const pick = document.querySelector('[data-dept-pick]');
    const trigger = within(pick).getByRole('button', { name: /All Departments/ });
    fireEvent.click(trigger);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['All Departments', 'Accounting3', 'IT2']);
    fireEvent.click(screen.getByRole('option', { name: /Accounting/ }));
    expect(p.onFacet).toHaveBeenCalledWith({ kind: 'dept', value: 'Accounting', label: 'Accounting' });
    rerender(<LoginList {...p} facet={{ kind: 'dept', value: 'Accounting', label: 'Accounting' }} />);
    expect(within(document.querySelector('[data-dept-pick]')).getByRole('button').textContent).toMatch(/^Accounting/);
    fireEvent.click(within(document.querySelector('[data-dept-pick]')).getByRole('button'));
    fireEvent.click(screen.getByRole('option', { name: /All Departments/ }));
    expect(p.onFacet).toHaveBeenLastCalledWith(null);
    // Not on the Personal section or the Trash, nor with one department only
    rerender(<LoginList {...p} view="trash" />);
    expect(document.querySelector('[data-dept-pick]')).toBeNull();
    rerender(<LoginList {...p} rows={ROWS.filter((r) => r.dept === 'IT')} />);
    expect(document.querySelector('[data-dept-pick]')).toBeNull();
  });
  it('Company stands beside Department once the logins are at two companies; the two picks hold together (Neil, 12/18/2026)', () => {
    const rows = [
      row({ id: 'g1', name: 'Uhaul', dept: 'Accounting', companyNames: ['Greens Global'] }),
      row({ id: 'g2', name: 'Bank', dept: 'Accounting', companyNames: ['GGCon'] }),
      row({ id: 'g3', name: 'Wi-Fi', dept: 'IT', companyNames: ['Greens Global'] }),
      row({ id: 'g4', name: 'Zoom', dept: 'IT', companyNames: ['All Companies'] }),
    ];
    const p = { ...props(), rows, favorites: new Set(), recents: [], onFacet: vi.fn() };
    const { rerender } = render(<LoginList {...p} />);
    fireEvent.click(within(document.querySelector('[data-company-pick]')).getByRole('button', { name: /All Companies/ }));
    // a login open to every company counts in each
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['All Companies', 'GGCon2', 'Greens Global3']);
    fireEvent.click(screen.getByRole('option', { name: /Greens Global/ }));
    expect(p.onFacet).toHaveBeenLastCalledWith({ kind: 'company', value: 'Greens Global', label: 'Greens Global' });
    // picking a department keeps the company
    const both = [{ kind: 'company', value: 'Greens Global', label: 'Greens Global' }, { kind: 'dept', value: 'Accounting', label: 'Accounting' }];
    rerender(<LoginList {...p} facet={both[0]} />);
    fireEvent.click(within(document.querySelector('[data-dept-pick]')).getByRole('button'));
    fireEvent.click(screen.getByRole('option', { name: /Accounting/ }));
    expect(p.onFacet).toHaveBeenLastCalledWith(both);
    rerender(<LoginList {...p} facet={both} />);
    expect(document.querySelector('[data-facet]').textContent).toBe('Company: Greens Global, Department: Accounting - 1 login - Clear');
    expect([...document.querySelectorAll('[data-login]')].map((r) => r.dataset.login)).toEqual(['g1']);
    // one company in sight: no Company picker
    rerender(<LoginList {...p} rows={rows.filter((r) => r.id !== 'g2')} facet={null} />);
    expect(document.querySelector('[data-company-pick]')).toBeNull();
  });
  it('a search inside a picked department says how many more are elsewhere, and Show All widens it', () => {
    const p = { ...props(), onFacet: vi.fn() };
    const { rerender } = render(<LoginList {...p} query="go" facet={{ kind: 'dept', value: 'Accounting', label: 'Accounting' }} />);
    const line = document.querySelector('[data-outside]');
    expect(line.textContent).toBe('1 more in another department - Show All');
    fireEvent.click(within(line).getByRole('button', { name: 'Show All' }));
    expect(p.onFacet).toHaveBeenLastCalledWith(null);
    rerender(<LoginList {...p} query="" facet={{ kind: 'dept', value: 'Accounting', label: 'Accounting' }} />);
    expect(document.querySelector('[data-outside]')).toBeNull();          // nothing typed: nothing to say
  });
  it('sorted by department it reads as one group per department, and a heading narrows to it', () => {
    const p = { ...props(), sort: 'dept', favorites: new Set(), recents: [], onFacet: vi.fn() };
    render(<LoginList {...p} />);
    expect([...document.querySelectorAll('.cv-sec')].map((h) => h.textContent)).toEqual(['Accounting1', 'IT2']);
    fireEvent.click(screen.getByRole('button', { name: 'IT' }));
    expect(p.onFacet).toHaveBeenCalledWith({ kind: 'dept', value: 'IT', label: 'IT' });
  });
  it('a box on every row I may edit; ticking some turns the sentence into Edit and Move to Trash', () => {
    const rows = [row({ canEdit: true }), row({ id: 'c7', name: 'Canva', canEdit: true }), ROWS[1]];
    const p = { ...props(), rows, checked: new Set(['c1']), onCheck: vi.fn(), onCheckAll: vi.fn(), onEditChecked: vi.fn(), onTrashChecked: vi.fn(), onDoneSelecting: vi.fn() };
    render(<LoginList {...p} />);                                                 // not in Select Several: the boxes are there anyway
    expect(document.querySelector('[data-sentence]')).toBeTruthy();                // the sentence stays; the bar is its own, at the bottom
    expect(document.querySelector('[data-selecting]').textContent).toMatch(/^1 selected/);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Canva' }));
    expect(p.onCheck).toHaveBeenCalledWith('c7');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select every login shown' }));
    expect(p.onCheckAll).toHaveBeenCalledWith(['c7', 'c1'], true);                // by name: Canva, Wi-Fi - never GoDaddy
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(p.onEditChecked).toHaveBeenCalled();
  });
  it('ticks outlast a search, and the bar says when some are no longer in view', () => {
    const rows = [row({ canEdit: true }), row({ id: 'c7', name: 'Canva', canEdit: true })];
    const p = { ...props(), rows, checked: new Set(['c1', 'c7']), onCheck: vi.fn(), onTrashChecked: vi.fn(), onDoneSelecting: vi.fn() };
    const { rerender } = render(<LoginList {...p} />);
    expect(document.querySelector('[data-selecting] strong').textContent).toBe('2 selected');
    rerender(<LoginList {...p} query="canva" />);                                 // Wi-Fi is ticked but not shown
    expect(document.querySelector('[data-selecting] strong').textContent).toBe('2 selected - 1 not in view');
  });
  it('has no Company column, whatever companies are in sight (12/11/2026: search and the picks find them)', () => {
    render(<LoginList {...props()} rows={[row({ companyNames: ['Greens', 'Oversite', 'GGCon'] }), row({ id: 'c8', name: 'Zoom', companyNames: ['Greens'] })]} />);
    expect(document.querySelector('.cv-c-co')).toBeNull();
    expect(document.querySelector('[data-head]').textContent).not.toMatch(/Company|Department/);
  });
  it('an empty list offers New Login to someone who may add one', () => {
    const onNew = vi.fn();
    const { rerender } = render(<LoginList {...props()} rows={[]} onNew={onNew} />);
    fireEvent.click(screen.getByRole('button', { name: 'New Login' }));
    expect(onNew).toHaveBeenCalled();
    rerender(<LoginList {...props()} rows={[]} />);
    expect(screen.queryByRole('button', { name: 'New Login' })).toBeNull();
  });
});
