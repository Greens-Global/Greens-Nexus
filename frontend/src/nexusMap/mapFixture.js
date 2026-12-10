// A small map for the Nexus Map's tests: the shape /nexus-map.json has
// (scripts/nexus-map/read.mjs), with made-up numbers.
export const MAP = {
  v: 1, buildId: 'abc1234def', builtAt: '2026-12-09T18:05:00.000Z', branch: 'dev', server: true,
  totals: { modules: 5, files: 300, lines: 100400, routes: 420, records: 90, jobs: 3, tests: 40, systems: 5 },
  modules: {
    dashboard: { files: 40, lines: 12000, routes: 60, records: 10, jobs: ['Daily Briefing'] },
    tasks: { files: 80, lines: 30000, routes: 140, records: 30, jobs: ['Task Notifications'] },
    tickets: { files: 60, lines: 22000, routes: 110, records: 22, jobs: [] },
    hr: { files: 70, lines: 26000, routes: 100, records: 25, jobs: ['Probation'] },
    'whats-new': { files: 10, lines: 3000, routes: 10, records: 3, jobs: [] },
    nexus: { files: 40, lines: 7400, routes: 0, records: 0, jobs: [] },
  },
  links: [
    // `ab` = what a gets from b, `ba` = what b gets from a ([screens, asks,
    // server, records]); the last link is from before directions were kept.
    { a: 'tasks', b: 'tickets', screens: 6, asks: 4, server: 2, records: 1, ab: [4, 2, 1, 0], ba: [2, 2, 1, 1] },
    { a: 'dashboard', b: 'tasks', screens: 0, asks: 9, server: 0, records: 0, ab: [0, 9, 0, 0], ba: [0, 0, 0, 0] },
    { a: 'hr', b: 'tasks', screens: 0, asks: 0, server: 3, records: 2, ab: [0, 0, 1, 0], ba: [0, 0, 2, 2] },
    { a: 'hr', b: 'tickets', screens: 0, asks: 1, server: 0, records: 0 },
  ],
  systems: [
    { key: 'teams', name: 'Microsoft Teams', kind: 'talks', about: 'Chats and channel posts.', used: ['tasks', 'tickets'] },
    { key: 'intacct', name: 'Sage Intacct', kind: 'talks', about: 'The accounting books.', used: ['hr'] },
    { key: 'claude', name: 'Claude (AI)', kind: 'talks', about: 'Off. Nexus spends nothing on AI.', used: [], off: true },
    { key: 'azure', name: 'Microsoft Azure', kind: 'runs', about: 'Runs the Nexus server.', used: [] },
    { key: 'supabase', name: 'Supabase', kind: 'runs', about: 'Holds the database.', used: [] },
  ],
  folds: { credvault: 'dashboard' },
};

// The left menu, as Sidebar's NAV reads.
export const NAV = [
  { view: 'dashboard', label: 'Dashboard', sub: [{ subview: 'approvals', label: 'Approvals' }] },
  { view: 'credvault', label: 'Passwords', dashTab: true },
  { divider: true },
  { view: 'tasks', label: 'Tasks', aka: 'to do' },
  { view: 'tickets', label: 'Tickets' },
  { divider: true },
  { view: 'hr', label: 'People' },
  { divider: true },
  { view: 'admin-console', label: 'Settings' },
];

// What's New's place list (lib/changelogPlaces.js SITE), cut down.
export const SITE = [
  { key: 'dashboard', label: 'Dashboard', pages: [{ key: 'approvals', label: 'Approvals' }, { key: 'notes', label: 'Notes' }] },
  { key: 'credvault', label: 'Passwords', pages: [] },
  { key: 'tasks', label: 'Tasks', pages: [{ key: 'home', label: 'Home' }, { key: 'projects', label: 'Projects' }] },
  { key: 'tickets', label: 'Tickets', pages: [{ key: 'reports', label: 'Reports' }] },
  { key: 'hr', label: 'People', pages: [{ key: 'hiring', label: 'Hiring' }] },
  { key: 'nexus', label: 'Across Nexus', pages: [] },
];

// An update's place, the way placeOf answers: by the fixture entry's own `at`.
export const placeOf = (e) => ({ key: e.at, sectionKey: e.at, pageLabel: e.page || '' });

export const NOW = Date.parse('2026-12-09T20:00:00.000Z');
const ago = (days) => new Date(NOW - days * 86400000).toISOString();
export const ENTRIES = [
  { id: 'e1', title: 'Whose Move Is It', at: 'tickets', releasedAt: ago(1) },
  { id: 'e2', title: 'One Door for New Task', at: 'tasks', releasedAt: ago(3) },
  { id: 'e3', title: 'Chips Before Enter', at: 'tasks', releasedAt: ago(20) },
  { id: 'e4', title: 'Passkey Unlock', at: 'credvault', releasedAt: ago(5) },
  { id: 'e5', title: 'Faster Lists', at: 'nexus', releasedAt: ago(2) },
  { id: 'e6', title: 'Probation', at: 'hr', releasedAt: ago(60) },
  { id: 'e7', title: 'No Date', at: 'hr', releasedAt: '' },
];
export const whenOf = (e) => Date.parse(e.releasedAt) || 0;

// The pull requests open on GitHub, the way GET /nexus-map/pulls answers.
export const PULLS = [
  { number: 41, title: 'Tickets: a waiting ticket comes back', author: 'Pranshu Pandey', draft: false, openedAt: ago(1), base: 'dev',
    url: 'https://github.com/x/y/pull/41', modules: [{ key: 'tickets', files: 9 }, { key: 'tasks', files: 2 }, { key: 'nexus', files: 1 }] },
  { number: 42, title: 'New Task has one door', author: 'Sagar Shoundik', draft: true, openedAt: ago(3), base: 'dev',
    url: 'https://github.com/x/y/pull/42', modules: [{ key: 'tasks', files: 4 }] },
  { number: 43, title: 'Release', author: 'Neil Kadakia', draft: false, openedAt: ago(0), base: 'main',
    url: 'https://github.com/x/y/pull/43', modules: [{ key: 'tickets', files: 1 }, { key: 'not-on-this-map', files: 5 }] },
  { number: 44, title: 'Not placed yet', author: '', draft: false, openedAt: '', base: 'dev', url: '', modules: null },
];

// Under the Hood, the way GET /nexus-map/detail answers (scripts/nexus-map/detail.mjs).
export const DETAIL = {
  v: 1, buildId: 'fedcba9876', builtAt: '2026-12-09T18:05:00.000Z',
  modules: {
    tickets: {
      server: [
        { file: 'routers/tickets.py', lines: 5200, routes: [['GET', '/task-tickets'], ['POST', '/task-tickets/{ticket_id}/seen']] },
        { file: 'ticket_sla.py', lines: 300, routes: [] },
      ],
      records: ['task_ticket_seen', 'task_tickets'],
      jobs: [{ key: 'ticket_notify', label: 'Ticket Notifications' }],
      screens: [{ file: 'tickets/TicketDrawer.jsx', lines: 1702 }],
      folders: ['tickets'],
      opens: [{ view: 'tickets', file: 'views/Tickets.jsx' }],
    },
    nexus: { server: [{ file: 'auth.py', lines: 1100, routes: [] }], records: ['nexus_roles'], jobs: [], screens: [], folders: [], opens: [] },
  },
  why: {
    'tasks|tickets': { screens: ['tickets/TicketDrawer.jsx brings in tasks/components.jsx'], asks: [], server: ['ticket_events.py imports task_events.py'], records: ['task_events'] },
    'hr|tasks': { screens: [], asks: [], server: ['hr_handover.py imports task_projects.py'], records: [] },
  },
  systems: { teams: ['backend/teams_post.py', 'frontend/src/lib/teamsLinks.js'] },
  homes: {},
};

// Merged to the dev site, not in production yet (GET /nexus-map/pulls `testing`).
export const TESTING = [
  { number: 39, title: 'Tickets: Mine leads', mergedAt: ago(1), url: 'https://github.com/x/y/pull/39', modules: [{ key: 'tickets', files: 3 }] },
  { number: 38, title: 'People: probation dates', mergedAt: ago(2), url: 'https://github.com/x/y/pull/38', modules: [{ key: 'hr', files: 2 }, { key: 'tasks', files: 1 }] },
];
