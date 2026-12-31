import { describe, it, expect } from 'vitest';
import { ACTIONS, GROUPS, TOP, TOP_FILL, layoutActions, findActions, visibleActions } from './quickCreate';

// The header's Quick Actions (Neil, 11/12/2026): the list and its layout.
describe('ACTIONS', () => {
  it('offers Fill a Form landing on Workday form:pick, under Request', () => {
    // Forms & Checklists (Neil, 11/02/2026): beside the other asks.
    const row = ACTIONS.find((it) => it.key === 'form');
    expect(row).toMatchObject({ group: 'request', label: 'Fill a Form', module: 'myhr', go: ['timeclock', 'form:pick'] });
  });

  it('lands Sheet, Daily Log and Report a Problem on their modules\' own flows, and Announcement on its composer (Neil, 11/14/2026)', () => {
    const by = (k) => ACTIONS.find((it) => it.key === k);
    expect(by('sheet')).toMatchObject({ group: 'new', module: 'documents', go: ['documents', 'documents-new-sheet'] });
    expect(by('daily-log')).toMatchObject({ group: 'new', module: 'ops', jobsite: true, go: ['ops', 'construction-activity:log'] });
    expect(by('report-problem')).toMatchObject({ group: 'request', module: 'tickets', go: ['tickets', 'report-problem'] });
    expect(by('announcement')).toMatchObject({ group: 'send', module: 'dashboard', tier: 'administrator', compose: 'announcement' });
  });

  it('shows a tier row only to that tier, and Daily Log only to someone on a jobsite', () => {
    const base = { can: (t) => t === 'employee', myGrantedModules: new Map([['documents', 'editor']]), canAccessModule: () => true };
    const keys = (role) => visibleActions(role).map((it) => it.key);
    expect(keys(base)).not.toContain('announcement');
    expect(keys({ ...base, can: () => true })).toContain('announcement');
    expect(keys(base)).not.toContain('daily-log');
    expect(keys({ ...base, onJobsite: true })).toContain('daily-log');
  });

  it('offers New Deal only to someone who may start one in Underwriting (the grant at Editor, or an Administrator)', () => {
    expect(ACTIONS.find((it) => it.key === 'deal')).toMatchObject({ group: 'new', module: 'underwriting', level: 'editor', go: ['underwriting', 'uw-deals:new'] });
    const rank = { viewer: 1, editor: 2, full: 3 };
    const role = (level, admin = false) => {
      const granted = new Map(level ? [['underwriting', level]] : []);
      return { can: (t) => admin || t === 'employee', myGrantedModules: granted,
        canAccessModule: (m, minRole, min) => admin || (rank[granted.get(m)] || 0) >= rank[min] };
    };
    const has = (r) => visibleActions(r).some((it) => it.key === 'deal');
    expect([has(role('')), has(role('viewer')), has(role('editor')), has(role('full')), has(role('', true))]).toEqual([false, false, true, true, true]);
  });

  it('keeps three groups, and every action sits in one of them (Scan a Tag alone stands on its own) with a way to start', () => {
    expect(GROUPS.map((g) => g.label)).toEqual(['New', 'Request', 'Send']);
    const groups = new Set(GROUPS.map((g) => g.key));
    ACTIONS.forEach((it) => {
      expect(it.key === 'scan' ? it.group === '' : groups.has(it.group), it.key).toBe(true);
      expect(!!(it.compose || it.run || it.go || it.sheet), it.key).toBe(true);
      expect(it.label && it.short, it.key).toBeTruthy();
    });
    expect(new Set(ACTIONS.map((it) => it.key)).size).toBe(ACTIONS.length);
    [...TOP, ...TOP_FILL].forEach((k) => expect(ACTIONS.some((it) => it.key === k), k).toBe(true));
  });

  it('the top row is New Task, New Ticket, New Note, New Board (Neil, 11/12/2026)', () => {
    const { tiles, rows } = layoutActions(ACTIONS.filter((it) => !['scan', 'journal-entry'].includes(it.key)));
    expect(tiles.map((t) => t.label)).toEqual(['New Task', 'New Ticket', 'New Note', 'New Board']);
    expect(rows.map((r) => r.label)).toEqual(['New', 'Request', 'Send']);
    expect(rows[1].hint).toBe('Time Off, Reimbursement, Purchase Request, Item, Fill a Form, Time Sheet Fix, Report a Problem');
    expect(rows[0].hint).toBe('Task, Ticket, Note, Board, Document, Sheet, Daily Log, Deal');
    expect(rows[2].hint).toBe('Email, Event, Kudos, Announcement');
  });

  it('Journal Entry is first for the people who may write to Intacct, and in nobody else\'s list (Neil, 12/30/2026)', () => {
    // The highest tier with Accounting at Full, but without the access: not offered.
    const top = { can: () => true, myGrantedModules: new Map([['accounting', 'full'], ['intacct-post', 'viewer']]), canAccessModule: () => true };
    const has = (r) => visibleActions(r).some((it) => it.key === 'journal-entry');
    expect([has(top), has({ ...top, canPostEntries: 'yes' }), has({ ...top, canPostEntries: true })]).toEqual([false, false, true]);
    // Without Accounting there is nowhere for it.
    expect(has({ can: (t) => t === 'employee', myGrantedModules: new Map(), canAccessModule: () => false, canPostEntries: true })).toBe(false);
    const { tiles, rows } = layoutActions(visibleActions({ ...top, canPostEntries: true }));
    expect(tiles.map((t) => t.label)).toEqual(['Journal Entry', 'New Task', 'New Ticket', 'New Note']);
    expect(rows[0].hint).toMatch(/^Journal Entry, Task, Ticket, Note, Board/);
    expect(findActions(visibleActions(top), 'journal')).toEqual([]);
    // An entry is written on a computer.
    const mm = window.matchMedia;
    window.matchMedia = (q) => ({ matches: q.includes('640'), addEventListener() {}, removeEventListener() {} });
    try { expect(has({ ...top, canPostEntries: true })).toBe(false); } finally { window.matchMedia = mm; }
  });

  it('offers Scan a Tag only where there is a camera, never to a guest, as its own row first under the tiles (Neil, 12/11/2026)', () => {
    expect(ACTIONS.find((it) => it.key === 'scan')).toMatchObject({ group: '', label: 'Scan a Tag', module: 'inventory', internal: true, camera: true, sheet: 'scan' });
    const base = { can: (t) => t === 'employee', myGrantedModules: new Map([['inventory', 'viewer']]), canAccessModule: () => true };
    const has = (r) => visibleActions(r).some((it) => it.key === 'scan');
    expect([has(base), has({ ...base, canScan: true }), has({ ...base, canScan: true, isExternal: true })]).toEqual([false, true, false]);
    const { rows } = layoutActions(visibleActions({ ...base, can: () => true, canScan: true }));
    expect(rows.map((r) => (r.kind === 'group' ? r.label : r.item.label))).toEqual(['Scan a Tag', 'New', 'Request', 'Send']);
  });

  it('lays out what a person has: the row fills, a group of one is its action, a covered group is left out', () => {
    const only = (...keys) => ACTIONS.filter((it) => keys.includes(it.key));
    // No Tasks: the next thing they can start takes the fourth place.
    expect(layoutActions(only('ticket', 'note', 'board', 'form', 'item')).tiles.map((t) => t.key)).toEqual(['ticket', 'note', 'board', 'form']);
    // New holds nothing the top row does not; Request is one action; Send is a choice.
    const { rows } = layoutActions(only('task', 'ticket', 'note', 'board', 'item', 'email', 'event'));
    expect(rows.map((r) => (r.kind === 'group' ? r.label : r.item.label))).toEqual(['Request an Item', 'Send']);
    // Four or fewer actions: the top row is the whole menu.
    expect(layoutActions(only('note', 'board', 'email')).rows).toEqual([]);
    expect(layoutActions([])).toEqual({ tiles: [], rows: [] });
  });
});

// The header search answers with the same actions (11/13/2026).
describe('findActions', () => {
  const labels = (q, items = ACTIONS) => findActions(items, q).map((h) => h.item.label);

  it('names an action by the words of its name, whatever their order or case', () => {
    expect(labels('time off')).toEqual(['Request Time Off']);
    expect(labels('Off Time')).toEqual(['Request Time Off']);
    expect(labels('new ticket')).toEqual(['New Ticket']);
    expect(labels('kud')).toEqual(['Give Kudos']);
    expect(labels('request item')).toEqual(['Request an Item']);
    expect(labels('event')).toEqual(['New Event']);
  });

  it('is plain: no guesses, no small words, two characters at least, three rows at most', () => {
    expect(labels('expense')).toEqual([]);
    expect(labels('an')).toEqual([]);
    expect(labels('t')).toEqual([]);
    expect(labels('ime')).toEqual([]);                            // a word must START with what was typed
    expect(labels('new')).toEqual(['New Task', 'New Ticket', 'New Note']);   // the menu's own order
    expect(findActions(ACTIONS, 'new', 10).length).toBeGreaterThan(3);
  });

  it('offers only what it is given - the person\'s own actions', () => {
    expect(labels('time off', ACTIONS.filter((it) => it.module !== 'myhr'))).toEqual([]);
    expect(findActions(null, 'time off')).toEqual([]);
  });

  it('`starts` is a typed name gone past its first word', () => {
    const starts = (q) => findActions(ACTIONS, q).filter((h) => h.starts).map((h) => h.item.label);
    expect(starts('new ti')).toEqual(['New Ticket']);
    expect(starts('request time')).toEqual(['Request Time Off']);
    expect(starts('fill a')).toEqual(['Fill a Form']);
    expect(starts('new')).toEqual([]);
    expect(starts('ticket')).toEqual([]);
    expect(starts('time off')).toEqual([]);
    // The ones that start the name sort first.
    expect(findActions(ACTIONS, 'new t').map((h) => [h.item.label, h.starts])).toEqual([['New Task', true], ['New Ticket', true]]);
  });
});
