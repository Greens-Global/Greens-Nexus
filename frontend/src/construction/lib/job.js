// The Job page's shape (Neil, 11/03/2026, plan phase 2 "The Job, Connected").
// One record, two sizes: a Work Order shows Overview, Tasks (its steps and
// punch list), Field and Closeout; a Project shows every tab. The tab is in
// the URL (/construction/project:<id>:<tab>, lib/navigation.js). Pure, so the
// page and the tests read one rule. Money (phase 4) shows on either size,
// only when the server says the caller may see it (`{ money: true }`).
import { useCallback, useEffect, useRef, useState } from 'react';
import { TONE } from '../ui';

export const JOB_TYPE = {
  work_order: { label: 'Work Order', color: TONE.slate },
  project: { label: 'Project', color: TONE.blue },
};

const ALL = [
  { key: 'overview', label: 'Overview' },
  { key: 'schedule', label: 'Schedule' },
  { key: 'punch', label: 'Punch List' },
  { key: 'field', label: 'Field' },
  { key: 'photos', label: 'Photos' },
  { key: 'rfis', label: 'RFIs And Submittals' },
  // Round Two item 9: the drawing register - the current set, superseded kept.
  { key: 'drawings', label: 'Drawings' },
  // Round Two (11/05/2026): permits and inspections live from day one, not
  // only at closeout. Projects only - a work order rarely pulls a permit.
  { key: 'permits', label: 'Permits' },
  // Round Two item 7: the subs on the job (Intacct vendors) and their papers.
  { key: 'subs', label: 'Subs' },
  { key: 'changes', label: 'Changes' },
  { key: 'closeout', label: 'Closeout' },
];
// Who changed what on the job (12/29/2026): the job's managers only, under More.
const HISTORY = { key: 'history', label: 'History' };

// Field and Closeout (11/03/2026, phase 3): Photos (the timeline) and Changes
// (field tickets and change orders) on both sizes - a work order's extra work
// is signed on site too.
const WORK_ORDER = ['overview', 'punch', 'field', 'photos', 'changes', 'closeout'];
const MONEY = { key: 'money', label: 'Money' };

// Money sits before Closeout: managers with Accounting access only.
const withMoney = (tabs, money) => {
  if (!money) return tabs;
  const at = tabs.findIndex((t) => t.key === 'closeout');
  return at < 0 ? [...tabs, MONEY] : [...tabs.slice(0, at), MONEY, ...tabs.slice(at)];
};

export function jobTabs(jobType, { money = false, history = false } = {}) {
  const base = jobType === 'work_order'
    ? ALL.filter((t) => WORK_ORDER.includes(t.key)).map((t) => (t.key === 'punch' ? { ...t, label: 'Tasks' } : t))
    : ALL;
  return [...withMoney(base, money), ...(history ? [HISTORY] : [])];
}

// Where a need on the Overview is fixed, on THIS size of job. A work order has
// no Schedule, Permits, RFIs or Subs tab: its steps are on Tasks and its
// permits on Closeout. '' = the job has no place for it (the row is words).
const ON_WORK_ORDER = { schedule: 'punch', permits: 'closeout' };
export function needTab(jobType, tab, opts = {}) {
  if (!tab || tab === 'log' || tab === 'edit') return tab || '';
  const has = (k) => jobTabs(jobType, opts).some((t) => t.key === k);
  if (has(tab)) return tab;
  const other = jobType === 'work_order' ? ON_WORK_ORDER[tab] : '';
  return other && has(other) ? other : '';
}

// The tab bar is what a job uses every week; the rest sit under More
// (12/27/2026: twelve tabs in a row, most of them empty). The one that is
// open always stands in the bar.
const DAILY = new Set(['overview', 'schedule', 'punch', 'permits', 'field', 'photos', 'subs', 'money']);
const BAR = ['overview', 'schedule', 'permits', 'punch', 'field', 'photos', 'subs', 'money'];
export function splitTabs(tabs, active) {
  const at = (t) => { const i = BAR.indexOf(t.key); return i < 0 ? 99 : i; };
  return {
    shown: tabs.filter((t) => DAILY.has(t.key) || t.key === active).sort((a, b) => at(a) - at(b)),
    more: tabs.filter((t) => !DAILY.has(t.key) && t.key !== active),
  };
}

// A tab the job does not have (a work order opened on Schedule) lands on Overview.
export function tabFor(jobType, tab, opts = {}) {
  return jobTabs(jobType, opts).some((t) => t.key === tab) ? tab : 'overview';
}

// A punch item's state: Open, Done (the crew's step), Verified (a reviewer's).
export const PUNCH_STATE = {
  open: { label: 'Open', color: TONE.slate },
  done: { label: 'Done', color: TONE.blue },
  verified: { label: 'Verified', color: TONE.green },
};

export function punchState(task, verifiedStatusId) {
  // An item reopened from Tasks keeps the Verified status word: only a done one is verified.
  if (task.completed && verifiedStatusId && task.status === verifiedStatusId) return 'verified';
  return task.completed ? 'done' : 'open';
}

// The schedule's read model, split for the tabs: punch items, the rest
// (a work order's steps), milestones and the look-ahead, in date order.
export function splitSchedule(view) {
  const tasks = view?.tasks || [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const punchId = view?.punchSectionId || '';
  return {
    punch: tasks.filter((t) => punchId && t.sectionId === punchId),
    steps: tasks.filter((t) => !(punchId && t.sectionId === punchId) && !t.isMilestone),
    milestones: (view?.milestoneIds || []).map((id) => byId.get(id)).filter(Boolean),
    lookAhead: (view?.lookAheadIds || []).map((id) => byId.get(id)).filter(Boolean),
  };
}

// Every assignee on a list of tasks, for the per-person filter.
export function assigneesOf(tasks) {
  const out = new Map();
  for (const t of tasks || []) {
    for (const em of t.assigneeIds || []) {
      if (em && !out.has(em)) out.set(em, (t.assigneeNames || {})[em] || em);
    }
  }
  return [...out.entries()].map(([email, name]) => ({ email, name })).sort((a, b) => a.name.localeCompare(b.name));
}

// One loader with the house shape: { data, error, reload }. `key` names what
// is loaded (a job id): a new key loads again, and an answer for an old key or
// one that lands after the component left is dropped. Reload keeps the rows on
// screen while it reads (no flash of a skeleton over a list being read).
export function useLoad(fn, key) {
  const [state, setState] = useState({ data: null, error: '', key: null });
  const [nonce, setNonce] = useState(0);
  const fnRef = useRef(fn);
  useEffect(() => { fnRef.current = fn; });
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => fnRef.current())
      .then((data) => { if (live) setState({ data, error: '', key }); })
      .catch((e) => { if (live) setState({ data: null, error: e?.message || 'Could not load this.', key }); });
    return () => { live = false; };
  }, [key, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const mine = state.key === key;
  return { data: mine ? state.data : null, error: mine ? state.error : '', reload };
}

// What this phone still holds for the job's punch list (lib/offline/outbox.js):
// items added, and items marked Done or Verified, that have not been sent.
// The list is drawn from the saved schedule, which knows none of it - so a
// change made with no signal used to vanish when the tab was left and opened
// again, and was made a second time.
export function waitingPunch(entries, jobId) {
  const mine = (entries || []).filter((e) => e.group === `construction:punch:${jobId}` && e.state !== 'sent')
    .sort((a, b) => (a.seq || 0) - (b.seq || 0));
  const added = [];
  const over = {};
  for (const e of mine) {
    const p = e.payload || {};
    if (p.body?.id) added.push({ ...p.body, entryId: e.id });
    else if (p.taskId && typeof p.done === 'boolean') over[p.taskId] = { ...(over[p.taskId] || {}), state: p.done ? 'done' : 'open', entryId: e.id };
    else if (p.taskId && typeof p.verified === 'boolean') over[p.taskId] = { ...(over[p.taskId] || {}), state: p.verified ? 'verified' : 'done', entryId: e.id };
  }
  return { added, over };
}

// A drawing file's name read as a sheet (12/29/2026, several sheets added at
// once): "A-201 First Floor Plan Rev 3.pdf" is sheet A-201, "First Floor
// Plan", revision 3. The sheet number is the leading run that looks like one
// (letters, then digits, with a dash or a dot between); a name with no such
// start is the sheet number whole. Each is a suggestion the person can change.
export function sheetFromFileName(name) {
  let rest = String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[_]+/g, ' ').trim();
  let revision = '';
  const rev = /(?:^|[\s\-(])rev(?:ision)?[\s.\-_]*([A-Za-z0-9]{1,6})\)?\s*$/i.exec(rest);
  if (rev) { revision = rev[1].toUpperCase(); rest = rest.slice(0, rev.index).trim(); }
  const m = /^([A-Za-z]{1,4}[\s.-]?\d{1,4}(?:[.-]\d{1,3})?[A-Za-z]?)(?=$|[\s-])[\s-]*(.*)$/.exec(rest);
  if (!m) return { sheet: rest.toUpperCase().slice(0, 40), title: '', revision };
  return { sheet: m[1].replace(/\s+/g, '-').toUpperCase().slice(0, 40), title: m[2].trim().slice(0, 200), revision };
}

// A phone-made id for a field write the offline outbox may resend.
export function clientId(prefix = 'cx') {
  const rnd = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rnd}`;
}
