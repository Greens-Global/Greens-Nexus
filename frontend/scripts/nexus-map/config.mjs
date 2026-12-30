// The Nexus Map's few hand-kept facts (What's New > Map, Neil 12/09/2026).
//
// Everything else on the map is READ from the code by read.mjs. These tables
// only say what the code cannot: which screens are one module on the left
// menu, and what an outside system is called in plain words. The reader's
// test (read.test.mjs) fails when the app grows a screen or reaches a system
// these tables do not know, so they cannot fall behind quietly.

// A screen (an App.jsx `case`) that is part of another module on the menu.
// Passwords is a Dashboard tab, the Knowledge Base lives in Help Center, the
// Time Clock is Workday, Workforce Analytics is a Team tab.
export const FOLDS = {
  timeclock: 'myhr',
  sop: 'support',
  'pdf-editor': 'documents',
  credvault: 'dashboard',
  briefing: 'dashboard',
  bi: 'dashboard',          // Insights is the Dashboard's widgets on a page of their own
  'employee-tracking': 'shifts',
};

// Screens that are not modules: the legal pages and the placeholders. Their
// files count toward the shell ("Across Nexus").
export const NOT_MODULES = new Set(['legal', 'privacy-policy', 'terms-conditions', 'development', 'testing']);

// The shell: everything no single module owns (the header, the left menu,
// search, the bell, sign-in, shared parts). Its key is What's New's own
// "Across Nexus" place (lib/changelogPlaces.js ACROSS).
export const SHELL = 'nexus';

// Folders under src/ that hold a bit of everything; a file in one belongs to
// the module that alone uses it, else to the shell.
export const GRAB_BAGS = new Set(['components', 'lib', 'ui', 'contexts', 'views', 'data', 'icons', 'hooks']);

// Each folder under src/ and the module it belongs to. A NEW folder that is
// not here is placed by the import graph (the module whose entry brings it
// in most directly); add it here when that guess is wrong.
export const HOME_DIRS = {
  accounting: 'accounting',
  approvals: 'dashboard',
  asset: 'property-asset',
  construction: 'ops',
  credvault: 'dashboard',
  dashboard: 'dashboard',
  devnotes: SHELL,     // Build Mode rides on every screen
  directory: 'shifts',
  docLive: 'documents',
  egnyte: 'documents',
  filing: 'documents',
  forms: 'documents',
  holidays: 'hr',
  incidents: 'hr',
  inventory: 'inventory',
  investor: 'investor-relations',
  kb: 'support',
  links: 'dashboard',
  maintenance: 'tickets',
  marketing: 'marketing',
  notes: 'dashboard',
  operations: 'operations',
  people: 'hr',
  performance: 'hr',
  sheets: 'documents',
  sitemodel: 'ops',
  stepup: SHELL,
  support: 'support',
  tasks: 'tasks',
  tickets: 'tickets',
  workflows: 'workflows',
};

// Single files that live in another module's folder. First match wins.
export const FILE_HOMES = [
  // A company's page and the work sites open in Settings and are People's own (split out of views/HR.jsx 12/30/2026).
  [/^components\/settings\/(CompanySetup|WorkSites)\.jsx$/, 'hr'],
  [/^components\/(hiring\/|Interviews\.jsx$)/, 'hr'],
  [/^tasks\/(ChangelogView|changelog[A-Z]\w*)\.jsx?$/, 'whats-new'],
  [/^lib\/(changelog\w*|whatsNew\w*)\.js$/, 'whats-new'],
  [/^nexusMap\//, 'whats-new'],
  [/^builders\//, 'whats-new'],
  [/^release\//, 'whats-new'],
  // The left menu is the map's source of names, never What's New's own file.
  [/^components\/(Sidebar|MobileMenu|navOrder)\.jsx?$/, SHELL],
  [/^components\/(ESign|esign\/)/, 'documents'],
  [/^components\/(timesheet\/|MyShifts)/, 'myhr'],
  [/^views\/(MyHR|TimeClock)\.jsx$/, 'myhr'],
  [/^views\/(PdfEditorModule|pdfTools\/)/, 'documents'],
  [/^views\/(PublicSign|PublicVerify)\.jsx$/, 'documents'],
  [/^views\/(PublicCareers|PublicIntake)\.jsx$/, 'hr'],
  [/^views\/(PublicFindUnit|PublicUnitFinder)\.jsx$/, 'operations'],
  [/^views\/PublicOutside\.jsx$/, 'ops'],
  [/^views\/PublicVaultShare\.jsx$/, 'dashboard'],
  [/^views\/(AdminConsole|SettingsPanels|SettingsTools|SecuritySettings|BrandingPoliciesSettings|RolesAccess|CompanyRoles|ExternalUsersPanel|Locations)\.jsx$/, 'admin-console'],
  [/^components\/settings\//, 'admin-console'],
  // People > Tools draws it (Neil, 12/16/2026); Settings only borrows its
  // nightly-sync switch.
  [/^components\/IntacctEmployeeCodes\.jsx$/, 'hr'],
];

// A shared part: a file this many OTHER modules bring in directly is nobody's
// (the shared Modal in tasks/components.jsx, the date box, the people
// picker). Without this every module would look tied to Tasks.
export const SHARED_AT = 4;
// For a file in a shared folder (GRAB_BAGS) two other modules are enough.
export const SHARED_BAG_AT = 2;

// Server files the map never counts: tests, seeds, one-off scripts.
export const SERVER_SKIP = /(^|\/)(test_[^/]*|[^/]*_test|conftest|_testdb|[^/]*_testkit|[^/]*_testpkg|stress_test|dev_seed[^/]*|seed|scripts_local[^/]*|closeout_[^/]*|backfill_[^/]*|migrate_[^/]*|check_[^/]*|kb_ai_eval|email_theme_samples|docx_roundtrip_fixtures)\.py$|(^|\/)(scripts|fixtures|kb_seed|__pycache__|\.venv|venv|tests)\//;

// A server address (its first part) whose home the screens cannot tell,
// because no screen calls it or the shell calls it most.
export const SEGMENT_HOMES = {
  'task-changelog': 'whats-new',
  'task-changelog-admin': 'whats-new',
  'task-changelog-feed': 'whats-new',
  'whats-new': 'whats-new',
  'task-tickets': 'tickets',
  tasks: 'tasks',
  'task-projects': 'tasks',
  credvault: 'dashboard',
  notes: 'dashboard',
  kb: 'support',
  esign: 'documents',
  documents: 'documents',
  forms: 'documents',
  workflows: 'workflows',
  'property-assets': 'property-asset',
  construction: 'ops',
  'hr-incidents': 'hr',
};

// Server files are named for what they serve. A family (the first word of
// the file name) the routers cannot settle is settled here.
// A first word that says nothing about whose a file is: the app's own name.
// (12/09/2026: nexus_map.py is What's New's, and by the family vote that
// handed it nexus_mcp_tools.py and its routes too.)
export const NO_FAMILY = new Set(['nexus']);

export const SERVER_FAMILIES = {
  task: 'tasks',
  ticket: 'tickets',
  vault: 'dashboard',
  kb: 'support',
  shift: 'shifts',
  construction: 'ops',
  asset: 'property-asset',
  property: 'property-asset',
  esign: 'documents',
  doc: 'documents',
  changelog: 'whats-new',
  builder: 'whats-new',
  release: 'whats-new',
  hiring: 'hr',
  perf: 'hr',
  timesheet: 'myhr',
  timeoff: 'myhr',
  leave: 'myhr',
  item: 'inventory',
  briefing: 'dashboard',
  daily: 'dashboard',
  weekly: 'dashboard',
  workforce: 'shifts',
  payroll: 'hr',
  investor: 'investor-relations',
  marketing: 'marketing',
  accounting: 'accounting',
  // The shell's own: the bell's push, sign-in, the request plumbing - and
  // main.py, which brings in every server file: when one Settings file came to
  // own it (12/21/2026) it handed Settings 40 files that are not its own.
  main: SHELL, push: SHELL, sentdm: SHELL, middleware: SHELL, json: SHELL, auth: SHELL, build: SHELL,
};

// Outside systems. `clients` are server or screen files that ARE the
// connection (whoever brings one in uses the system); `text` is a pattern in
// a file that reaches the system itself. `kind`: 'talks' (Nexus exchanges
// data with it) or 'runs' (Nexus runs on it).
export const SYSTEMS = [
  { key: 'microsoft-365', name: 'Microsoft 365', kind: 'talks',
    about: 'Sign-in with a work account, Outlook email and calendars.',
    clients: [/^backend\/(graph_mail|m365_profile_sync|shift_calendar|timeoff_calendar|mail_inbound)\.py$/],
    text: [] },
  { key: 'teams', name: 'Microsoft Teams', kind: 'talks',
    about: 'Chats, channel posts, meetings and presence. People talk in Teams, never in a Nexus chat.',
    clients: [/^backend\/(teams_post|perf_kudos_teams|department_teams)\.py$/, /^backend\/routers\/(teams_webhook|meetings|meeting_files)\.py$/, /^frontend\/src\/(teamsGraph\.js|lib\/teamsLinks\.js)$/],
    text: [] },
  { key: 'intacct', name: 'Sage Intacct', kind: 'talks',
    about: 'The accounting books. Nexus reads ledgers, vendors and entities from it and never keys them twice.',
    clients: [/^backend\/(intacct_client|intacct_gl)\.py$/, /^backend\/routers\/(accounting|accounting_partners|vendor_book|investor_books)\.py$/],
    text: [] },
  { key: 'cubby', name: 'Cubby', kind: 'talks',
    about: 'The storage facilities\' system: units, tenants, rents and facility tasks.',
    clients: [/^backend\/(cubby_client|cubby_warehouse|cubby_sync|cubby_tasks|marketing_leads)\.py$/],
    text: [] },
  { key: 'egnyte', name: 'Egnyte', kind: 'talks',
    about: 'The company file server. Signed papers and job files are filed to its folders.',
    clients: [/^backend\/(egnyte_oauth|egnyte_wiring|egnyte_docs_cache)\.py$/, /^backend\/routers\/egnyte(_oauth)?\.py$/],
    text: [] },
  { key: 'google', name: 'Google', kind: 'talks',
    about: 'Google Ads, Business Profile listings and reviews, and Maps links.',
    clients: [/^backend\/(google_ads_client|gbp_client|maps_link)\.py$/],
    text: [] },
  { key: 'stortrack', name: 'StorTrack', kind: 'talks',
    about: 'Competitor storage rates for the market around each facility.',
    clients: [/^backend\/ops_stortrack\.py$/], text: [] },
  { key: 'maps', name: 'OpenStreetMap', kind: 'talks',
    about: 'Looks an address up once to place it on a map.',
    clients: [/^backend\/(nominatim_pace|asset_geocode)\.py$/], text: [] },
  { key: 'weather', name: 'Weather Service', kind: 'talks',
    about: 'Forecasts for job sites, for weather calls on a crew\'s day.',
    clients: [/^backend\/(weather_watch|construction_weather)\.py$/], text: [] },
  { key: 'unifi', name: 'UniFi Network', kind: 'talks',
    about: 'The office and site networks, for the IT dashboard.',
    clients: [/^backend\/unifi_client\.py$/], text: [] },
  { key: 'sms', name: 'Text Messages', kind: 'talks',
    about: 'Sends a sign-in or vault code to a phone.',
    clients: [/^backend\/sentdm\.py$/], text: [] },
  { key: 'github', name: 'GitHub', kind: 'talks',
    about: 'Where Nexus is built. What\'s New is written from the work merged there, and the map shows what is open there now.',
    clients: [/^backend\/(changelog_prs|github_notify|build_mode_merge|nexus_map)\.py$/, /^backend\/routers\/github_webhook\.py$/],
    text: [] },
  { key: 'claude', name: 'Claude (AI)', kind: 'talks', off: true,
    about: 'Off. Nexus spends nothing on AI unless Neil or Visesh turns it on.',
    clients: [], text: [/api\.anthropic\.com|^\s*(import anthropic|from anthropic)\b/m] },
  { key: 'supabase', name: 'Supabase', kind: 'runs',
    about: 'Holds the database, the private file storage and the live updates between browsers.',
    clients: [], text: [], always: true },
  { key: 'azure', name: 'Microsoft Azure', kind: 'runs',
    about: 'Runs the Nexus server.', clients: [], text: [], always: true },
  { key: 'cloudflare', name: 'Cloudflare', kind: 'runs',
    about: 'Serves the Nexus screens to every browser and phone.', clients: [], text: [], always: true },
];

// A job Automations lists whose switch sits in a shared server file, so the
// reader cannot tell whose it is: the module it runs for, by the job's key
// (backend/workflows/automations.py). A job not listed here goes where its
// own file goes.
export const JOB_HOMES = {
  reminders: 'inventory',
  equipment_reminders: 'property-asset',
  ticket_teams_post: 'tickets',
  kudos_teams: 'hr',
  weather_watch: 'shifts',
  timeoff_calendar: 'myhr',
  department_teams: 'hr',
  leasing_sync: 'accounting',
  recurring_stale: 'accounting',
  workflows: 'workflows',
  screenshot_retention: 'shifts',
  cubby_tasks: 'tasks',
  links_health: 'dashboard',
};
