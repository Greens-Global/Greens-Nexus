// Construction's place in the address bar (Neil, 11/03/2026). A project is a
// URL: /construction/project:<id> opens it on the Project Dashboard tab and
// /construction/activity:<id> opens Site Activity on that jobsite - so Back
// works, a bell lands on the right job (construction_notify.py sends
// `activity:<id>`), and "Open Site Activity" carries the project across.

// Old sub ids (from before the module's URL segment was renamed from /ops to
// /construction - see PATH_TO_VIEW/VIEW_TO_PATH in App.jsx) still show up in
// bookmarks, saved notification links, and the nexus:navigate event - they
// are normalized here so none of those old links break. The Cubby
// Integration tab (a mock file browser) was removed Sep 22 - its old ids land
// on the dashboard.
const SUB_ALIASES = {
  'ops-dashboard': 'construction-dashboard', 'ops-activity': 'construction-activity',
  'ops-cubby': 'construction-dashboard', 'construction-cubby': 'construction-dashboard',
};

// The Job page's tab rides in the URL too (11/03/2026, phase 2):
// /construction/project:<id>:<tab> - overview (the default, left off),
// schedule, punch, field, photos, rfis, changes, money, closeout, history. A job id never holds a colon.
export const JOB_TABS = ['overview', 'schedule', 'punch', 'field', 'photos', 'rfis', 'drawings', 'permits', 'subs', 'changes', 'money', 'closeout', 'history'];

// Quick Actions > New > Daily Log (Neil, 11/14/2026): Site Activity, starting
// today's log on the person's jobsite (SiteActivity's `startSignal`); the
// address then goes back to the tab.
export const LOG_TODAY_SUB = 'construction-activity:log';

// New Job on a property (Neil, 12/04/2026): Asset Management's "New Job"
// lands on /construction/new-job:<property id>, which opens the Project
// Dashboard's own New Job form with that property picked; the address then
// goes back to the tab.
export const NEW_JOB_PREFIX = 'new-job:';
export const newJobSub = (propertyId) => `${NEW_JOB_PREFIX}${propertyId || ''}`;

export function parseConstructionSub(raw) {
  const sub = SUB_ALIASES[raw] || raw || 'construction-dashboard';
  if (sub === LOG_TODAY_SUB) return { tab: 'construction-activity', projectId: '', startLog: true };
  if (sub.startsWith(NEW_JOB_PREFIX)) {
    return { tab: 'construction-dashboard', projectId: '', newJob: true, newJobProperty: sub.slice(NEW_JOB_PREFIX.length) };
  }
  // Daily Logs on one job, with what to open there (12/29/2026): a day's log
  // (activity:<id>:<YYYY-MM-DD> - the missing-log bell asks for a day and the
  // link starts THAT day's log, never today's) or a week's report
  // (activity:<id>:week:<YYYY-MM-DD>, the day its week starts).
  const a = /^activity:([^:]+):(?:(week):)?(\d{4}-\d{2}-\d{2})$/.exec(sub);
  if (a) {
    return { tab: 'construction-activity', projectId: a[1], ...(a[2] ? { reportWeek: a[3] } : { logDay: a[3] }) };
  }
  const m = /^(project|activity):([^:]+)(?::([a-z]+))?$/.exec(sub);
  if (m) {
    const jobTab = m[1] === 'project' && JOB_TABS.includes(m[3]) && m[3] !== 'overview' ? m[3] : undefined;
    return { tab: m[1] === 'project' ? 'construction-dashboard' : 'construction-activity', projectId: m[2], jobTab };
  }
  return { tab: sub === 'construction-activity' ? 'construction-activity' : 'construction-dashboard', projectId: '' };
}

export const projectSub = (id, tab = '') => (id ? `project:${id}${tab && tab !== 'overview' ? `:${tab}` : ''}` : 'construction-dashboard');
// `day`: start that day's log on arrival; `week`: open that week's report.
export const activitySub = (id, { day = '', week = '' } = {}) => (id
  ? `activity:${id}${week ? `:week:${week}` : day ? `:${day}` : ''}` : 'construction-activity');
