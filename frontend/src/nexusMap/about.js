// The Nexus Map's words (What's New > Map, Neil 12/09/2026).
//
// The map is READ from the code (scripts/nexus-map/read.mjs). The one thing
// the code cannot say is what a module is FOR, in a sentence someone who has
// never seen code would nod at. That sentence lives here, one per module, and
// reader.test.js fails when a module on the map has none - so a new module
// gets its sentence in the pull request that adds it.
import {
  Sparkles, LayoutGrid, Server, Database, HardDrive, Timer, Mail, MessagesSquare, BookOpenText, Warehouse,
  FolderOpen, Globe, ChartLine, MapPin, CloudSun, Wifi, MessageSquareText, GitBranch, Bot, Plug,
} from 'lucide-react';

export const SHELL = 'nexus';

// One sentence per module, keyed like the left menu (Sidebar NAV `view`).
export const ABOUT = {
  dashboard: 'Where the day starts: what needs you, approvals, notes, links and passwords.',
  myhr: 'Your own work life: the time clock, your Time Sheet, time off, requests and Ask HR.',
  shifts: 'The people you work with: who is on, the shift planner, the directory and workforce analytics.',
  tasks: 'Work to be done: tasks, projects and portfolios, for one person or a whole team.',
  tickets: 'Where people ask for help and a desk answers, from IT problems to maintenance at a property.',
  documents: 'The company\'s papers: the file browser, documents and sheets, templates, forms, Nexus Sign and PDF tools.',
  it: 'The office and site networks at a glance.',
  ops: 'Construction jobs from start to closeout: the schedule, the crew, daily logs, punch lists and money.',
  operations: 'How each storage facility is doing: units and pricing, collections, tenants, rates and reports.',
  inventory: 'The things people borrow or are given: checkouts, assignments, returns and the photos that prove them.',
  'property-asset': 'Every property, vehicle and machine the company owns, with its records, maintenance and dates.',
  accounting: 'The books, read live from Sage Intacct: reports, ledgers, budgets, loans, leases and the month-end close.',
  'investor-relations': 'Deals, investors, capital calls, distributions and each investor\'s capital account.',
  underwriting: 'Deals looked at before we buy or build: the model, the market, the phases, the verdict and the package to review.',
  hr: 'Everyone who works here: hiring, onboarding, pay, time off, performance, reviews and exits.',
  marketing: 'How the facilities are found: Google listings, ads, leads and findings.',
  support: 'Help and learning: the Knowledge Base, training courses, guides and known issues.',
  workflows: 'Rules that do the routine work: when this happens in one module, do that in another.',
  'admin-console': 'How Nexus is set up: companies, locations, roles and access, security, branding and each module\'s rules.',
  'whats-new': 'What changed in Nexus and when, feature requests, and this map.',
};

// A module the left menu does not list.
export const EXTRA_MODULES = {
  'whats-new': { label: "What's New", icon: Sparkles, group: 'System' },
};

// A place in What's New (lib/changelogPlaces.js SITE) that is part of a
// module on the map. The reader's own folds (Passwords into Dashboard, the
// Knowledge Base into Help Center) come with the map file.
export const PLACE_HOMES = { pfs: 'accounting', leasing: 'accounting', testing: SHELL };

// What every module stands on. `count` names the total the node quotes.
export const FOUNDATION = [
  { key: SHELL, label: 'Across Nexus', icon: LayoutGrid,
    about: 'The parts every module shares: the header, the left menu, search, the bell, sign-in and the building blocks screens are made of.' },
  { key: 'server', label: 'The Server', icon: Server, count: 'routes', unit: ['route', 'routes'],
    about: 'Answers every screen. A route is one question a screen can ask, such as "show this ticket" or "save this note". It checks who is asking before it answers.' },
  { key: 'database', label: 'The Database', icon: Database, count: 'records', unit: ['kind of record', 'kinds of records'],
    about: 'Where everything is kept. A kind of record is one sort of thing Nexus remembers: a task, a punch, a signed paper.' },
  { key: 'storage', label: 'File Storage', icon: HardDrive,
    about: 'Photos, documents and signed papers. Evidence is private: a file opens only for someone signed in who may see it.' },
  { key: 'jobs', label: 'Runs by Itself', icon: Timer, count: 'jobs', unit: ['job', 'jobs'],
    about: 'Work Nexus does with nobody pressing a button: reminders, syncs with outside systems, daily and weekly reports.' },
];

// Which outside system each foundation part runs on (the map file's `runs` systems).
export const RUNS_ON = { server: 'azure', database: 'supabase', storage: 'supabase', [SHELL]: 'cloudflare' };

// A system this many modules use is said to be used across Nexus.
export const EVERYWHERE_AT = 10;

// An outside system's glyph, by the map file's key. A system with none gets the plug.
export const SYSTEM_ICONS = {
  'microsoft-365': Mail, teams: MessagesSquare, intacct: BookOpenText, cubby: Warehouse, egnyte: FolderOpen,
  google: Globe, stortrack: ChartLine, maps: MapPin, weather: CloudSun, unifi: Wifi, sms: MessageSquareText,
  github: GitBranch, claude: Bot,
};
export const SYSTEM_ICON = Plug;

// What each module KEEPS, in a few plain words - what another module gets
// when it gets something from it ("Tickets gets people from People"). Round
// 2 (Neil, 12/09/2026, plan https://claude.ai/artifact/8VAedKnexrTivHk6dUpdcZ).
// Like ABOUT, reader.test.js fails a module on the map that has none.
export const KEEPS = {
  dashboard: 'notes, links and approvals',
  myhr: 'punches, Time Sheets and time off',
  shifts: 'shifts and schedules',
  tasks: 'tasks and projects',
  tickets: 'tickets',
  documents: 'documents and signed papers',
  it: 'network devices',
  ops: 'construction jobs',
  operations: 'facilities, units and tenants',
  inventory: 'items and checkouts',
  'property-asset': 'properties and equipment',
  accounting: 'the books',
  'investor-relations': 'deals and investors',
  underwriting: 'deals under review',
  hr: 'people',
  marketing: 'listings and leads',
  support: 'guides and courses',
  workflows: 'automation rules',
  'admin-console': 'settings, companies and roles',
  'whats-new': 'updates',
};

// One sentence for each word on the Map that someone who has never seen code
// may not know. Shown on hover or tap wherever the word is underlined.
export const GLOSSARY = {
  module: 'A part of Nexus with its own place in the left menu, such as Tickets or People.',
  page: 'A tab or screen inside a module.',
  connection: 'Two modules that work together: one gets something from the other, such as people or tasks.',
  'outside system': 'A product made by another company that Nexus talks to, such as Microsoft 365 or Sage Intacct.',
  'under every module': 'What every module stands on: the server, the database, file storage and the work Nexus does by itself.',
  'being built': 'A change someone is working on right now. It is not in Nexus yet.',
  testing: 'A finished change that is on the dev site, a copy of Nexus the team tries out first. It is not in production yet.',
  'dev site': 'A copy of Nexus where changes are tried out before everyone gets them.',
  live: 'In production: the Nexus everyone uses.',
  production: 'The Nexus everyone uses every day.',
  'pull request': 'One change being built, on GitHub, where the code is kept. It is reviewed, then merged.',
};
