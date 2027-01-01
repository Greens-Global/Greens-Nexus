// Task Module - pure helpers (ported from nexus/lib/filters.ts + stats.ts).
// Operates on the runtime task shape (email used as person id).
import { NX, PRIORITY_ORDER, PRIORITY_META, STATUS_ORDER, STATUS_META } from './theme';
import { api } from '../api';
import { supabase, supabaseUrl, supabaseAnonKey } from '../lib/supabase';
import { formatDate as usFormatDate, formatDateTime as usFormatDateTime } from '../lib/datetime';
import { toViewUrl, isOwnImageUrl } from '../lib/storageView';
import { dialog } from '../ui/dialog';
import { MEDIA_MAX, mediaKind, checkMedia, withType } from '../lib/voice';
import { labelKey, labelName, labelTone, labelsInUse } from './labels';
import { safeRef, listenForRecordLinkClicks } from '../lib/recordRef';

export const EMPTY_FILTER = {
  // collaboratorIds = people in a task's follower list (Asana "collaborators").
  // Someone asking "what is X on?" usually means both what X holds and what X
  // is copied on, which is why it sits next to assignee rather than inside it.
  assigneeIds: [], collaboratorIds: [], statuses: [], priorities: [], teamIds: [], projectIds: [],
  tags: [], due: 'any', dueFrom: null, dueTo: null, search: '',
  // Only tasks made from (or linked to) a ticket - Task.sourceTicketId (Oct 14 2026).
  fromTicket: false,
  // Only tasks that came in from Cubby - Task.cubbyTaskId (12/09/2026).
  fromCubby: false,
  // Also on the task, with the person `assigneeIds` already names (01/01/2027):
  // My Tasks' "Tasks by Assignee" opens what I share with Bob, not all of mine.
  sharedWithIds: [],
  // {fieldId: [selectedOptionId, ...]} - only select-type fields are filterable;
  // a free-text or number field has no bounded option list to offer.
  customFields: {},
};

/** How many choices the Filters menu holds: its button's count, its Clear
 *  button and the phone's badge, all from here. A locked project and a hidden
 *  Assignee are not choices made there. */
export function activeFilterCount(f, { lockedProjectId = null, hideAssignee = false } = {}) {
  const n = (v) => (Array.isArray(v) ? v.length : 0);
  return (hideAssignee ? 0 : n(f.assigneeIds)) + n(f.sharedWithIds) + n(f.collaboratorIds) + n(f.statuses) + n(f.priorities)
    + (lockedProjectId ? 0 : n(f.projectIds)) + n(f.teamIds) + n(f.tags) + (f.fromTicket ? 1 : 0) + (f.fromCubby ? 1 : 0)
    + Object.values(f.customFields || {}).reduce((sum, v) => sum + n(v), 0);
}

/** The filters a Dashboard tile or bar opens the list with: the screen's own
 *  scope (`base` - a person's tasks, or nothing) and the slice clicked. On one
 *  person's tasks a bar for somebody else is the work the two share. */
export function drillFilters(base, patch = {}) {
  const own = base.assigneeIds || [];
  if (!own.length || !patch.assigneeIds?.length) return { ...base, ...patch };
  const { assigneeIds, ...rest } = patch;
  return { ...base, ...rest, sharedWithIds: assigneeIds.filter((e) => !own.includes(e)) };
}

/** Is a search or a filter narrowing this list (12/16/2026)? What an empty
 *  list says depends on it: "No Tasks Yet - create your first" is for a list
 *  with nothing in it, not for a search that matched nothing. `f` is the
 *  person's own filters and search - not the scope a screen adds (a project,
 *  "mine"). */
export function filterNarrows(f) {
  return Object.entries(f || {}).some(([k, v]) => {
    if (k === 'due') return !!v && v !== 'any';
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === 'object') return Object.values(v).some((x) => (Array.isArray(x) ? x.length > 0 : !!x));
    return typeof v === 'string' ? !!v.trim() : !!v;
  });
}

// Group/sort keys for custom fields are namespaced so they can share one key
// space with the built-ins ('status', 'priority', …) without ever colliding
// with a field whose id happens to look like one.
export const CF_PREFIX = 'cf:';
export const cfKey = (fieldId) => `${CF_PREFIX}${fieldId}`;
export const cfFieldId = (key) => (String(key || '').startsWith(CF_PREFIX) ? key.slice(CF_PREFIX.length) : '');
export const taskFieldValue = (task, fieldId) => (task.customFieldValues || {})[fieldId];

// Calendar dates (due / start dates, "today") are the viewer's LOCAL day.
// toISOString().slice(0, 10) is the UTC day - on a US evening that is already
// tomorrow (a task due today read as overdue) and in India before 5:30 AM it
// is still yesterday. Timestamps sent to the server stay UTC; only calendar
// days go through these.
export const localISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const todayISO = () => localISO(new Date());
export const addDays = (iso, n) => { const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`); d.setDate(d.getDate() + n); return localISO(d); };

// Long overdue (Neil, 11/21/2026): an open task this many days past its due
// date carries a date nobody believes any more - Manage > Data Quality lists it.
export const STALE_DAYS = 90;
/** Whole days an open task is past its due date on `today` (a local ISO day) - 0 when it is not. */
export function daysOverdue(task, today = todayISO()) {
  if (!task?.dueOn || task.completed) return 0;
  const at = (iso) => new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  // Rounded: a daylight-saving day is 23 or 25 hours long.
  const days = Math.round((at(today) - at(task.dueOn)) / 86400000);
  return days > 0 ? days : 0;
}

function dueMatches(task, due, dueFrom, dueTo) {
  if (dueFrom && (!task.dueOn || task.dueOn < dueFrom)) return false;
  if (dueTo && (!task.dueOn || task.dueOn > dueTo)) return false;
  if (due === 'any') return true;
  const t = todayISO();
  if (due === 'none') return !task.dueOn;
  if (!task.dueOn) return false;
  if (due === 'overdue') return task.dueOn < t && !task.completed;
  if (due === 'today') return task.dueOn === t;
  if (due === 'week') {
    return task.dueOn >= t && task.dueOn <= addDays(t, 7);
  }
  return true;
}

// A subtask carries projectId '' (its project is reached through the parent),
// so anything that scopes by project has to walk up. Bounded and cycle-safe:
// a bad parent pointer must never hang the render.
export function effectiveProjectId(task, taskById) {
  let cur = task;
  for (let depth = 0; cur && cur.parentTaskId && depth < 20; depth++) {
    const parent = taskById?.[cur.parentTaskId];
    if (!parent) break;
    cur = parent;
  }
  return cur?.projectId || '';
}

// Same walk as effectiveProjectId, but the FULL membership (primary + extras)
// of whichever task the walk lands on - taskProjectIds is defined below.
export function effectiveProjectIds(task, taskById) {
  let cur = task;
  for (let depth = 0; cur && cur.parentTaskId && depth < 20; depth++) {
    const parent = taskById?.[cur.parentTaskId];
    if (!parent) break;
    cur = parent;
  }
  return taskProjectIds(cur);
}

// A task's full project membership: its primary projectId plus any EXTRA
// projects (Nexus-only tags, never synced to Asana - see backend
// models.Task.project_ids) it was also added to, so the same task can show up
// under several projects without being recreated in each one.
export const taskProjectIds = (task) => {
  const extra = (task?.projectIds || []).filter(Boolean);
  return task?.projectId ? [task.projectId, ...extra.filter((id) => id !== task.projectId)] : extra;
};
export const taskInProject = (task, projectId) => !!projectId && taskProjectIds(task).includes(projectId);

// ── Time tracking per project (Oct 13 2026) ─────────────────────────────────
// Time / Actual are not every project's business: they show only where a
// project tracks time. A project's timeTracking is "on", "off", or "" =
// automatic - on only when one of its tasks already carries a time or an
// actual, so a project that never used them stops showing empty "hrs : min"
// columns, and one that did keeps them without anyone having to switch it on.

/** Has this task had time put on it - an estimate or an actual? */
export const hasTimeData = (t) => Number(t?.estimateHours) > 0 || Number(t?.actualHours) > 0;

/** Does `project` track time? `tasks` is the task list, for the automatic case. */
export function projectTracksTime(project, tasks) {
  if (!project) return false;
  if (project.timeTracking === 'on') return true;
  if (project.timeTracking === 'off') return false;
  return (tasks || []).some((t) => taskInProject(t, project.id) && hasTimeData(t));
}

/** Should this task offer time tracking? When it already has time on it
 *  (never hide what is there), or one of its projects tracks time. */
export function taskTracksTime(task, projects, tasks) {
  if (hasTimeData(task)) return true;
  const ids = taskProjectIds(task);
  return (projects || []).some((p) => ids.includes(p.id) && projectTracksTime(p, tasks));
}

/** Is ANY of these rows time tracked - the question a list not tied to one
 *  project asks to decide on its Time / Actual columns. The same answer as
 *  `rows.some(taskTracksTime)`, from ONE pass over `tasks` (12/16/2026):
 *  asked row by row, every row with no time on it scanned the whole
 *  workspace for each of its projects, on every render. */
export function anyTaskTracksTime(rows, projects, tasks) {
  let tracked = null;   // ids of the projects that track time - built once, only if a row needs it
  const trackedProjects = () => {
    const withTime = new Set();
    for (const t of tasks || []) if (hasTimeData(t)) for (const id of taskProjectIds(t)) withTime.add(id);
    return new Set((projects || [])
      .filter((p) => p.timeTracking === 'on' || (p.timeTracking !== 'off' && withTime.has(p.id)))
      .map((p) => p.id));
  };
  return (rows || []).some((t) => hasTimeData(t)
    || taskProjectIds(t).some((id) => (tracked || (tracked = trackedProjects())).has(id)));
}

// The top-level task a subtask ultimately hangs off, or null for a top-level
// task - what a row shows as "in <parent>" so a subtask listed on its own
// (My Tasks, a person's tasks) still says where it lives.
export function rootParent(task, taskById) {
  let cur = task, top = null;
  for (let depth = 0; cur && cur.parentTaskId && depth < 20; depth++) {
    const parent = taskById?.[cur.parentTaskId];
    if (!parent) break;
    top = parent; cur = parent;
  }
  return top;
}

// The rows a PERSON-scoped list should hold. Asana's My Tasks lists a subtask
// assigned to you as its own row; hiding subtasks made 39 of Charmi's 131 open
// tasks (and 13 of Sahil's) vanish from her My Tasks the week Asana was
// switched off - "tasks are missing" when they were in the database all along.
// Sections are never rows. Callers without a person scope keep topLevel().
/** Everyone assigned to a task, lowercased.
 *
 *  A task can carry several assignees (see backend models.Task). `assigneeIds`
 *  is the real answer; `assigneeId` is the PRIMARY mirror kept so existing
 *  readers - avatars, exports, charts - keep working unchanged. Falling back to
 *  it here means a row the server hasn't re-serialised yet, or an optimistic
 *  local edit that only set the single field, still resolves correctly.
 *
 *  Anything asking "is this person on this task" must come through here; a bare
 *  `t.assigneeId` comparison silently ignores everyone after the first. */
export const taskAssignees = (t) => {
  const many = (t?.assigneeIds || []).filter((e) => typeof e === 'string' && e);
  if (many.length) return many;
  return t?.assigneeId ? [t.assigneeId] : [];
};

export function personScoped(tasks, f) {
  // A typed search is also a hunt for one specific task, wherever it hangs -
  // 92 same-titled "Finish all Books" subtasks must be findable by title.
  const flat = f?.assigneeIds?.length || f?.collaboratorIds?.length || (f?.search || '').trim();
  return flat ? (tasks || []).filter((t) => !isSection(t)) : topLevel(tasks);
}

// What a search looks in: the title, the code, the labels and the description's
// WORDS - never its markup, where a picture's address made "storage" match
// every task with a screenshot. Worked out once per task row (a changed task is
// a new row), so a keystroke over the whole workspace strips nothing.
const ENTITY = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const wordsOf = (html) => String(html || '')
  .replace(/<(?:br|hr|img|\/?(?:p|div|li|ul|ol|h[1-6]|blockquote|pre|table|tr|t[dh]))\b[^>]*>/gi, ' ')
  .replace(/<\/?[a-z][^>]*>/gi, '')
  .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (e) => ENTITY[e]);
const searchable = new WeakMap();   // task row -> its words, lowercased
function searchText(task) {
  let words = searchable.get(task);
  if (words === undefined) {
    words = [task.title, task.code, wordsOf(task.description), ...(task.tags || [])].join(' ').toLowerCase();
    searchable.set(task, words);
  }
  return words;
}

// `formulaMatch(task, fieldId, wanted)` (optional): how a FORMULA column's
// filter is answered - its value is computed (tasks/formula.js), not stored,
// so only the caller holding the formula engine can say. It returns
// undefined for a field that is not a formula.
export function matchesFilter(task, f = EMPTY_FILTER, taskById = null, formulaMatch = null) {
  // Matches if the task is assigned to ANY of the filtered people - that is
  // what "show me Ana's work" means once a task can have several assignees,
  // and it is what makes My Tasks list work you share rather than only lead.
  if (f.assigneeIds?.length && !taskAssignees(task).some((e) => f.assigneeIds.includes(e))) return false;
  if (f.sharedWithIds?.length && !taskAssignees(task).some((e) => f.sharedWithIds.includes(e))) return false;
  if (f.collaboratorIds?.length && !f.collaboratorIds.some((em) => (task.followerIds || []).includes(em))) return false;
  if (f.statuses?.length && !f.statuses.includes(task.status)) return false;
  if (f.priorities?.length && !f.priorities.includes(task.priority)) return false;
  if (f.teamIds?.length && !f.teamIds.includes(task.teamId)) return false;
  // Project scope resolves through the parent chain when the caller hands over
  // the task map, so a subtask assigned to the filtered person still counts as
  // being in its parent's project - and counts its EXTRA project memberships
  // too, so filtering to Project X finds a task added to X as a secondary
  // project just as readily as one whose primary project is X.
  if (f.projectIds?.length) {
    const ids = taskById ? effectiveProjectIds(task, taskById) : taskProjectIds(task);
    if (!f.projectIds.some((id) => ids.includes(id))) return false;
  }
  // Labels (Oct 22 2026): ANY of the picked labels, by key - "Urgent" in the
  // filter finds a task labelled "urgent". The filter holds keys; an older
  // saved view that stored a spelling matches the same way.
  if (f.tags?.length) {
    const want = new Set(f.tags.map(labelKey));
    if (!(task.tags || []).some((t) => want.has(labelKey(t)))) return false;
  }
  if (f.fromTicket && !task.sourceTicketId) return false;
  if (f.fromCubby && !task.cubbyTaskId) return false;
  // Each selected field narrows independently (AND across fields, OR within
  // one) - the same shape as the assignee/status/priority filters above.
  for (const [fieldId, wanted] of Object.entries(f.customFields || {})) {
    if (!wanted?.length) continue;
    const byFormula = formulaMatch ? formulaMatch(task, fieldId, wanted) : undefined;
    if (byFormula !== undefined) { if (!byFormula) return false; continue; }
    // multiselect/people hold a LIST, so a task matches when it carries ANY of
    // the wanted values. Comparing the array itself never matched anything.
    const have = taskFieldValue(task, fieldId);
    const hit = Array.isArray(have) ? have.some((v) => wanted.includes(v)) : wanted.includes(have);
    if (!hit) return false;
  }
  if (!dueMatches(task, f.due || 'any', f.dueFrom, f.dueTo)) return false;
  if (f.search) {
    if (!searchText(task).includes(f.search.toLowerCase())) return false;
  }
  return true;
}

// A team belongs to MANY projects, as Asana does it. `projectIds` is the real
// field; `projectId` is the first of them, kept for older readers - so go through
// these helpers, never `team.projectId`, which silently sees only the first.
export const teamProjectIds = (team) => (
  (team?.projectIds && team.projectIds.length) ? team.projectIds
    : (team?.projectId ? [team.projectId] : [])
);
export const teamInProject = (team, projectId) => !!projectId && teamProjectIds(team).includes(projectId);
// Is a Team column worth showing inside `projectId`? A project with fewer than
// two teams puts the SAME value on every row - one team is stamped on new tasks
// automatically (soleTeamId in views/richlist.jsx) - so the column is noise
// there, and a Hide toggle for it is a switch that does nothing. Exactly the
// rule the Project column already follows inside a project. Outside a project
// (no projectId) rows come from many teams, so it always applies.
//
// Derived, never stored: add a second team and the column comes back on its own,
// without anyone having to find a setting they don't know was flipped.
export const teamColumnApplies = (teams, projectId) => (
  !projectId || (teams || []).filter((t) => teamInProject(t, projectId)).length > 1
);

// Export rows for a task list: the visible rows, each followed by its own
// subtasks, carrying a depth and a parent.
//
// The list nests subtasks under an expandable parent, so `visible` (via
// personScoped) holds top-level rows only unless a search is running. That is
// right on screen and wrong in a file, where a missing subtask is just missing
// work. The same filter is applied to the children, so an export still says
// exactly what the filter says rather than smuggling non-matching rows in
// under a matching parent.
export function taskExportRows(visible, allTasks, filter, taskById, formulaMatch = null) {
  const kids = new Map();
  for (const t of (allTasks || [])) {
    if (!t.parentTaskId) continue;
    if (!kids.has(t.parentTaskId)) kids.set(t.parentTaskId, []);
    kids.get(t.parentTaskId).push(t);
  }
  const out = [];
  const seen = new Set();
  const walk = (t, depth, parent) => {
    if (seen.has(t.id)) return;   // a self- or cyclically-parented row cannot hang this
    seen.add(t.id);
    out.push({ task: t, depth, parent });
    (kids.get(t.id) || [])
      .filter((k) => matchesFilter(k, filter, taskById, formulaMatch))
      .forEach((k) => walk(k, depth + 1, t));
  };
  (visible || []).forEach((t) => walk(t, 0, null));
  return out;
}

// ── Moving a task in the subtask tree (Neil, Oct 22 2026) ───────────────────
/** Every task under `id` (subtasks, their subtasks...), as a Set of ids.
 *  Cycle-safe: a bad parent pointer must never hang the picker. */
export function descendantIds(id, tasks) {
  const kids = new Map();
  for (const t of tasks || []) {
    if (!t.parentTaskId) continue;
    if (!kids.has(t.parentTaskId)) kids.set(t.parentTaskId, []);
    kids.get(t.parentTaskId).push(t.id);
  }
  const out = new Set();
  const stack = [...(kids.get(id) || [])];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === id || out.has(cur)) continue;
    out.add(cur);
    stack.push(...(kids.get(cur) || []));
  }
  return out;
}

/** The tasks `task` can be moved under (Move To...): not itself, not one of
 *  its own subtasks at any depth (that would be a loop - the server refuses
 *  it too), not its current parent (it is already there), no sections, and
 *  only tasks `canEdit` says this person may edit - moving a task under
 *  another one changes that one's subtask list. Its own project first, then
 *  by title. */
export function moveTargets(task, tasks, { canEdit = () => true, taskById = null } = {}) {
  if (!task) return [];
  const below = descendantIds(task.id, tasks);
  const home = effectiveProjectId(task, taskById);
  const rank = (t) => (effectiveProjectId(t, taskById) === home ? 0 : 1);
  return (tasks || [])
    .filter((t) => t.id !== task.id && !below.has(t.id) && t.id !== task.parentTaskId && !isSection(t) && canEdit(t))
    .sort((a, b) => rank(a) - rank(b)
      || String(a.title || '').localeCompare(String(b.title || ''), 'en', { sensitivity: 'base', numeric: true }));
}

/** The server's Move To rule as a predicate over targets (backend
 *  routers/tasks._plan_move): (target) => would moving `task` under it be
 *  accepted? `target` null = Make Top-Level Task (same project).
 *    - never an HR checklist task, either end;
 *    - editor on the task itself and on the target (an assignee counts, as
 *      on the server; a role this browser cannot work out does not);
 *    - into another project: editor on both projects by their own roles
 *      (team roles included, an assignee does not count), and every private
 *      row that goes must be one this person may open up - a manager, its
 *      owner or creator, or an editor of the project it leaves. */
export function moveRule(task, { tasks = [], projects = [], teams = [], taskById = null, email = '', isManager = false } = {}) {
  const opts = { projects, teams, taskById, email, isManager };
  const isEditor = (r) => !!r && roleAtLeast(r, 'editor');
  const projectEditor = (pid) => isEditor(taskRoleFor({ id: '', projectId: pid, parentTaskId: '' }, { ...opts, countAssignee: false }));
  if (!task || task.hrChecklist || !isEditor(taskRoleFor(task, opts))) return () => false;
  const home = effectiveProjectId(task, taskById);
  const below = descendantIds(task.id, tasks);
  const rows = [task, ...(tasks || []).filter((t) => below.has(t.id))];
  const me = (email || '').toLowerCase();
  const mayOpenUp = (row) => isManager || (home && projectEditor(home))
    || [row.ownerId, row.createdBy].some((e) => (e || '').toLowerCase() === me && !!me);
  const privateRowsOk = rows.every((r) => (r.accessLevel || 'org') === 'org' || mayOpenUp(r));
  return (target) => {
    if (!target) return true;
    if (target.hrChecklist || !isEditor(taskRoleFor(target, opts))) return false;
    const dest = effectiveProjectId(target, taskById);
    if (dest === home) return true;
    if (home && !projectEditor(home)) return false;
    if (dest && !projectEditor(dest)) return false;
    return !dest || privateRowsOk;
  };
}

/** The PATCH that puts a moved task back (Move To's Undo): under its old
 *  parent, or top-level in its old project and section - with the place,
 *  team and "skip this occurrence" rule the move changed. `before` is the
 *  task as it was. */
export function moveUndoBody(before) {
  const back = before.parentTaskId
    ? { parentTaskId: before.parentTaskId }
    : { parentTaskId: '', projectId: before.projectId || '', sectionId: before.sectionId || '' };
  back.teamId = before.teamId || '';
  if (before.position != null) back.position = before.position;
  if (before.recurrence?.skip && !before.recurrence?.freq) back.recurrence = before.recurrence;
  return back;
}

// ── Show Subtasks on the Board and Timeline (Neil, Oct 22 2026) ────────────
/** `visible` (the view's own rows - top-level unless person-scoped) plus
 *  every subtask that matches the same filter, wherever its parent is: a
 *  subtask whose parent is filtered out still shows. `formulaMatch` is the
 *  view's formula-column filter (the same one `visible` was filtered with);
 *  `keep(subtask)` narrows further (the import banner keeps only the
 *  imported tasks' subtasks). */
export function withSubtasks(visible, tasks, filter, taskById, formulaMatch = null, keep = null) {
  const have = new Set((visible || []).map((t) => t.id));
  const extra = (tasks || []).filter((t) => t.parentTaskId && !have.has(t.id) && !isSection(t)
    && matchesFilter(t, filter, taskById, formulaMatch) && (!keep || keep(t)));
  return extra.length ? [...(visible || []), ...extra] : (visible || []);
}

/** The `keep` for withSubtasks under the import banner: only subtasks whose
 *  top-level task is one of `importedIds` (a Set). null = no narrowing. */
export function importedSubtaskFilter(importedIds, taskById) {
  if (!importedIds) return null;
  return (t) => importedIds.has(rootParent(t, taskById)?.id);
}

/** Timeline rows with subtasks nested directly under their parent:
 *  [{ task, depth, crumb, kids }]. `rows` is the view's own order; each
 *  row's subtasks that pass `include` follow it, indented, in the parent's
 *  own subtask order (orderSubtasks) - unless the parent is `collapsed`, when
 *  its whole subtree is hidden (not lifted to the top). A subtask whose parent
 *  is not on the timeline (filtered out, or undated) stands at depth 0 with
 *  `crumb` = the title of the task it hangs off. `kids` = how many subtasks a
 *  row holds on the timeline, collapsed or not. */
export function nestSubtaskRows(rows, tasks, { include = () => true, collapsed = new Set(), taskById = null } = {}) {
  const byParent = new Map();
  for (const t of tasks || []) {
    if (!t.parentTaskId || !include(t)) continue;
    if (!byParent.has(t.parentTaskId)) byParent.set(t.parentTaskId, []);
    byParent.get(t.parentTaskId).push(t);
  }
  const lookup = (id) => taskById?.[id] || (tasks || []).find((x) => x.id === id) || null;
  const shown = new Set((rows || []).map((t) => t.id));
  // A row with an ancestor that is also a row is drawn under that one.
  const underAnother = (t) => {
    let cur = t;
    for (let depth = 0; cur?.parentTaskId && depth < 20; depth++) {
      if (shown.has(cur.parentTaskId)) return true;
      cur = lookup(cur.parentTaskId);
    }
    return false;
  };
  const out = [];
  const placed = new Set();
  const hide = (t) => {
    if (placed.has(t.id)) return;
    placed.add(t.id);
    for (const k of byParent.get(t.id) || []) hide(k);
  };
  const walk = (t, depth) => {
    if (placed.has(t.id)) return;
    placed.add(t.id);
    const kids = orderSubtasks((byParent.get(t.id) || []).filter((k) => !placed.has(k.id)), t);
    const parent = depth === 0 && t.parentTaskId ? lookup(t.parentTaskId) : null;
    out.push({ task: t, depth, crumb: parent ? parent.title || '' : '', kids: kids.length });
    for (const k of kids) (collapsed.has(t.id) ? hide(k) : walk(k, depth + 1));
  };
  for (const t of rows || []) if (!underAnother(t)) walk(t, 0);
  // Subtasks that match but whose parent is not on the timeline: each branch
  // starts from its highest task that is, so it still nests below that.
  const topOf = (k) => {
    let cur = k;
    for (let depth = 0; cur.parentTaskId && depth < 20; depth++) {
      const p = lookup(cur.parentTaskId);
      if (!p || placed.has(p.id) || !include(p)) break;
      cur = p;
    }
    return cur;
  };
  for (const list of byParent.values()) for (const k of list) if (!placed.has(k.id)) walk(topOf(k), 0);
  for (const t of rows || []) if (!placed.has(t.id)) walk(t, 0);
  return out;
}

// ── Portfolio tree ──────────────────────────────────────────────────────────
// Portfolios nest (TaskPortfolio.parentId), and the list renders that tree as
// flat rows carrying their own depth. Pure and exported so the two rules below
// can be tested - both were wrong in the first cut, and neither fails loudly:
//
//   1. A child appears only when its parent is EXPANDED. Collapsing a parent
//      used to make its sub-portfolios pop out as top-level rows, because they
//      fell through to the lift-orphans pass below.
//   2. A child IS lifted to the top when its parent is filtered out by the
//      search or the archived toggle - it would otherwise vanish along with a
//      parent the person never asked about.
//
// `visible` is the already-filtered, already-sorted list; ordering within a
// level follows it, so a sub-portfolio sorts among its siblings rather than
// against the whole table. Cycles cannot hang the walk - the data is never
// trusted to be acyclic, whatever the server's guard says.
export function portfolioRowTree(visible, allPortfolios, expandedIds) {
  const shown = new Set((visible || []).map((p) => p.id));
  const order = new Map((visible || []).map((p, i) => [p.id, i]));
  const childrenOf = new Map();
  (allPortfolios || []).forEach((p) => {
    const key = p.parentId || '';
    if (!childrenOf.has(key)) childrenOf.set(key, []);
    childrenOf.get(key).push(p);
  });

  const out = [];
  const seen = new Set();
  const walk = (parentId, depth) => {
    (childrenOf.get(parentId) || [])
      .filter((p) => shown.has(p.id))
      .slice()
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .forEach((pf) => {
        if (seen.has(pf.id)) return;
        seen.add(pf.id);
        out.push({ pf, depth });
        if (expandedIds && expandedIds.has(pf.id)) walk(pf.id, depth + 1);
      });
  };
  walk('', 0);

  const placed = new Set(out.map((r) => r.pf.id));
  (visible || [])
    .filter((p) => !placed.has(p.id) && !shown.has(p.parentId || ''))
    .forEach((pf) => out.push({ pf, depth: 0 }));
  return out;
}

// Every project id under a portfolio, its own plus every descendant's - what a
// parent's rollup counts and what its select-all ticks. Walked, never stored:
// two copies of the same membership is the drift the server's
// portfolio_project_ids exists to reconcile.
export function portfolioDeepProjectIds(pf, allPortfolios) {
  const childrenOf = new Map();
  (allPortfolios || []).forEach((p) => {
    const key = p.parentId || '';
    if (!childrenOf.has(key)) childrenOf.set(key, []);
    childrenOf.get(key).push(p);
  });
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || seen.has(node.id)) return;
    seen.add(node.id);
    (node.projectIds || []).forEach((id) => out.push(id));
    (childrenOf.get(node.id) || []).forEach(walk);
  };
  walk(pf);
  return out;
}

// Custom fields are scoped to projects; empty `projectIds` = global, which is how
// every field behaved before scoping, so nothing changes until an admin narrows
// one. Outside a project only global fields apply - a project-specific field has
// no meaning on a task that isn't in that project.
export const fieldsForProject = (customFields, projectId) =>
  (customFields || []).filter((f) => {
    // A field can apply to tasks, projects, or both (appliesTo is a list) -
    // only the ones that include 'task' show as a task column. Missing
    // appliesTo = a field created before project-scoped fields existed.
    if (!(f.appliesTo || ['task']).includes('task')) return false;
    const ids = (f.projectIds || []).filter(Boolean);
    return ids.length === 0 || (projectId ? ids.includes(projectId) : false);
  });

/** Must a new task in `projectId` carry a value for field `f`? Mirrors the
 *  server's field_required_in (routers/task_config.py), which refuses the
 *  create otherwise: required everywhere the field applies (`required`), or
 *  in this project specifically (`requiredProjectIds`, Oct 13 2026). Never a
 *  read-only field - it cannot be filled in. */
export function isFieldRequiredIn(f, projectId) {
  if (!f || f.readOnly || !fieldsForProject([f], projectId || '').length) return false;
  if (f.required) return true;
  return !!projectId && (f.requiredProjectIds || []).includes(projectId);
}

// ── Subtask order (Oct 13 2026) ─────────────────────────────────────────────
const SUB_PRIORITY_RANK = { urgent: 0, high: 1, medium: 2, low: 3 };

/** A task's subtasks in the order they show. By default the soonest due date
 *  first, and among the same due date the higher priority first (a subtask
 *  with no due date goes last); then the order they were added in. Once
 *  someone drags them (the parent's subtaskOrder is "manual") it is the order
 *  they were dragged into - each subtask's `position`. */
export function orderSubtasks(subtasks, parent) {
  const added = (a, b) => (Number(a.position) || 0) - (Number(b.position) || 0)
    || String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  const list = [...(subtasks || [])];
  if (parent?.subtaskOrder === 'manual') return list.sort(added);
  const due = (t) => (t.dueOn ? String(t.dueOn).slice(0, 10) : '9999-99-99');
  const rank = (t) => SUB_PRIORITY_RANK[t.priority] ?? 2;
  return list.sort((a, b) => due(a).localeCompare(due(b)) || rank(a) - rank(b) || added(a, b));
}

/** The positions to write after moving subtask `id` to `toIndex` in `ordered`
 *  (the list as it shows): every subtask numbered 1, 2, 3... in the new order,
 *  only the ones that change - [{ id, position }]. */
export function reorderedPositions(ordered, id, toIndex) {
  const rest = ordered.filter((t) => t.id !== id);
  const moved = ordered.find((t) => t.id === id);
  if (!moved) return [];
  const at = Math.max(0, Math.min(toIndex, rest.length));
  const next = [...rest.slice(0, at), moved, ...rest.slice(at)];
  return next.map((t, i) => ({ id: t.id, position: i + 1 }))
    .filter((p) => Number(ordered.find((t) => t.id === p.id).position) !== p.position);
}

/** Where a task dropped into a manually sorted list goes: [{ id, position }]
 *  for it and for any row beside it that has to move to make room. `ordered`
 *  is the list as shown, smallest position first, without the dropped task;
 *  `at` is the place it lands. Usually that is the one row, halfway between
 *  its neighbors. Rows that share a position (older tasks all hold 0) leave
 *  nothing halfway, so the fewest rows on one side are spaced out with it. */
export function placedPositions(ordered, id, at) {
  const pos = (t) => Number(t?.position) || 0;
  const row = [...ordered.slice(0, at), { id }, ...ordered.slice(at)];
  const fit = (lo, hi) => {
    const before = lo > 0 ? pos(row[lo - 1]) : null;
    const after = hi < row.length - 1 ? pos(row[hi + 1]) : null;
    const n = hi - lo + 1;
    const step = before !== null && after !== null ? (after - before) / (n + 1) : 1;
    const first = before !== null ? before + step : after !== null ? after - n : 0;
    const out = row.slice(lo, hi + 1).map((t, i) => ({ id: t.id, position: first + i * step }));
    const all = [before, ...out.map((p) => p.position), after].filter((v) => v !== null);
    return all.every((v, i) => i === 0 || v > all[i - 1]) ? out : null;
  };
  for (let k = 0; ; k++) {
    const up = Math.max(0, at - k), down = Math.min(row.length - 1, at + k);
    const hit = fit(up, at) || fit(at, down) || (k >= row.length ? fit(0, row.length - 1) : null);
    if (hit) return hit;
  }
}

/** The create body for a copy of task `t` - Duplicate in the task drawer's
 *  menu (Oct 13 2026). The batch bar's copies are made by the server, which
 *  keeps the same things (task_import._copy_rows) - change both together. Copies what the task IS: title
 *  ("(copy)" added), description, project/also-in/team/section, assignees,
 *  collaborators, dates, priority, labels, estimate, milestone, custom
 *  fields. Not its history - comments, attachments, activity, time logged -
 *  and not its recurrence: a copy is a one-off, not a second series. So a
 *  copy starts Not Started, even of a recurring, missed or completed task.
 *  `overrides` win (a subtask copy passes its new parent). */
export function duplicateTaskData(t, overrides = {}) {
  const fresh = ['recurring', 'missed', 'completed'].includes(t.status) || t.completed;
  return {
    title: `${t.title} (copy)`, type: t.type || 'task', description: t.description || '',
    status: fresh ? 'not_started' : (t.status || 'not_started'), priority: t.priority || 'medium',
    projectId: t.projectId || '', projectIds: [...(t.projectIds || [])], teamId: t.teamId || '',
    sectionId: t.sectionId || '',
    assigneeIds: taskAssignees(t), ownerId: t.ownerId || '',
    followerIds: [...(t.followerIds || [])], dueOn: t.dueOn || '', startOn: t.startOn || '',
    tags: [...(t.tags || [])], estimateHours: t.estimateHours ?? null, isMilestone: !!t.isMilestone,
    customFieldValues: { ...(t.customFieldValues || {}) },
    // Show On Card (Oct 22 2026) - not a picked image: the copy has no files.
    cardPreviewMode: String(t.cardPreviewMode || '').startsWith('image:') ? '' : (t.cardPreviewMode || ''),
    // A private task's copy is private too (Oct 22 2026) - never wider than
    // what it was copied from. An org-wide one leaves it to the server (the
    // project's level, or the parent's when that is private) - and so does
    // one private only because of its parent (narrowedBy): the server makes
    // the copy private under its private parent the same way, so the
    // parent's people keep seeing it.
    ...(t.accessLevel && t.accessLevel !== 'org' && !(t.narrowedBy && t.narrowedBy === t.parentTaskId)
      ? { accessLevel: t.accessLevel } : {}),
    ...overrides,
  };
}

/** Every project a task is in: its own, then any it is "also in". */
export const taskProjectIdsOf = (task) =>
  [...new Set([task?.projectId, ...(task?.projectIds || [])].filter(Boolean))];

/** The change that gives `task` the repeat rule `rec`. A rule makes an open
 *  task Recurring, and taking it off puts a Recurring one back to Not Started.
 *  A finished or missed one sends the rule alone: any status but Completed
 *  reads as reopening it (the server's _resolve_completed). */
export const recurrencePatch = (task, rec) => (task.completed ? { recurrence: rec } : {
  recurrence: rec,
  status: rec?.freq ? 'recurring' : (task.status === 'recurring' ? 'not_started' : task.status),
});

/** The custom fields a task shows (Oct 13 2026): every field that is a column
 *  in ANY project the task is in - Property on IT Support shows on an IT
 *  Support task, also-in included - plus the ones used everywhere. Follows
 *  the task: moved out of a project, that project's fields drop off. */
export function fieldsForTask(customFields, task) {
  const pids = taskProjectIdsOf(task);
  return (customFields || []).filter((f) => (pids.length
    ? pids.some((pid) => fieldsForProject([f], pid).length > 0)
    : fieldsForProject([f], '').length > 0));
}

/** The projects (of the ones the task is in) that require field `f` - empty
 *  = not required for this task. A task with no project counts only the
 *  "required everywhere" switch. */
export function requiredByProjectsOf(f, task) {
  const pids = taskProjectIdsOf(task);
  if (!pids.length) return isFieldRequiredIn(f, '') ? [''] : [];
  return pids.filter((pid) => isFieldRequiredIn(f, pid));
}

/** The fields a new task in `projectId` has to fill in. */
export const requiredFieldsFor = (customFields, projectId) =>
  (customFields || []).filter((f) => isFieldRequiredIn(f, projectId));

/** Blank as far as "required" is concerned - list-shaped values (people,
 *  multiselect) are blank as [], which is not ''. */
export const isBlankValue = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

/** The custom fields that can be batch-set on these tasks (Oct 13 2026 -
 *  Property and the other custom columns had no batch control): one that
 *  applies to EVERY selected task's project, so a field scoped to one project
 *  is never written onto a task in another, and never a read-only one. */
export function bulkFieldsFor(customFields, tasks, selected) {
  const picked = (tasks || []).filter((t) => selected.has(t.id));
  if (!picked.length) return [];
  return (customFields || [])
    .filter((f) => !f.readOnly && picked.every((t) => fieldsForProject([f], t.projectId || '').length > 0))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));
}

// The custom fields that apply to the project entity itself (Location, etc.)
// - these render on the project record (ProjectsView), not as a task column.
// A field can be in both lists at once if it applies to both.
export const fieldsForProjectEntity = (customFields) =>
  (customFields || []).filter((f) => (f.appliesTo || []).includes('project'));

// The chosen option object for a select value, so callers can render its color.
// The id is asked first: an option keeps its id when it is renamed, so one
// option's name can be the id another one was made with.
export const fieldOption = (field, value) => {
  const opts = field?.options || [];
  return opts.find((o) => (o?.id ?? o) === value) || opts.find((o) => (o?.label ?? o) === value) || null;
};

// A project row -> the shape the Edit Project form holds. Lives here rather than
// in ProjectsView so both that screen and the project workspace's own Edit
// button build the identical form - and so ProjectsView keeps exporting only
// components (a non-component export there disables Fast Refresh for the file).
export const projectToForm = (p) => ({
  id: p.id, name: p.name || '', description: p.description || '', color: p.color || NX.blue,
  icon: p.icon || '',
  ownerId: p.ownerId || null,
  hrDepartmentId: p.hrDepartmentId || '', hrDepartmentName: p.hrDepartmentName || '',
  portfolioId: p.portfolioId || '',
  accessLevel: p.accessLevel || 'restricted',
  status: p.status || 'not_started', startOn: p.startOn || '', dueOn: p.dueOn || '', archived: !!p.archived,
  customFieldValues: p.customFieldValues || {},
  timeTracking: p.timeTracking || '',
  billedTo: p.billedTo || '',
  defaultView: p.defaultView || null,
});

/** The role a person holds on a project, as the backend's project_role_for
 *  reads it minus team grants: owner > editor > commenter > viewer, or null.
 *  Managers are owners everywhere; an org-level project makes everyone an
 *  editor; bare membership counts as editor. Used only to decide what to
 *  OFFER - the server enforces. */
export function projectRoleOf(project, email, isManager = false) {
  if (!project) return null;
  if (isManager) return 'owner';
  const me = (email || '').toLowerCase();
  if (!me) return null;
  if ((project.ownerId || '').toLowerCase() === me) return 'owner';
  const explicit = (project.memberRoles || {})[me];
  if (explicit) return explicit;
  if ((project.memberIds || []).map((x) => (x || '').toLowerCase()).includes(me)) return 'editor';
  if ((project.accessLevel || 'org') === 'org') return 'editor';
  return null;
}
const ROLE_RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
export const roleAtLeast = (role, min) => (ROLE_RANK[role] || 0) >= (ROLE_RANK[min] || 0);

/** projectRoleOf raised by any APPROVED team on the project the caller is in
 *  (the team's accessRole, default editor) - the server's project_role_for.
 *  Shared by taskRoleFor and the project-level checks (followRules.js). */
export function projectRoleWithTeams(project, email, teams = [], isManager = false) {
  if (!project) return null;
  if (isManager) return 'owner';
  const me = (email || '').toLowerCase();
  let role = projectRoleOf(project, me, false);
  if (!me) return role;
  for (const tm of teams || []) {
    if ((tm.approvalStatus || 'approved') !== 'approved') continue;
    if (!teamProjectIds(tm).includes(project.id)) continue;
    if (!(tm.memberIds || []).some((e) => (e || '').toLowerCase() === me)) continue;
    const r = tm.accessRole || 'editor';
    role = role && (ROLE_RANK[role] || 0) >= (ROLE_RANK[r] || 0) ? role : r;
  }
  return role;
}

/**
 * The caller's role on ONE task, decided the way the server decides it
 * (backend task_util.require_task_role + project_role_for), so the drawer can
 * stop offering controls that can only come back 403. The server stays the
 * authority; this only hides what it would refuse.
 *   - A manager (or Tasks Owner) is 'owner' - they bypass the check.
 *   - Anyone the task is assigned to counts as at least 'editor' on it -
 *     unless `countAssignee` is false: the checks that are about the PROJECT
 *     (require_project_role - adding a subtask, removing someone else's file)
 *     give an assignee nothing.
 *   - A task with no project anywhere up its parent chain is 'editor'.
 *   - Otherwise the best of projectRoleOf and any APPROVED team on that
 *     project the caller is in (team accessRole, default editor).
 * null = cannot be told from what this browser has (the project or a parent
 * is not loaded, or no grant is visible): callers keep today's controls.
 */
export function taskRoleFor(task, { projects = [], teams = [], taskById = null, email = '', isManager = false, countAssignee = true } = {}) {
  if (!task) return null;
  if (isManager) return 'owner';
  const me = (email || '').toLowerCase();
  if (!me) return null;
  const assigned = countAssignee && taskAssignees(task).some((e) => (e || '').toLowerCase() === me);
  const atLeast = (a, b) => ((ROLE_RANK[a] || 0) >= (ROLE_RANK[b] || 0) ? a : b);
  // The project is the primary one of the top of the parent chain - the
  // same walk as project_for_task.
  let cur = task;
  for (let depth = 0; cur && !cur.projectId && cur.parentTaskId && depth < 20; depth++) {
    const parent = taskById?.[cur.parentTaskId];
    if (!parent) return assigned ? 'editor' : null;
    cur = parent;
  }
  const projectId = cur?.projectId || '';
  if (!projectId) return 'editor';
  const project = (projects || []).find((p) => p.id === projectId);
  if (!project) return assigned ? 'editor' : null;
  let role = projectRoleWithTeams(project, me, teams, false);
  // A facility's store manager hands out its Cubby tasks (12/15/2026, the
  // server's require_task_role).
  const handsOut = countAssignee && !!task.cubbyTaskId && (project.cubbyManagerIds || []).includes(me);
  if (assigned || handsOut) role = role ? atLeast(role, 'editor') : 'editor';
  // A role name this file does not know is not guessed at.
  return ROLE_RANK[role] ? role : null;
}

/** Which view and grouping a project opens with for this person (Oct 2026):
 *  their own choice IN this project, else the project's default, else how
 *  they look at task lists generally. */
export function effectiveProjectView(projViews, project, globalView, globalGroup) {
  const mine = (project && projViews?.[project.id]) || {};
  const def = project?.defaultView || {};
  return {
    view: mine.view || def.view || globalView,
    group: mine.group || def.group || globalGroup,
    source: mine.view || mine.group ? 'mine' : def.view || def.group ? 'project' : 'global',
  };
}

export const isSection = (t) => t.type === 'section';
export const isSubtask = (t) => !!t.parentTaskId;

/** Top-level, non-section tasks. Accepts a list or an id→task map. */
export function topLevel(tasks) {
  const list = Array.isArray(tasks) ? tasks : Object.values(tasks || {});
  return list.filter((t) => !isSubtask(t) && !isSection(t));
}

// Blank-valued tasks sort LAST ascending (and so first descending, which is
// what `dir: 'desc'` reversing the whole list means) - the same place the
// dueOn '9999' trick has always put them.
const byText = (get) => (a, b) => {
  const x = String(get(a) ?? '').trim();
  const y = String(get(b) ?? '').trim();
  if (!x && !y) return 0;
  if (!x) return 1;
  if (!y) return -1;
  return x.localeCompare(y, 'en', { sensitivity: 'base' });
};
const byNum = (get) => (a, b) => {
  const raw = (t) => { const v = get(t); return v === '' || v === null || v === undefined ? null : Number(v); };
  const x = raw(a); const y = raw(b);
  if (x === null && y === null) return 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return x - y;
};

const SORTERS = {
  // Drag order (position - see backend models.Task.position). Untouched tasks
  // default to their creation time, so a list nobody has dragged yet still
  // reads in the order tasks were made, same as the no-op comparator before.
  manual: (a, b) => (a.position ?? 0) - (b.position ?? 0),
  title: (a, b) => (a.title || '').localeCompare(b.title || ''),
  dueOn: (a, b) => (a.dueOn || '9999').localeCompare(b.dueOn || '9999'),
  priority: (a, b) => PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority),
  estimate: byNum((t) => t.estimateHours),
  actual: byNum((t) => t.actualHours),
  // The Timeline column draws a bar from start to due, so it reads as start
  // date, falling back to due for a task that only has one end.
  timeline: byText((t) => t.startOn || t.dueOn || ''),
};

// Sorters that need an id resolved to the name actually on screen. Sorting the
// Person / Project / Team columns by their raw id would order rows by
// something invisible - an email's local part or a uuid. ctx comes from the
// view (nameOf/projectName/teamName); without it these degrade to the id,
// which is exactly what they did before.
const CTX_SORTERS = {
  // The built-in statuses, then the custom ones in their own order
  // (ctx.statusOrder), then any status neither knows, each kept together.
  // Missed is in no order - nobody can pick it - and sits with Completed.
  status: (ctx) => {
    const order = ctx.statusOrder || STATUS_ORDER;
    const rank = (s) => {
      if (s === 'missed') return order.indexOf('completed') + 0.5;
      const n = order.indexOf(s);
      return n < 0 ? order.length : n;
    };
    const of = (t) => t.status || 'not_started';
    return (a, b) => rank(of(a)) - rank(of(b)) || of(a).localeCompare(of(b));
  },
  assignee: (ctx) => byText((t) => taskAssignees(t).map((e) => ctx.nameOf?.(e) || e).join(', ')),
  project: (ctx) => byText((t) => (t.projectId ? (ctx.projectName?.(t.projectId) || t.projectId) : '')),
  team: (ctx) => byText((t) => (t.teamId ? (ctx.teamName?.(t.teamId) || t.teamId) : '')),
  // A task has SEVERAL collaborators, so it sorts by the alphabetically first
  // of them - which groups a list by who is on each task, the question the
  // column's avatar stack is actually answering. Counting them instead would
  // order by a number nothing on screen shows.
  collaborators: (ctx) => byText((t) => (t.followerIds || [])
    .map((e) => ctx.nameOf?.(e) || e)
    .sort((a, b) => String(a).localeCompare(String(b), 'en', { sensitivity: 'base' }))[0] || ''),
};

// A custom field sorts by its OWN order where it has one - a select by the order
// its options are defined in (Design before Build), which is what makes a stage or
// severity field read correctly. Numbers sort numerically, else text. Empty last.
// A formula column sorts by its computed value (ctx.formulaSortValue, from
// tasks/formula.js): numbers and dates by size, text by letters, blanks and
// "#Error" rows last. One column can mix kinds row to row, so numbers come
// before text rather than comparing the two.
function customFieldSorter(field, ctx = {}) {
  const order = (field?.options || []).map((o) => (o?.id ?? o));
  const rank = (t) => {
    if (field.type === 'formula') return ctx.formulaSortValue ? ctx.formulaSortValue(t, field) : null;
    const v = taskFieldValue(t, field.id);
    if (v === undefined || v === null || v === '') return null;
    if (field.type === 'select') { const i = order.indexOf(v); return i === -1 ? order.length : i; }
    if (field.type === 'number') return Number(v);
    if (field.type === 'checkbox') return v ? 0 : 1;
    return String(v).toLowerCase();
  };
  return (a, b) => {
    const x = rank(a); const y = rank(b);
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    if (typeof x !== typeof y) return typeof x === 'number' ? -1 : 1;
    return typeof x === 'string' ? x.localeCompare(y) : x - y;
  };
}

export function sortTasks(list, sort = { key: 'manual', dir: 'asc' }, customFields = [], ctx = {}) {
  const fieldId = cfFieldId(sort.key);
  const field = fieldId ? (customFields || []).find((f) => f.id === fieldId) : null;
  const fn = field ? customFieldSorter(field, ctx)
    : CTX_SORTERS[sort.key] ? CTX_SORTERS[sort.key](ctx)
    : (SORTERS[sort.key] || SORTERS.manual);
  const out = [...list].sort(fn);
  return sort.dir === 'desc' ? out.reverse() : out;
}

/** The context a new task inherits when added under a given group section -
 *  so "Do Today" dates it today, a status column sets that status, a project
 *  group scopes it to that project, etc. (Asana's add-from-anywhere flow). */
export function groupAddDefaults(group, key, g = null) {
  if (key === CUBBY_GROUP) return {};
  // Under a custom-field group, a new task inherits that group's value - the
  // same "add where you're looking" behavior status/priority groups have.
  const cfId = cfFieldId(group);
  if (cfId) return key && key !== '-' ? { customFieldValues: { [cfId]: key } } : {};
  if (group === 'date') {
    const today = todayISO();
    if (key === 'today' || key === 'overdue') return { dueOn: today };
    if (key === 'week') return { dueOn: addDays(today, 7) };
    if (key === 'later') return { dueOn: addDays(today, 14) };
    return {}; // "No Due Date" stays undated
  }
  if (group === 'status') return { status: key };
  // A label group (Oct 22 2026): the new task carries that label, as the
  // group spells it (`g.labelName`); "No Label" adds none.
  if (group === 'label') return g?.labelName ? { tags: [g.labelName] } : {};
  // A project's section is a field on the task; a personal (My Tasks) section
  // is not, and is filed by the caller after the create.
  if (group === 'section') return { sectionId: key === '-' ? '' : key };
  if (group === 'priority') return { priority: key };
  if (group === 'project') return key && key !== '-' ? { projectId: key } : {};
  if (group === 'team') return key && key !== '-' ? { teamId: key } : {};
  return {}; // assignee, none
}

/** A patch whose customFieldValues is a PARTIAL change (one field set by a
 *  group drag), merged over the task's current values. PATCH /tasks/{id}
 *  merges too (12/22/2026: a field is cleared by sending it empty, never by
 *  leaving it out); the whole dict is still sent so the optimistic row on
 *  screen keeps every other value. Anything else in the patch passes through untouched;
 *  a full dict built from the task already is unchanged by the merge. */
export function withTaskFields(task, patch) {
  if (!patch || !patch.customFieldValues) return patch;
  return { ...patch, customFieldValues: { ...(task?.customFieldValues || {}), ...patch.customFieldValues } };
}

/** The key of the section Cubby's tasks stand in. Nothing is dropped into it
 *  or added under it: a task is there because it came from Cubby. */
export const CUBBY_GROUP = 'cubby';

/** Group tasks by a GroupBy key. Returns [{ key, label, tasks }] ordered sensibly.
 *
 *  With `ctx.cubbySection` the open tasks that came in from Cubby are one
 *  section of their own, after the rest of the open work, whatever the grouping - on My Tasks, in a
 *  project and on a person's tasks (Sagar, 12/09/2026; Neil, 12/14/2026: "see
 *  the non-Cubby items quickly" and not "get inundated by this wall of
 *  items"). By itself, in any project Cubby's tasks land in: nothing to set
 *  up for a new store. Completed ones stay with the completed work, and one
 *  somebody filed in a Custom section stays where they put it. */
export function groupTasks(list, group, ctx = {}) {
  if (ctx.cubbySection && group && group !== 'none') {
    const sections = new Set(group === 'section' ? (ctx.sections || []).map((x) => x.id) : []);
    const filed = (t) => sections.has(ctx.sectionOf ? ctx.sectionOf(t) : t.sectionId);
    const cubby = list.filter((t) => t.cubbyTaskId && !t.completed && !filed(t));
    if (cubby.length) {
      const inIt = new Set(cubby);
      const rest = groupBy(list.filter((t) => !inIt.has(t)), group, ctx);
      const own = { key: CUBBY_GROUP, label: 'From Cubby', tasks: cubby, cubby: true };
      // By status, finished work stays at the very end.
      const at = group === 'status' ? rest.findIndex((g) => g.key === 'completed') : -1;
      return at < 0 ? [...rest, own] : [...rest.slice(0, at), own, ...rest.slice(at)];
    }
  }
  return groupBy(list, group, ctx);
}

function groupBy(list, group, ctx) {
  if (!group || group === 'none') return [{ key: 'all', label: '', tasks: list }];
  // Date grouping → the export's four semantic buckets, always all shown.
  if (group === 'date') {
    const today = todayISO();
    const weekEnd = addDays(today, 7);
    // Named for what is in them (12/10/2026): 'recent' only ever held the
    // tasks with no due date (My Day's Recently Assigned is a different
    // thing), overdue work no longer hides inside Do Today, and the 'week'
    // bucket is the next seven days, not next week. The keys stay, so a
    // collapsed group stays collapsed. The order is by urgency (Neil,
    // 12/16/2026): Overdue leads and No Due Date is last - it led before, so
    // My Tasks opened on the least urgent work with Overdue halfway down.
    const out = [
      { key: 'overdue', label: 'Overdue', tasks: [], tone: 'late' },
      { key: 'today', label: 'Do Today', tasks: [] },
      { key: 'week', label: 'Do in the Next 7 Days', tasks: [] },
      { key: 'later', label: 'Do Later', tasks: [] },
      { key: 'recent', label: 'No Due Date', tasks: [] },
    ];
    const by = Object.fromEntries(out.map((b) => [b.key, b]));
    for (const t of list) {
      const k = !t.dueOn ? 'recent' : (t.dueOn < today && !t.completed) ? 'overdue' : t.dueOn <= today ? 'today' : t.dueOn <= weekEnd ? 'week' : 'later';
      by[k].tasks.push(t);
    }
    // Overdue shows only when there is some - nothing can be dropped into it.
    return out.filter((b) => b.key !== 'overdue' || b.tasks.length);
  }
  // Custom: the person's own sections (Oct 13 2026 - "make my own categories
  // and name them", e.g. annual vs. general recurring tasks). ctx.sections is
  // the ordered list ({ id, name }), ctx.sectionOf(task) the id a task is
  // filed under. "No Section" leads (where new and unfiled tasks land), then
  // every section in order - empty ones too, so a task can be dropped in.
  if (group === 'section') {
    const secs = ctx.sections || [];
    const known = new Set(secs.map((x) => x.id));
    const none = { key: '-', label: 'No Section', tasks: [], section: true };
    const out = secs.map((x) => ({ key: x.id, label: x.name, tasks: [], section: true, sectionId: x.id }));
    const byKey = Object.fromEntries(out.map((g) => [g.key, g]));
    for (const t of list) {
      const sid = ctx.sectionOf ? ctx.sectionOf(t) : t.sectionId;
      (sid && known.has(sid) ? byKey[sid] : none).tasks.push(t);
    }
    return [none, ...out];
  }
  // By label (Oct 22 2026, the List view): a task with several labels is
  // listed under EACH of them, like a shared task under each assignee, so the
  // group counts add up to more than the rows. Groups run A-Z by the name
  // shown (the company's display name, ctx.labelMap); "No Label" comes last.
  // Keys are prefixed so a label never shares a collapsed-group key with a
  // status or priority group. A group is named as the Board's label lanes
  // name theirs: the company's display name, else the spelling most of these
  // tasks use (labels.labelsInUse).
  if (group === 'label') {
    const map = ctx.labelMap || null;
    const spelled = new Map(labelsInUse(list).map((r) => [r.key, r.name]));
    const byKey = new Map();
    const none = { key: '-', label: 'No Label', tasks: [] };
    for (const t of list) {
      const keys = new Set();
      for (const tag of t.tags || []) { const k = labelKey(tag); if (k) keys.add(k); }
      if (!keys.size) { none.tasks.push(t); continue; }
      for (const k of keys) {
        if (!byKey.has(k)) {
          const name = labelName(spelled.get(k), map);
          byKey.set(k, { key: `label:${k}`, label: name, labelName: name, color: labelTone(name, map).dot, tasks: [] });
        }
        byKey.get(k).tasks.push(t);
      }
    }
    const out = [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }));
    return none.tasks.length ? [...out, none] : out;
  }
  const buckets = new Map();
  const push = (k, label, t) => {
    if (!buckets.has(k)) buckets.set(k, { key: k, label, tasks: [] });
    buckets.get(k).tasks.push(t);
  };
  // Grouping by a custom field. Every option gets a bucket even when empty, so a
  // board grouped by Stage shows the stages nobody has reached yet; the option's
  // own color carries through to the header, as status/priority colors do.
  const cfId = cfFieldId(group);
  if (cfId) {
    const field = (ctx.customFields || []).find((f) => f.id === cfId);
    if (!field) return [{ key: 'all', label: '', tasks: list }];
    const opts = (field.options || []).map((o) => (typeof o === 'string' ? { id: o, label: o, color: '' } : o));
    const out = opts.map((o) => ({ key: o.id, label: o.label, color: o.color, tasks: [] }));
    const byKey = Object.fromEntries(out.map((g) => [g.key, g]));
    const none = { key: '-', label: `No ${field.name}`, tasks: [] };
    for (const t of list) {
      const v = taskFieldValue(t, cfId);
      const bucket = (v !== undefined && v !== null && v !== '')
        ? (byKey[v] || (byKey[v] = out[out.push({ key: String(v), label: String(v), tasks: [] }) - 1]))
        : none;
      bucket.tasks.push(t);
    }
    return [...out, ...(none.tasks.length ? [none] : [])];
  }
  // Callers may pass merged status metadata/order (built-in + custom) via ctx so
  // group-by-status headers + ordering reflect Manage → Custom Statuses.
  const statusMeta = ctx.statusMeta || STATUS_META;
  const statusOrder = ctx.statusOrder || STATUS_ORDER;
  for (const t of list) {
    if (group === 'status') push(t.status || 'not_started', statusMeta[t.status]?.label || t.status, t);
    else if (group === 'priority') push(t.priority || 'low', (t.priority || 'low').replace(/^\w/, (c) => c.toUpperCase()), t);
    else if (group === 'assignee') {
      // A shared task appears under EVERY person assigned to it, not just the
      // first. Grouping by assignee answers "what is on each person's plate",
      // and a task two people share is genuinely on both - showing it only
      // under the primary made it look like the second person had nothing
      // (reported on the board's Assignee swimlanes, Aug 2026).
      //
      // The consequence is deliberate: the per-group counts add up to more than
      // the number of rows in the list, because the same task is counted for
      // each person carrying it. That is the same reading the Workload view
      // already uses.
      const people = taskAssignees(t);
      if (!people.length) push('-', 'Unassigned', t);
      else for (const who of people) push(who, ctx.nameOf ? ctx.nameOf(who) : who, t);
    }
    else if (group === 'project') { const pid = ctx.taskById ? effectiveProjectId(t, ctx.taskById) : t.projectId; push(pid || '-', ctx.projectName?.(pid) || 'No Project', t); }
    else if (group === 'team') push(t.teamId || '-', ctx.teamName?.(t.teamId) || 'No Team', t);
    else if (group === 'date') push(t.dueOn || '-', t.dueOn || 'No Due Date', t);
    else push('all', '', t);
  }
  let arr = [...buckets.values()];
  // Status and priority carry a MEANING, so their group headers use the status/
  // priority color the chips and progress bar already use. The colorForKey fallback
  // hashes the key into an avatar palette, which made "Completed" orange. Groupings
  // with no inherent color (assignee/project/team/date) still use that hash.
  if (group === 'status') {
    // A status outside the order (Missed - system-only, never in a picker)
    // groups after everything else rather than first (indexOf -1).
    const rank = (k) => { const n = statusOrder.indexOf(k); return n < 0 ? statusOrder.length : n; };
    arr.sort((a, b) => rank(a.key) - rank(b.key));
    for (const g of arr) g.color = statusMeta[g.key]?.color;
  }
  if (group === 'priority') {
    arr.sort((a, b) => PRIORITY_ORDER.indexOf(a.key) - PRIORITY_ORDER.indexOf(b.key));
    for (const g of arr) g.color = PRIORITY_META[g.key]?.color;
  }
  return arr;
}

export function taskStats(list) {
  const total = list.length;
  const completed = list.filter((t) => t.completed).length;
  const inProgress = list.filter((t) => t.status === 'in_progress' && !t.completed).length;
  const overdue = list.filter((t) => t.dueOn && t.dueOn < todayISO() && !t.completed).length;
  return { total, completed, inProgress, overdue, pct: total ? Math.round((completed / total) * 100) : 0 };
}

// ── Clipboard ────────────────────────────────────────────────────────────────
/** Image files from a paste event (Ctrl+V screenshot). Pasted blobs sometimes
 *  arrive nameless - give them one so upload paths that read `f.name` work. */
export function filesFromPaste(e) {
  const out = [];
  for (const item of e.clipboardData?.items || []) {
    if (item.type?.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) out.push(f.name ? f : new File([f], `paste-${Date.now()}.png`, { type: f.type || 'image/png' }));
    }
  }
  return out;
}

// Shared by every attach entry point (Attachments tab, comment composers,
// create modal, quick-create sheet, description "+ Attach file") - one
// File-to-TaskAttachment upload path instead of copies drifting apart.
// `extra` is spread into the create body; the comment composers pass
// { comment_id } so the attachment shows up inline under that comment instead
// of only in the flat task-level list.
// Bytes go browser -> Supabase Storage (`task-files` bucket, public, immutable
// cache), same as tickets' uploadTicketEvidence - works for any size up to the
// cap, unlike the old inline-data-URL scheme which silently recorded anything
// over 2 MB as a link-less row nobody could ever open. The data-URL branch
// survives only as the no-storage-creds local-dev fallback. A failed upload
// still records the row (url '') so the attempt isn't silently lost; renderers
// show those struck through.
const ATTACHMENT_MAX_INLINE = 2 * 1024 * 1024;   // local-dev fallback only
const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export function attachmentKindOf(file) {
  if (file.type.startsWith('image/')) return 'image';
  const media = mediaKind(file);   // a voice note or a video (lib/voice.js), .mov with no type included
  if (media) return media;
  return 'doc';
}

/** A stored attachment row that is a voice note: kind 'audio', or an older
 *  row whose name or URL says so. Plays in place instead of downloading. */
export function isAudioAttachment(a) {
  if (!a) return false;
  if (a.kind === 'audio') return true;
  if (a.kind && a.kind !== 'doc') return false;
  return /\.(m4a|mp3|aac|ogg|oga|wav|weba|opus)($|\?)/i.test(`${a.name || ''} ${a.url || ''}`) || /^voice-note-\d+\./i.test(a.name || '');
}

/** Voice notes and videos picked for a task (Neil, Oct 30 2026): each gets
 *  its real content type (an iPhone .mov can come with none), and one over
 *  its limit (lib/voice.js MEDIA_MAX) is refused with the reason. Any other
 *  file passes as it is. -> { files, refused: [message] } */
export function screenTaskFiles(list) {
  const files = [];
  const refused = [];
  for (const f of Array.from(list || [])) {
    if (!mediaKind(f)) { files.push(f); continue; }
    const bad = checkMedia(f);
    if (bad) refused.push(`${f.name}: ${bad}`);
    else files.push(withType(f));
  }
  return { files, refused };
}
// `folder` keeps other modules' files apart in the bucket (What's New
// screenshots and attachments use 'whats-new', Notes' voice notes and videos
// 'notes' with a 50 MB `maxBytes`).
export async function storeTaskFile(file, onProgress, folder = 'tasks', maxBytes = ATTACHMENT_MAX_BYTES) {
  if (!supabase) {
    if (file.size > ATTACHMENT_MAX_INLINE) return '';
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(typeof r.result === 'string' ? r.result : '');
      r.onerror = () => resolve('');
      r.readAsDataURL(file);
    });
  }
  if (file.size > maxBytes) throw new Error(`file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
  const ext = (file.name.split('.').pop() || 'dat').toLowerCase();
  const path = `${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  // XHR instead of supabase.storage.upload solely for upload.onprogress -
  // supabase-js exposes no progress events, and a 20 MB video otherwise looks
  // frozen. Same endpoint, same anon-key auth, same immutable-cache header the
  // client would have sent.
  await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${supabaseUrl}/storage/v1/object/task-files/${path}`);
    xhr.setRequestHeader('authorization', `Bearer ${supabaseAnonKey}`);
    xhr.setRequestHeader('apikey', supabaseAnonKey);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('cache-control', 'max-age=31536000');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let msg = `upload failed (${xhr.status})`;
      try { msg = JSON.parse(xhr.responseText).message || msg; } catch { /* not JSON */ }
      // The storage's answer, so a caller can tell a refusal from no signal
      // (field offline, lib/offline/outbox.js classify).
      reject(Object.assign(new Error(msg), { status: xhr.status }));
    };
    xhr.onerror = () => reject(Object.assign(new Error('upload failed'), { isNetworkError: true }));
    xhr.send(file);
  });
  return toViewUrl(supabase.storage.from('task-files').getPublicUrl(path).data.publicUrl);
}
/** A data: URL as a File, for re-uploading an inline image. */
export function dataUrlToFile(dataUrl, name) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl || '');
  if (!m) return null;
  const type = m[1] || 'application/octet-stream';
  const raw = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new File([bytes], name, { type });
}

/** Moves images pasted into a description out of the text and onto the task.
 *
 *  A picture pasted before the task exists (the Create Task form) can only be
 *  held inline, as a data: URL - there is nothing to attach it to yet. Left
 *  that way it bloats the description (a single screenshot is ~1 MB of text),
 *  never shows under Attachments, and the Asana sync skips it. Once the task
 *  has an id, each inline image is uploaded as a task attachment and its src
 *  swapped for the stored file's URL, so the description still shows it in
 *  place - it just points at the file now.
 *
 *  `upload(file)` returns the saved attachment row. An image whose upload fails,
 *  or that comes back inline anyway (no storage configured), keeps its data:
 *  URL: still visible, never worse than before. Returns the rewritten HTML, or
 *  the input unchanged when there was nothing to move. */
export async function externalizeInlineImages(html, upload) {
  const src = String(html || '');
  const found = [...new Set([...src.matchAll(/<img\b[^>]*?\bsrc="(data:image\/[^"]+)"/gi)].map((m) => m[1]))];
  if (!found.length) return src;
  let out = src;
  let n = 0;
  for (const dataUrl of found) {
    n += 1;
    const ext = (/^data:image\/([a-z0-9.+-]+)/i.exec(dataUrl)?.[1] || 'png').replace('jpeg', 'jpg').replace('svg+xml', 'svg');
    const file = dataUrlToFile(dataUrl, `pasted-image-${n}.${ext}`);
    if (!file) continue;
    const row = await upload(file).catch(() => null);
    const url = row?.url || '';
    if (url && !url.startsWith('data:')) out = out.split(`src="${dataUrl}"`).join(`src="${url}"`);
  }
  return out;
}

/** A comment's pictures still held inline (pasted into a reply or an edit),
 *  stored as files, the comment pointing at them - never megabytes of picture
 *  in its text. One that could not be stored stays inline. */
export const storeInlineImages = (html) => externalizeInlineImages(html, async (file) => ({ url: await storeTaskFile(file) }));

export async function uploadTaskAttachment(taskId, file, extra = {}, onProgress) {
  const size = `${Math.max(1, Math.round(file.size / 1024))} KB`;
  const kind = attachmentKindOf(file);
  let url = '';
  try {
    // A video may be up to 50 MB (lib/voice.js MEDIA_MAX), like one in a note.
    url = await storeTaskFile(file, onProgress, 'tasks', kind === 'video' ? MEDIA_MAX.video : undefined);
  } catch (e) {
    dialog.alert(`"${file.name}" couldn't be stored: ${e?.message || 'upload failed'}. Remove the attachment and try again.`);
  }
  return api.addTaskAttachment(taskId, { name: file.name, size, kind, url, ...extra });
}

/** Upload New Version (Oct 22 2026): stores `file` the same way, then makes
 *  it the current version of attachment `attachmentId`'s file. Unlike a new
 *  attachment, a file that could not be stored is NOT recorded - a blank
 *  current version would hide the good one behind it - so it throws and the
 *  caller says so. */
export async function uploadTaskAttachmentVersion(attachmentId, file, onProgress) {
  const size = `${Math.max(1, Math.round(file.size / 1024))} KB`;
  const url = await storeTaskFile(file, onProgress);
  if (!url) throw new Error('the file could not be stored');
  return api.addTaskAttachmentVersion(attachmentId, { name: file.name, size, kind: attachmentKindOf(file), url });
}

/** Delete the selected tasks as ONE batch (store.deleteTasks): one "Deleted N
 *  tasks" toast whose Undo restores them all, and a refusal is reported with
 *  how many failed instead of vanishing. Shared with Data Quality. */
export async function deleteSelectedTasks(store, ids) {
  const r = await store.deleteTasks(ids);
  if (r?.failed) {
    const why = r.error?.message ? ` ${r.error.message}` : '';
    await dialog.alert(
      r.deleted
        ? `Deleted ${r.deleted} of ${ids.length} tasks. ${r.failed} could not be deleted and ${r.failed === 1 ? 'is' : 'are'} back in the list.${why}`
        : `${r.failed === 1 ? 'The task' : `The ${r.failed} tasks`} could not be deleted.${why}`,
      { title: 'Some Tasks Were Not Deleted' },
    );
  }
  return r;
}

// WIP limits are per BOARD (Oct 21 2026): one project's "In Progress: 3" used
// to sit on every board, My Tasks included, because they shared one key.
// Still this browser only - there is no server copy. The old shared key
// ('nexus.board.wip') is left alone and no longer read: nobody can say which
// board its numbers were meant for, so each board starts with no limit.
export const wipStorageKey = (lockedProjectId, defaultAssigneeId) => (
  `nexus.board.wip:${lockedProjectId ? `project:${lockedProjectId}` : defaultAssigneeId ? 'mine' : 'all'}`
);

/** Upload files onto a task one after another. Resolves to the ones that did
 *  NOT attach ([{ name, error }]) - a create/save flow reports them rather
 *  than swallowing the failure (they used to be .catch(() => {})). */
export async function uploadFilesToTask(taskId, files) {
  const failed = [];
  for (const f of files || []) {
    try { await uploadTaskAttachment(taskId, f); } catch (e) { failed.push({ name: f.name, error: e?.message || '' }); }
  }
  return failed;
}

/** What to tell someone whose task was made but some of its subtasks were
 *  not: each one named ([{ title, error }]), so it can be added again. */
export function notAddedText(failed) {
  const names = failed.map((x) => `"${x.title}"`).join(', ');
  const why = failed.find((x) => x.error)?.error;
  return `The task was created, but ${failed.length === 1 ? 'this subtask was' : `${failed.length} subtasks were`} not added: ${names}.${why ? ` ${why}` : ''} Open the task and add ${failed.length === 1 ? 'it' : 'them'} again under Subtasks.`;
}

/** What to tell someone whose task saved but some files did not attach. */
export function notAttachedText(failed, verb = 'created') {
  const names = failed.map((x) => `"${x.name}"`).join(', ');
  const why = failed.find((x) => x.error)?.error;
  return `The task was ${verb}, but ${failed.length === 1 ? 'this file' : `${failed.length} files`} did not attach: ${names}.${why ? ` ${why}` : ''} Open the task and add ${failed.length === 1 ? 'it' : 'them'} again from Attachments.`;
}

// ── Dates ────────────────────────────────────────────────────────────────────
// One date format for the whole module: mm/dd/yyyy. The views previously each
// rolled their own (`Jul 15`, `15 July 2026`, locale default…), so a task's due
// date read differently depending on which screen you were looking at. These now
// delegate to the canonical US formatter (lib/datetime) so the whole app agrees.

/** mm/dd/yyyy - e.g. 07/15/2026. Returns '' for empty, the raw value if unparseable. */
/** A due date as a person reads it on a list (12/10/2026): "Today",
 *  "Tomorrow", otherwise the US date. Words, never a pill (Neil, 11/17/2026:
 *  "Due Today" in a pill is the look he retired). */
export function dueWords(iso) {
  if (!iso) return '';
  const t = todayISO();
  if (iso === t) return 'Today';
  if (iso === addDays(t, 1)) return 'Tomorrow';
  return fmtDate(iso);
}

export function fmtDate(v) {
  return usFormatDate(v, v || '');
}

/** mm/dd/yyyy, h:mm AM/PM - for activity/comment timestamps. */
export function fmtDateTime(v) {
  return usFormatDateTime(v, v || '');
}

/** 1.25 -> "1h 15m", 30 -> "1d 6h" (drops any component that's zero - a day
 * count only appears once a task's estimate/actual actually crosses 24h) -
 * the estimate/actual fields store plain float hours, but showing "30h" or
 * "1.25h" isn't a format anyone reads at a glance. */
export function fmtHours(h) {
  const total = Math.round((Number(h) || 0) * 60);
  if (!total) return '0h';
  const dd = Math.floor(total / (24 * 60));
  const hh = Math.floor((total % (24 * 60)) / 60);
  const mm = total % 60;
  return [dd && `${dd}d`, hh && `${hh}h`, mm && `${mm}m`].filter(Boolean).join(' ');
}

/** The id from a copied "Copy Task Link" (?task=<id>), or '' if this page load
 * didn't come from one. Read once at mount - the workspace views pass this as
 * the initial value of their `openId` state so the drawer opens automatically. */
export function taskIdFromUrl() {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('task') || '';
}

/** Two rich-text documents that say the same thing: the same HTML, or both
 * nothing but empty paragraphs ('' and the editor's '<p></p>'). A picture
 * with no words is a document, so this is stricter than RichDescription's
 * isEmptyDoc. An unchanged description must not save (11/17/2026). */
const blankDoc = (html) => /^(?:<p>\s*<\/p>)*$/.test(String(html || ''));
/** Nothing in it at all: no words and no picture. What a comment box goes by -
 *  a screenshot says something without a word (isEmptyDoc reads words only). */
export const isBlankDoc = (html) => !/<img\b[^>]*?\ssrc\s*=\s*["']?[^"'\s>]/i.test(String(html || ''))
  && !String(html || '').replace(/<[^>]*>/g, '').trim();
export const sameDoc = (a, b) => String(a || '') === String(b || '') || (blankDoc(a) && blankDoc(b));

/** Take ?task= off the address once a view has read it (11/17/2026). Left
 * there, the NEXT Tasks tab to mount read it too - a tab's first render runs
 * before App rewrites the address - and reopened a task the person had just
 * closed. Called from a layout effect, so it lands before an open drawer adds
 * its own history entry on a phone (lib/useBackToClose.js). */
export function clearTaskIdFromUrl() {
  if (!taskIdFromUrl()) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('task');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  } catch { /* the address keeps the link; the drawer still opened */ }
}

/** ?project=<id> - the project a followed project's email links to (Oct 22 2026). */
export function projectIdFromUrl() {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('project') || '';
}

/** Asana-imported comments are stamped "[Asana · Name · date]\n<text>" so the
 * original author survives even when the Asana account has no matching Nexus
 * email (import falls back to author_email "asana-sync"). Pull that name out
 * so it can be shown as the real author instead of a raw fallback string, and
 * drop the bracket line from the rendered body so it isn't shown twice.
 * Notes typed in Cubby arrive the same way, "[Cubby · Name · date]" (cubby_tasks.py). */
export function parseImportedAuthor(body) {
  const s = body || '';
  const m = /^\[(?:Asana|Cubby) · ([^·\]]+?)(?:\s*·\s*(\d{4}-\d{2}-\d{2}))?\]\n?/.exec(s);
  if (m) return { name: m[1].trim(), date: m[2] || '', text: s.slice(m[0].length) };
  // Rich bodies wrap the same stamp in markup: "<p><em>[Asana · Name]</em></p>".
  const h = /^\s*<p>\s*<em>\s*\[(?:Asana|Cubby) · ([^·\]]+?)(?:\s*·\s*(\d{4}-\d{2}-\d{2}))?\]\s*<\/em>\s*<\/p>/i.exec(s);
  if (h) return { name: h[1].trim(), date: h[2] || '', text: s.slice(h[0].length) };
  return null;
}

// Tags and attributes the rich editor can produce, plus what Asana sends back.
// Everything else is unwrapped (children survive) rather than deleted, so a
// stray <div> costs formatting, not words.
const RICH_TAGS = new Set(['P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL',
  'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'A', 'IMG', 'MARK', 'SPAN',
  'H1', 'H2', 'H3', 'H4', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH']);
const RICH_ATTRS = { A: ['href', 'title', 'data-type', 'data-ref'], IMG: ['src', 'alt', 'title'] };
const SAFE_URL = /^(https?:|mailto:|data:image\/)/i;

/** Comment and description bodies are stored as HTML and come from people -
 * and from Asana, which is outside our control. Render them through this, never
 * raw: a body containing <script> or an onerror handler would otherwise run
 * with the signed-in user's session. Uses the browser parser (no dependency),
 * inert because <template> content is never fetched or executed. */
export function sanitizeRichHtml(html, nameOf) {
  if (!html) return '';
  if (typeof document === 'undefined') return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html);

  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) continue;                      // text
      if (child.nodeType !== 1) { child.remove(); continue; }  // comments, etc.
      const tag = child.tagName.toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IFRAME' || tag === 'OBJECT'
          || tag === 'EMBED' || tag === 'FORM') { child.remove(); continue; }
      walk(child);
      if (!RICH_TAGS.has(tag)) { child.replaceWith(...child.childNodes); continue; }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const allowed = RICH_ATTRS[tag] || [];
        if (!allowed.includes(name)) { child.removeAttribute(attr.name); continue; }
        // javascript: and vbscript: URLs are the whole point of the allowlist.
        // An image from our own storage passes even as a same-origin path
        // (the /api/files/view viewer behind the BFF).
        const ownImage = tag === 'IMG' && name === 'src' && isOwnImageUrl(attr.value);
        if ((name === 'href' || name === 'src') && !ownImage && !SAFE_URL.test(attr.value.trim())) {
          child.removeAttribute(attr.name);
        }
      }
      // Images load only from our own storage (isOwnImageUrl). A remote one
      // becomes a plain link to it, so nothing is lost and nothing loads on
      // its own for whoever opens the body.
      if (tag === 'IMG') {
        const src = (child.getAttribute('src') || '').trim();
        if (src && !isOwnImageUrl(src)) {
          const link = document.createElement('a');
          if (/^https?:/i.test(src)) {
            link.setAttribute('href', src);
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noreferrer noopener');
          }
          link.textContent = `[Image: ${child.getAttribute('alt') || 'external link'}]`;
          child.replaceWith(link);
          continue;
        }
      }
      if (tag === 'A' && (child.hasAttribute('data-type') || child.hasAttribute('data-ref'))) {
        // A [[ record chip (11/07/2026): kept only whole and valid, never with
        // an href (a planted one would look like the record); anything else
        // loses both attributes and stays an ordinary link.
        const ref = child.getAttribute('data-type') === 'recordLink' ? safeRef(child.getAttribute('data-ref') || '') : '';
        if (ref) {
          child.removeAttribute('href');
          child.setAttribute('data-ref', ref);
          child.setAttribute('role', 'link');       // no href, so reachable by Tab and Enter this way
          child.setAttribute('tabindex', '0');
          listenForRecordLinkClicks();
          continue;
        }
        child.removeAttribute('data-type');
        child.removeAttribute('data-ref');
      }
      if (tag === 'A') {
        const href = child.getAttribute('href') || '';
        if (/^mailto:/i.test(href)) {
          // A mention. Show the person the way the rest of the module names
          // them - Asana's copy of the name can differ from ours, and a body
          // written elsewhere may carry the raw address as its label.
          const email = href.slice(7).trim();
          // nameOf falls back to the address for people it doesn't know, which
          // is the one thing we don't want to show - use the local part then.
          const name = nameOf?.(email);
          if (name && name !== email) child.textContent = `@${name}`;
          else if (!child.textContent.trim() || child.textContent.trim().replace(/^@/, '') === email) {
            child.textContent = `@${email.split('@')[0]}`;
          }
        } else {
          child.setAttribute('target', '_blank');
          child.setAttribute('rel', 'noreferrer noopener');
        }
      }
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}

/** True when `body` is HTML rather than one of the old plain-text rows. Plain
 * text has to be escaped before it can be rendered as HTML, or a comment
 * containing "a < b" loses everything after the "<". */
export function richBodyHtml(body, nameOf) {
  const s = body || '';
  if (!/<[a-z/][\s\S]*>/i.test(s)) {
    return s.split('\n').filter((l) => l.trim())
      .map((l) => `<p>${l.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`)
      .join('');
  }
  return sanitizeRichHtml(s, nameOf);
}

// Checklist (Oct 2026).
/** Lines pasted into the add box: one item per non-empty line, list bullets
 *  and "[ ]" boxes stripped. A single line pastes as text like anywhere else. */
export function itemsFromPaste(text) {
  const lines = String(text || '').split(/\r?\n/)
    // A bullet or number, then an optional "[ ]" / "[x]" box (markdown's
    // "- [ ] call vendor"), both stripped.
    .map((l) => l.replace(/^\s*(?:(?:[-*•]|\d+[.)])\s*)?(?:\[[ xX]?\]\s*)?/, '').trim())
    .filter(Boolean);
  return lines.length > 1 ? lines : null;
}

// Comment threads (Oct 2026). A reply carries its ROOT's id in parentId; a
// root has none. Groups a flat, oldest-first comment list into
// [{ root, replies }] in root order, replies oldest first. A reply whose root
// is missing (deleted by a manager mid-fetch, or a legacy oddity) is shown as
// a root rather than lost.
export function threadComments(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ids = new Set(list.map((c) => c.id));
  const roots = [];
  const replies = new Map();
  for (const c of list) {
    if (c.parentId && ids.has(c.parentId)) {
      if (!replies.has(c.parentId)) replies.set(c.parentId, []);
      replies.get(c.parentId).push(c);
    } else {
      roots.push(c);
    }
  }
  return roots.map((root) => ({ root, replies: replies.get(root.id) || [] }));
}

// The reactions a comment can carry - mirrors backend COMMENT_REACTIONS.
export const COMMENT_REACTIONS = ['👍', '❤️', '🎉', '👏', '😂', '🔥', '👀', '✅'];

// Time entries (Oct 2026).
/** "1h 05m" / "45m" / "0m" from whole minutes. */
export function fmtMinutes(m) {
  const total = Math.max(0, Math.round(Number(m) || 0));
  const h = Math.floor(total / 60), mm = total % 60;
  if (!h) return `${mm}m`;
  return mm ? `${h}h ${String(mm).padStart(2, '0')}m` : `${h}h`;
}

/** "00:12:34" for a running timer started at `startedAt` (ISO), as of `now`. */
export function fmtElapsed(startedAt, now = Date.now()) {
  const secs = Math.max(0, Math.floor((now - new Date(startedAt).getTime()) / 1000));
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

/** Closed entries grouped by local day, newest day first, each with its
 *  total: [{ day: 'YYYY-MM-DD', minutes, entries: [...] }]. */
export function groupTimeByDay(entries) {
  const byDay = new Map();
  for (const e of entries || []) {
    const d = new Date(e.startedAt);
    const day = Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (!byDay.has(day)) byDay.set(day, { day, minutes: 0, entries: [] });
    const g = byDay.get(day);
    g.minutes += Number(e.minutes) || 0;
    g.entries.push(e);
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
}


/** Waiting On Others (12/10/2026): the open tasks the caller handed to
 *  someone else - they made it or own it, it is assigned, and not to them.
 *  The ONE rule, read by My Tasks' Waiting On Others view and Tasks Home.
 *  Built from the tasks already loaded: the server always shows a task to
 *  its creator and owner (task_util._own_sight), so nothing new is read.
 *  Returns the tasks with `waitBucket` 'late' | 'soon' | 'later' (soon =
 *  due today through the next 7 days) and `quietSince` (the last change). */
export function waitingOnOthers(tasks, me, today = todayISO()) {
  const who = (me || '').toLowerCase();
  if (!who) return [];
  const soonEnd = addDays(today, 7);
  const out = [];
  for (const t of tasks || []) {
    if (!t || t.completed || isSection(t)) continue;
    const mine = [t.createdBy, t.ownerId].some((e) => (e || '').toLowerCase() === who);
    if (!mine) continue;
    const people = taskAssignees(t).map((e) => e.toLowerCase());
    if (!people.length || people.includes(who)) continue;
    const waitBucket = t.dueOn && t.dueOn < today ? 'late' : t.dueOn && t.dueOn <= soonEnd ? 'soon' : 'later';
    // The reader's own day, like `today` - never the UTC day of the stamp.
    const at = new Date(t.modifiedAt || t.createdAt || '');
    out.push({ task: t, waitBucket, quietSince: Number.isNaN(at.getTime()) ? '' : localISO(at) });
  }
  const rank = { late: 0, soon: 1, later: 2 };
  return out.sort((a, b) => rank[a.waitBucket] - rank[b.waitBucket]
    || (a.task.dueOn || '9999').localeCompare(b.task.dueOn || '9999')
    || (a.task.title || '').localeCompare(b.task.title || ''));
}

// The calendar's quick picks: Today, Tomorrow, Next Monday (left out when it
// is tomorrow or a week away), Next Week (a week from today).
export function quickDays(today0) {
  const at = (n) => { const d = new Date(today0); d.setDate(d.getDate() + n); return d; };
  const toMonday = ((8 - today0.getDay()) % 7) || 7;
  const out = [{ label: 'Today', day: at(0) }, { label: 'Tomorrow', day: at(1) }];
  if (toMonday > 1 && toMonday < 7) out.push({ label: 'Next Monday', day: at(toMonday) });
  out.push({ label: 'Next Week', day: at(7) });
  return out;
}
