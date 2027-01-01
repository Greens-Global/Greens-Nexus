/* eslint-disable react-hooks/refs -- the context value intentionally exposes a stable comment-cache ref's current map; a deliberate ref read the React-Compiler rule flags */
// Task Module - data layer. Replaces the export's React-Query + Zustand +
// NexusTaskStore with a single Nexus-style context: loads from the FastAPI
// backend, applies optimistic updates, and refetches on a task_events realtime
// ping (with a poll fallback), mirroring RequisitionContext.
import { createContext, useContext, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { api } from '../api';
import { supabase } from '../lib/supabase';
import { useRole } from '../contexts/RoleContext';
import { useNameResolver } from '../lib/useNameResolver';
import { STATUS_META, STATUS_ORDER, NX } from './theme';
import { celebrateCompletion } from './celebrate';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { loadTaskData, loadOlderTasks, withRecent, withOlder, taskSnapshot, rememberTaskData, FIRST_PAINT } from './taskStore';

import { noteStatusChanges } from './recentChanges';
import { applyFieldUpdate } from './formula';
import { isBlankDoc, moveUndoBody, storeInlineImages } from './lib';
import { dialog } from '../ui/dialog';

// The task list in two layers: `base` is what the server last said, `edits`
// the saves still on their way ({ n, id, patch }, oldest first), and `tasks` -
// what every screen reads - is the edits laid over the base. So no server row
// that lands meanwhile (an earlier save's answer, a refetch, a bulk change)
// can take back a field whose save has not answered, and a refused save goes
// back by leaving the list of edits: nothing else moves.
const layEdits = (base, edits) => {
  if (!edits.length) return base;
  const over = new Map();
  for (const e of edits) over.set(e.id, { ...over.get(e.id), ...e.patch });
  return base.map((t) => (over.has(t.id) ? { ...t, ...over.get(t.id) } : t));
};
const startTasks = (base) => ({ base, edits: [], tasks: base });
// A function or an array is a write to the base; { edit } adds a save on its
// way; { done } takes it out, with the base write that goes with it (`set`).
function tasksReducer(prev, v) {
  const act = typeof v === 'function' || Array.isArray(v) ? { set: v } : v;
  const base = act.set === undefined ? prev.base : typeof act.set === 'function' ? act.set(prev.base) : act.set;
  let edits = prev.edits;
  if (act.edit) edits = [...edits, act.edit];
  if (act.done) edits = edits.filter((e) => e.n !== act.done);
  if (base === prev.base && edits === prev.edits) return prev;
  const tasks = layEdits(base, edits);
  noteStatusChanges(prev.tasks, tasks);
  return { base, edits, tasks };
}
const sameRow = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

const Ctx = createContext(null);

// Merge the four built-in statuses with the workspace's custom statuses so every
// status surface (dropdowns, chips, board columns, filters, grouping) reflects
// what's defined in Manage → Custom Statuses. Custom-status ids are stored on
// tasks as their `status`, so both the lookup map and the ordered list key on id.
function buildStatusMeta(customStatuses) {
  const meta = { ...STATUS_META };
  for (const c of customStatuses || []) {
    meta[c.id] = { label: c.label, color: c.color || NX.dim, tint: `${c.color || NX.dim}1a` };
  }
  return meta;
}
function buildStatusOrder(customStatuses) {
  const custom = [...(customStatuses || [])].sort((a, b) => (a.position || 0) - (b.position || 0));
  return [...STATUS_ORDER, ...custom.map((c) => c.id)];
}
// Statuses a project actually uses: its own plus any global one, same convention
// as fieldsForProject. Only the ORDER is scoped, never statusMeta - a task
// carries its status id wherever it's rendered (search results, My Tasks, a
// portfolio rollup), and a meta lookup that missed would draw a raw uuid.
export const statusesForProject = (customStatuses, projectId) =>
  (customStatuses || []).filter((s) => {
    const ids = (s.projectIds || []).filter(Boolean);
    return ids.length === 0 || (projectId ? ids.includes(projectId) : false);
  });

// camelCase (frontend) → snake_case (API body). The backend serialises replies
// back to camelCase, so we only map on the way out.
const CAMEL_TO_SNAKE = {
  assigneeId: 'assignee_email', assigneeIds: 'assignee_emails',
  followerIds: 'follower_emails', likedByIds: 'liked_by_emails',
  accessLevel: 'access_level', projectId: 'project_id', sectionId: 'section_id',
  teamId: 'team_id', parentTaskId: 'parent_task_id', subtaskIds: 'subtask_ids', subtaskOrder: 'subtask_order', timeTracking: 'time_tracking', billedTo: 'billed_to',
  blockedByIds: 'blocked_by_ids', blockingIds: 'blocking_ids', dependencyTypes: 'dependency_types',
  customFieldValues: 'custom_field_values', startOn: 'start_on', dueOn: 'due_on',
  estimateHours: 'estimate_hours', actualHours: 'actual_hours', isMilestone: 'is_milestone',
  approvalStatus: 'approval_status', ownerId: 'owner_email', memberIds: 'member_emails',
  portfolioId: 'portfolio_id', parentId: 'parent_id', projectIds: 'project_ids', targetProjectId: 'target_project_id',
  requesterId: 'requester_email', linkedTaskId: 'linked_task_id', slaDueOn: 'sla_due_on', typeFields: 'type_fields',
  companyId: 'company_id', hrDepartmentId: 'hr_department_id', hrDepartmentName: 'hr_department_name',
  watcherIds: 'watcher_emails', csatRating: 'csat_rating', csatComment: 'csat_comment',
  // Automatic scheduling + project status (Neil, 11/08/2026).
  scheduleMode: 'schedule_mode', dependencyLags: 'dependency_lags', statusNote: 'status_note',
  taskIds: 'task_ids', subtaskTitles: 'subtask_titles', serviceArea: 'service_area',
  resolutionNote: 'resolution_note',
  // Project default view + shared dashboard charts (Oct 2026).
  defaultView: 'default_view', sharedCharts: 'shared_charts',
  // Convert to Ticket (Oct 6) - see backend TicketBody.from_task_id.
  fromTaskId: 'from_task_id', closeSourceTask: 'close_source_task',
  // Project-template options (save-as-template / use / duplicate) - see
  // backend ProjectTemplateBody, UseTemplateBody and DuplicateProjectBody.
  includeTasks: 'include_tasks', includeSubtasks: 'include_subtasks',
  includeCompleted: 'include_completed', includeAssignees: 'include_assignees',
  includeMembers: 'include_members', includeTeams: 'include_teams',
  includeDates: 'include_dates', resetStatus: 'reset_status',
  // Property Tickets (Oct 6) - see backend TicketBody / TicketUpdate.
  propertyAssetId: 'property_asset_id', maintenanceVendor: 'maintenance_vendor', maintenanceCost: 'maintenance_cost', maintenanceVendorId: 'maintenance_vendor_id',
  propertyLocked: 'property_locked',
  // Honest SLA (Oct 2026) - server-derived; mapped so it never goes out camelCased.
  slaDueAt: 'sla_due_at',
  // The ticket's Unit at its property (Ops review, Oct 20).
  propertyUnit: 'property_unit',
  // "None / Other" picked for a maintenance ticket (Oct 28 2026).
  propertyNone: 'property_none',
  // Board card previews + a saved Board view's columns (Oct 22 2026).
  cardPreviewMode: 'card_preview', boardColumns: 'board_columns',
  // Sharing a private task again, keeping its subtasks private (Oct 23 2026).
  keepSubtasksPrivate: 'keep_subtasks_private',
  // The record a new task is made from (One Record Reference, 12/05/2026).
  originRef: 'origin_ref',
};
function toBody(patch) {
  const out = {};
  for (const [k, v] of Object.entries(patch || {})) out[CAMEL_TO_SNAKE[k] || k] = v;
  return out;
}

// The screens that show the ticket list kept fresh by the background refresh
// (see TasksProvider): the Tickets module (/tickets, and the old
// /tasks/tickets address) and Support (/support), whose ticket drawer reads
// it. Read from the address bar, which App keeps in step with the view.
function onTicketSurface(pathname = window.location.pathname) {
  const segs = String(pathname || '').split('/').filter(Boolean);
  return segs[0] === 'tickets' || segs[0] === 'support'
    || (segs[0] === 'tasks' && segs[1] === 'tickets');
}

// Refetch the whole ticket list after a link change. A failed or odd answer
// keeps the list on screen rather than replacing it with nothing, and a ticket
// changed here while it was on the wire keeps what the screen shows.
async function reloadTicketsInto(setTickets, held) {
  let rows;
  try { rows = await api.getTaskTickets(); } catch { return; }
  if (Array.isArray(rows)) setTickets((prev) => withRecent(prev, rows, held));
}

let pingChannelSeq = 0;

// A task_events row about tickets, not tasks: the backend marks it in the
// row's `kind` (ticket_events.PING_KIND). A row that arrives without its
// columns reads as a task ping, as every row did before tickets pinged.
const isTicketPing = (payload) => String(payload?.new?.kind || '').startsWith('ticket');

export function TasksProvider({ children }) {
  const { myEmail } = useRole();
  const nameOf = useNameResolver(true);

  // Seed from the module-scope cache (taskStore): a prefetch at boot, or an
  // earlier visit, means this mount opens with the data already in hand and
  // never shows a spinner - the refresh below then streams over the top.
  const seed = taskSnapshot();
  // Every write to the task list notes which tasks changed status or
  // completion (tasks/recentChanges.js), so a row or card that remounts in
  // its new column / group can still glow. A reducer so it runs before any
  // row renders the new list; the note is idempotent, so StrictMode's double
  // call is harmless. `setTasks` keeps useState's (value | updater) contract.
  const [taskState, setTasks] = useReducer(tasksReducer, seed?.tasks?.tasks || [], startTasks);
  const { tasks, base: serverTasks } = taskState;
  // The latest task list for the loads and the actions below, which need a row
  // as it was BEFORE an optimistic change without re-creating themselves on
  // every tasks change (updateTask's identity is a dependency all over the
  // module).
  const tasksRef = useRef(tasks);
  const baseRef = useRef(serverTasks);   // the same list without the edits still on their way
  useEffect(() => { tasksRef.current = tasks; baseRef.current = serverTasks; }, [tasks, serverTasks]);
  // When a write of this browser's last touched a row. A read that was sent
  // before that may not hold it, so it never replaces that row (refetchTasks).
  const clock = useRef(0);
  const touched = useRef(new Map());
  const touch = useCallback((ids) => { clock.current += 1; for (const id of ids) touched.current.set(id, clock.current); }, []);
  const touchedSince = useCallback((id, at) => (touched.current.get(id) || 0) > at, []);
  const [projects, setProjects] = useState(seed?.projects || []);
  const [portfolios, setPortfolios] = useState(seed?.portfolios || []);
  const [teams, setTeams] = useState(seed?.teams || []);
  const [tickets, setTicketsState] = useState(seed?.tickets || []);
  // Every local write to the ticket list (create / update / delete / link /
  // escalate, the first load) goes through this and bumps the generation, so
  // a background refresh that was already on the wire when one of them landed
  // knows its answer may predate that write and drops it (refreshTickets).
  const ticketGenRef = useRef(0);
  const ticketsRef = useRef(tickets);
  ticketsRef.current = tickets;
  const setTickets = useCallback((u) => { ticketGenRef.current += 1; setTicketsState(u); }, []);
  const [ticketComponents, setTicketComponents] = useState(seed?.ticketComponents || []);
  const [savedViews, setSavedViews] = useState(seed?.savedViews || []);
  const [ticketViews, setTicketViews] = useState(seed?.ticketViews || []);
  const [rules, setRules] = useState(seed?.rules || []);
  const [templates, setTemplates] = useState(seed?.templates || []);
  const [projectTemplates, setProjectTemplates] = useState(seed?.projectTemplates || []);
  const [customFields, setCustomFields] = useState(seed?.customFields || []);
  const [customStatuses, setCustomStatuses] = useState(seed?.customStatuses || []);
  const [notifications, setNotifications] = useState([]);
  const [memberRequests, setMemberRequests] = useState(seed?.memberRequests || []);
  const [intakeForms, setIntakeForms] = useState(seed?.intakeForms || []);
  const [changelog, setChangelog] = useState(seed?.changelog || []);
  const [loading, setLoading] = useState(!seed);
  // Tickets are not part of the first paint (FIRST_PAINT), so `loading` says
  // nothing about them. A ticket drawer opened from an email link waits on
  // THIS - a fresh list has landed - before deciding the ticket is not there
  // (TicketDrawer shows its "Opening your ticket" screen until then).
  const [ticketsLoaded, setTicketsLoaded] = useState(false);
  const ticketsLoadedRef = useRef(false);
  ticketsLoadedRef.current = ticketsLoaded;
  // The first ticket load FAILED (11/17/2026): the list is empty because it
  // could not be read, not because nothing was raised - the desk says so and
  // offers Try Again instead of "No Tickets Yet". Cleared by any good answer.
  const [ticketsFailed, setTicketsFailed] = useState(false);
  // The same for the Tasks module itself (12/16/2026): one of the three
  // collections the first screen is drawn from could not be read. `loading`
  // still clears - what was held stays on screen - and views/Tasks.jsx says
  // "Tasks Could Not Be Loaded" with Try Again when there is nothing to show
  // (TasksLoading.firstLoadFailed), instead of "No Projects Yet". Cleared by
  // the next load in which all three answer.
  const [loadFailed, setLoadFailed] = useState(false);
  // The long-done tasks (the first load's second part) are in too, so a task
  // that is not in the list really is not there (TaskDetailDrawer).
  const [allTasksLoaded, setAllTasksLoaded] = useState(false);
  const commentCache = useRef({});   // taskId -> comment[]
  // The caller's running task timer (Oct 2026): {entry, task} or null. One
  // per person at a time; the module bar's chip and the drawer both read it.
  const [runningTimer, setRunningTimer] = useState(null);
  // Last server timestamp a task fetch is known-good as of - see refetchTasks.
  // A ref, not state: read inside a stable useCallback, must not itself
  // trigger a re-render when it changes.
  const sinceRef = useRef(seed?.tasks?.serverTime || '');
  // Full task loads on the wire: how many callers wait on one, the list as it
  // stood when it went out, and whether a refetch was asked for meanwhile.
  const wireRef = useRef({ loads: 0, held: [], asked: false });

  // Where each collection lands. Keyed by the same names taskStore uses, so a
  // new collection needs one line there and one here.
  const applyRef = useRef(null);
  if (!applyRef.current) {
    applyRef.current = {
      projects: setProjects, portfolios: setPortfolios, teams: setTeams,
      // `held`: the list as the load went out. A ticket changed or taken off
      // here since then keeps what the screen shows - the answer is older.
      tickets: (v, ok = true, held = []) => {
        if (ok) setTickets((prev) => withRecent(prev, v, held));
        setTicketsLoaded(true); setTicketsFailed(!ok);
      },
      ticketComponents: setTicketComponents,
      savedViews: setSavedViews, ticketViews: setTicketViews, rules: setRules,
      templates: setTemplates, projectTemplates: setProjectTemplates,
      customFields: setCustomFields, customStatuses: setCustomStatuses,
      memberRequests: setMemberRequests, intakeForms: setIntakeForms, changelog: setChangelog,
    };
  }

  // The collections stream in one by one rather than landing together, so the
  // screen paints as soon as the three the first view needs are in instead of
  // waiting on the slowest of fifteen calls.
  // Bookmarks. Held as a Set of project ids: every consumer asks "is THIS
  // project bookmarked" (the star on a header, a row in the widget), which a
  // list would turn into a linear scan on every render.
  const [bookmarks, setBookmarks] = useState(() => new Set());
  const bookmarksRef = useRef(bookmarks);
  bookmarksRef.current = bookmarks;

  // Realtime: refetch tasks (+notifications) on a task_events ping; 45s poll
  // fallback. Incremental (GET /tasks/delta) rather than a full replace - the
  // full workspace (~2,400 tasks) doesn't need to cross the wire again just
  // because ONE task changed. sinceRef only advances on a successful response,
  // so a failed poll leaves it untouched and the next attempt naturally
  // re-covers the gap.
  const refetchTasks = useCallback(async () => {
    if (!sinceRef.current) {
      // With no cursor a delta is the whole workspace. A load on its way
      // covers this ask (landTasks reads the delta after it); one that failed
      // is asked for again, its recent part only.
      if (wireRef.current.loads) { wireRef.current.asked = true; return; }
      const held = baseRef.current;
      const v = await api.getTasksDelta('', 'recent');
      setTasks((prev) => withRecent(prev, v?.tasks || [], held));
      sinceRef.current = sinceRef.current || v?.serverTime || '';
      return;
    }
    const sent = clock.current;
    const { tasks: changed, deletedIds, serverTime } = await api.getTasksDelta(sinceRef.current);
    // A row saved, made or deleted here while this read was on the wire keeps
    // what is held, and the cursor stays back so the next read covers it.
    const ours = new Set([...(changed || []).map((t) => t.id), ...(deletedIds || [])].filter((id) => touchedSince(id, sent)));
    setTasks((prev) => {
      const byId = new Map(prev.map((x) => [x.id, x]));
      // Nothing new (most polls, and the rows of the 30 second overlap): the
      // same list, so no screen redraws.
      let moved = false;
      for (const t of changed || []) {
        const old = byId.get(t.id);
        if (ours.has(t.id) || (old && sameRow(old, t))) continue;
        byId.set(t.id, t);
        moved = true;
      }
      // A row the server returns as changed is live, whatever tombstone came
      // with it: a task deleted and then restored (Undo, the Recycle Bin)
      // still has its delete-log entry, and dropping it here would make the
      // restored task vanish until a reload (Oct 21 2026).
      const live = new Set((changed || []).map((t) => t.id));
      for (const id of deletedIds || []) if (!live.has(id) && !ours.has(id) && byId.delete(id)) moved = true;
      return moved ? [...byId.values()] : prev;
    });
    if (!ours.size) sinceRef.current = serverTime;
  }, [touchedSince]);
  // A full load landing. Rows edited, added or deleted here while it was on
  // the wire keep what the screen shows. They are only known good as of the
  // cursor from before, so the EARLIER of the two is kept and the delta is
  // read once from there - it also brings whatever changed meanwhile.
  const landTasks = useCallback((v) => {
    const wire = wireRef.current;
    const { held } = wire;
    setTasks((prev) => withRecent(prev, v?.tasks || [], held));
    const had = sinceRef.current;
    const at = v?.serverTime || '';
    sinceRef.current = had && at ? (had < at ? had : at) : at || had;
    wire.loads -= 1;
    if (wire.loads > 0) return;   // a second caller shares this same answer
    const again = sinceRef.current && (had || wire.asked);
    wireRef.current = { loads: 0, held: [], asked: false };
    if (again) refetchTasks().catch(() => {});
  }, [refetchTasks]);
  // The long-done tasks, behind the first part. A failure leaves
  // `allTasksLoaded` as it was, and the next poll asks again.
  const olderMissing = useRef(false);
  const loadOlder = useCallback(async () => {
    olderMissing.current = false;
    const held = baseRef.current;
    const older = await loadOlderTasks();
    if (!older) { olderMissing.current = true; return; }
    if (older.length) setTasks((prev) => withOlder(prev, older, held));
    setAllTasksLoaded(true);
  }, []);

  const loadCore = useCallback(async () => {
    if (!wireRef.current.loads) wireRef.current.held = baseRef.current;
    wireRef.current.loads += 1;
    const heldTickets = ticketsRef.current;
    const ticketGen = ticketGenRef.current;
    let firstPaintLeft = FIRST_PAINT.length;
    let firstPaintFailed = false;
    // `ok` false: that collection's fetch failed and `value` is what was held.
    await loadTaskData((key, value, ok) => {
      if (key === 'tasks') landTasks(value);
      else if (key === 'tickets') {
        const moved = ticketGenRef.current !== ticketGen;
        applyRef.current.tickets(value, ok !== false, heldTickets);
        if (moved) ticketPingRef.current?.();   // what was kept is read again, fresh
      }
      else applyRef.current[key]?.(value);
      if (FIRST_PAINT.includes(key)) {
        if (ok === false) firstPaintFailed = true;
        // Said before `loading` clears, so no frame draws an empty module.
        if (--firstPaintLeft === 0) { setLoadFailed(firstPaintFailed); setLoading(false); }
      }
    });
    setLoadFailed(firstPaintFailed);
    setLoading(false);
    await loadOlder();
  }, [landTasks, loadOlder]);

  const loadNotifications = useCallback(async () => {
    setNotifications(await api.getTaskNotifications().catch(() => []));
  }, []);

  // Bookmarks are their own small fetch rather than part of loadCore's batch:
  // they belong to the person, not the workspace, so they neither block first
  // paint nor need reloading when the workspace data changes.
  const loadBookmarks = useCallback(async () => {
    const rows = await api.getTaskBookmarks().catch(() => []);
    setBookmarks(new Set(rows.map((b) => b.projectId)));
  }, []);

  // A project's own sections - the Custom grouping (Oct 13 2026). Small and
  // only read under that grouping, so like bookmarks it is its own fetch and
  // never holds up first paint.
  const [sections, setSections] = useState([]);
  const loadSections = useCallback(async () => {
    const rows = await api.getTaskSections().catch(() => null);
    if (Array.isArray(rows)) setSections(rows);
  }, []);

  // `timerGen`: a start or stop here outranks a read that was on the wire.
  const timerGen = useRef(0);
  const loadRunningTimer = useCallback(async () => {
    const gen = timerGen.current += 1;
    let now;
    try { now = await api.getRunningTaskTimer(); } catch { return; }   // keep what is shown
    if (gen !== timerGen.current) return;
    setRunningTimer((prev) => (JSON.stringify(prev) === JSON.stringify(now ?? null) ? prev : now ?? null));
  }, []);
  // Clocking out stops the timer on the server and nothing says so here, so a
  // timer on screen is read again after any write in this tab and on coming
  // back to it.
  useEffect(() => {
    if (!runningTimer) return undefined;
    let wait = null;
    const reread = () => {
      if (document.visibilityState === 'hidden') return;
      clearTimeout(wait);
      wait = setTimeout(loadRunningTimer, 400);
    };
    window.addEventListener('nexus:data-written', reread);
    window.addEventListener('focus', reread);
    document.addEventListener('visibilitychange', reread);
    return () => {
      clearTimeout(wait);
      window.removeEventListener('nexus:data-written', reread);
      window.removeEventListener('focus', reread);
      document.removeEventListener('visibilitychange', reread);
    };
  }, [runningTimer, loadRunningTimer]);

  useEffect(() => { loadCore(); loadNotifications(); loadBookmarks(); loadSections(); loadRunningTimer(); }, [loadCore, loadNotifications, loadBookmarks, loadSections, loadRunningTimer]);

  // Keep the module-scope cache in step with what's on screen, so the next
  // mount (Tasks -> Tickets, or a return trip from another module) starts from
  // the edits made in this session rather than the values as first fetched.
  useEffect(() => {
    rememberTaskData({
      tasks: { tasks, serverTime: sinceRef.current },
      projects, portfolios, teams, tickets, ticketComponents, savedViews, ticketViews,
      rules, templates, projectTemplates, customFields, customStatuses, memberRequests, intakeForms, changelog,
    });
  }, [tasks, projects, portfolios, teams, tickets, ticketComponents, savedViews, ticketViews,
    rules, templates, projectTemplates, customFields, customStatuses, memberRequests, intakeForms, changelog]);

  // A ticket ping's handler (set by the ticket refresh effect further down).
  // Ticket changes ride the same task_events table, marked `kind: "ticket"`
  // (backend ticket_events.py), and so the same ONE channel: a ticket ping
  // refetches the ticket list and never the tasks, a task ping never the
  // tickets - the ticket fetch is the whole list.
  const ticketPingRef = useRef(null);
  useEffect(() => {
    let timer = null;
    const debounced = () => { clearTimeout(timer); timer = setTimeout(() => { refetchTasks().catch(() => {}); loadNotifications(); }, 400); };
    const onPing = (payload) => (isTicketPing(payload) ? ticketPingRef.current?.() : debounced());
    const stopPoll = pollWhileVisible(() => {
      refetchTasks().catch(() => {});
      if (olderMissing.current) loadOlder();
    }, 45000);
    let channel = null;
    if (supabase) {
      // One topic per provider: Realtime returns the already-subscribed channel
      // for a reused topic and `.on()` on it throws - the Tasks view's provider
      // plus the header's New Task crashed the header (hotfix 11/05/2026).
      channel = supabase.channel(`task_event_pings:${++pingChannelSeq}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'task_events' }, onPing)
        .subscribe();
    }
    return () => { stopPoll(); clearTimeout(timer); if (channel) supabase?.removeChannel(channel); };
  }, [refetchTasks, loadOlder, loadNotifications]);

  // Projects, portfolios, teams and statuses (12/16/2026). They were read
  // once, on opening the module, and after the person's own changes - so a
  // project a colleague created was missing from this person's list and
  // pickers until they left Tasks and came back. Re-read every five minutes
  // while the tab is showing, and on its return after longer away
  // (pollWhileVisible). Quiet: a failed read keeps what is held; a list that
  // did not change keeps its array, so nothing re-renders; and an answer that
  // was on the wire when a local change landed is dropped - it may predate it.
  const shapeRef = useRef(null);
  useEffect(() => { shapeRef.current = { projects, portfolios, teams, customStatuses }; }, [projects, portfolios, teams, customStatuses]);
  useEffect(() => {
    const shape = [
      ['projects', () => api.getTaskProjects(), setProjects],
      ['portfolios', () => api.getTaskPortfolios(), setPortfolios],
      ['teams', () => api.getTaskTeams(), setTeams],
      ['customStatuses', () => api.getTaskCustomStatuses(), setCustomStatuses],
    ];
    const reread = () => shape.forEach(async ([key, read, set]) => {
      const held = shapeRef.current?.[key];
      let rows;
      try { rows = await read(); } catch { return; }
      if (!Array.isArray(rows) || shapeRef.current?.[key] !== held) return;
      if (JSON.stringify(rows) !== JSON.stringify(held)) set(rows);
    });
    return pollWhileVisible(reread, 5 * 60 * 1000);
  }, []);

  // Tickets: they used to load once per session, so a desk agent's list went
  // stale until a reload. Live since 11/13/2026: every committed ticket change
  // writes a task_events row marked `kind: "ticket"` (backend
  // ticket_events.py - nothing else in the row), and that ping refetches the
  // list 400ms later, so a reply shows up in Needs Reply within about a
  // second. The fallback is unchanged: poll every 60s while the tab is
  // visible, and refresh straight away when the tab comes back from being
  // hidden. Quiet by design: a failed fetch keeps the list on screen, and
  // ticketsLoaded only ever moves to true.
  //  - A fetch that was in flight when a local ticket write landed is dropped
  //    (generation check) - its answer may predate that write.
  //  - An open drawer's held edits live in the drawer (its `pending` state,
  //    layered over the ticket), so replacing the list never touches them.
  //  - A ticket whose data did not change keeps its object, so the drawer and
  //    rows showing it do not re-render for nothing.
  //  - The 60s interval keeps its own timing and does not hear about the
  //    tab-return refresh, so a tick can land seconds after one. A refresh
  //    within 15s of the last good answer is skipped (on a phone hopping
  //    between apps that was the whole list downloaded twice in a row).
  //  - A ticket ping marks the list stale (ticketsStaleRef) until a fetch
  //    that started AFTER it has answered. A stale list is never skipped as
  //    "fresh"; a ping that lands while a fetch is on the wire, or whose
  //    answer was dropped or failed, keeps the mark, so the change it stood
  //    for is still fetched. A ping heard while the tab is hidden or another
  //    screen is showing downloads nothing - the mark waits for the return.
  const ticketsFetching = useRef(false);
  const lastTicketFetchRef = useRef(0);
  const ticketsStaleRef = useRef(false);
  const refreshTickets = useCallback(async () => {
    if (ticketsFetching.current) return;
    const live = ticketsStaleRef.current;
    if (!live && Date.now() - lastTicketFetchRef.current < 15000) return;
    ticketsFetching.current = true;
    ticketsStaleRef.current = false;
    const gen = ticketGenRef.current;
    let answered = false;
    try {
      const rows = await api.getTaskTickets();
      if (!Array.isArray(rows)) { if (live) ticketsStaleRef.current = true; return; }
      lastTicketFetchRef.current = Date.now();
      answered = true;
      if (gen !== ticketGenRef.current) { if (live) ticketsStaleRef.current = true; return; }
      // Read from the rendered list (ticketsRef), not a state updater: the
      // generation check above already rules out a write still waiting to
      // render, and deciding here lets an unchanged answer skip setState.
      const prev = ticketsRef.current;
      const byId = new Map(prev.map((x) => [x.id, x]));
      let same = prev.length === rows.length;
      const next = rows.map((r, i) => {
        const old = byId.get(r.id);
        const keep = old && JSON.stringify(old) === JSON.stringify(r) ? old : r;
        if (keep !== prev[i]) same = false;
        return keep;
      });
      if (!same) setTicketsState(next);
      // Already true after the first load; skipping the no-op set keeps an
      // unchanged refresh from re-rendering the module.
      if (!ticketsLoadedRef.current) setTicketsLoaded(true);
      setTicketsFailed(false);
    } catch {
      // keep the list we have; the next tick tries again
      if (live) ticketsStaleRef.current = true;
    } finally {
      ticketsFetching.current = false;
      // Still stale after an answer: a ping landed meanwhile, or a local
      // write made this answer unusable. Go again - not after a failure,
      // which waits for the next tick instead of retrying in a loop.
      if (answered && ticketsStaleRef.current) ticketPingRef.current?.();
    }
  }, []);
  // Only while a ticket surface is on screen: the Tickets module, or Support
  // (its ticket drawer reads this list). Every other host of a TasksProvider
  // (the Tasks view, the dashboard quick actions, the help menu's new-ticket
  // form, admin settings) leaves the list alone - otherwise the Tasks view
  // alone downloaded every ticket once a minute. The path is read at each
  // tick, not at mount, so a provider that outlives a view change follows it.
  useEffect(() => {
    const refreshIfShowing = () => { if (onTicketSurface()) refreshTickets(); };
    const stopPoll = pollWhileVisible(refreshIfShowing, 60000);
    let wasHidden = document.visibilityState === 'hidden';
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { wasHidden = true; return; }
      if (wasHidden) { wasHidden = false; refreshIfShowing(); }
    };
    document.addEventListener('visibilitychange', onVisibility);
    // Arriving on a ticket surface from elsewhere (Tasks -> Tickets share this
    // provider) refreshes at once instead of showing a list up to a minute
    // old. App moves between views with pushState, which fires no event, so
    // the address is compared once a second - a string check, no request.
    let wasOnSurface = onTicketSurface();
    const onArrive = () => {
      const now = onTicketSurface();
      if (now && !wasOnSurface && document.visibilityState === 'visible') refreshTickets();
      wasOnSurface = now;
    };
    const arriveTimer = setInterval(onArrive, 1000);
    window.addEventListener('popstate', onArrive);
    // A ticket ping (see the channel above): debounced like the task ping, so
    // a burst of changes is one download.
    let pingTimer = null;
    const onTicketPing = () => {
      ticketsStaleRef.current = true;
      clearTimeout(pingTimer);
      pingTimer = setTimeout(() => {
        if (document.visibilityState === 'visible') refreshIfShowing();
      }, 400);
    };
    ticketPingRef.current = onTicketPing;
    return () => {
      stopPoll(); clearInterval(arriveTimer); clearTimeout(pingTimer);
      if (ticketPingRef.current === onTicketPing) ticketPingRef.current = null;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('popstate', onArrive);
    };
  }, [refreshTickets]);

  // ── Lookups ────────────────────────────────────────────────────────────────
  const taskById = useMemo(() => Object.fromEntries(tasks.map((t) => [t.id, t])), [tasks]);
  const projectById = useCallback((id) => projects.find((p) => p.id === id), [projects]);
  const portfolioById = useCallback((id) => portfolios.find((p) => p.id === id), [portfolios]);
  const teamById = useCallback((id) => teams.find((d) => d.id === id), [teams]);
  const projectName = useCallback((id) => projectById(id)?.name || '', [projectById]);
  const teamName = useCallback((id) => teamById(id)?.name || '', [teamById]);

  // Puts a row (or part of one) the server answered with in place.
  const patchLocalTask = useCallback((id, patch) => {
    touch([id]);
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, [touch]);
  // Whole rows a write answered with. One that another write of ours touched
  // while this one was out may be the older of the two: the delta settles it.
  const landRows = useCallback((rows, sent) => {
    const map = new Map((rows || []).map((r) => [r.id, r]));
    if (!map.size) return;
    const crossed = [...map.keys()].some((id) => touchedSince(id, sent));
    touch(map.keys());
    setTasks((prev) => prev.map((t) => map.get(t.id) || t));
    if (crossed) refetchTasks().catch(() => {});
  }, [touch, touchedSince, refetchTasks]);
  // A new row goes first - once: a refetch may have brought it already.
  const addRow = useCallback((row) => {
    touch([row.id]);
    setTasks((prev) => [row, ...prev.filter((t) => t.id !== row.id)]);
  }, [touch]);

  // A later due date can come back held for approval (Oct 13 2026, backend
  // task_due.needs_approval): the task keeps its date, so say what happened -
  // otherwise the picked date just snaps back. offerUndo is defined below.
  const offerRef = useRef(null);
  const announceHeld = useCallback((rows, patch) => {
    if (!patch || !('dueOn' in patch) || !patch.dueOn) return;
    const held = rows.filter((r) => r?.dueAgreement === 'extension_requested' && r.dueProposal?.dueOn === patch.dueOn);
    if (!held.length) return;
    offerRef.current?.(
      held.length === 1 ? 'Due date change sent for approval' : `${held.length} due date changes sent for approval`,
      () => Promise.all(held.map((r) => api.withdrawTaskDue(r.id).then((t) => patchLocalTask(t.id, t)))).catch(() => {}),
    );
  }, [patchLocalTask]);

  // People a create could not add (Oct 21 2026): POST /tasks and a template's
  // use answer with droppedPeople - not in the Nexus directory, or no longer
  // with the company. Said in ONE notice that collects every name dropped
  // while it is up (a bulk duplicate is many creates), and the key is taken
  // off the row before it is stored.
  const [dropped, setDropped] = useState(null);   // [email]
  const droppedTimer = useRef(null);
  useEffect(() => () => clearTimeout(droppedTimer.current), []);
  const noteDropped = useCallback((emails) => {
    // The API sends [{email, reason, taskId}] (POST /tasks) - plain emails are
    // accepted too, so either shape reads as a list of addresses.
    const list = (Array.isArray(emails) ? emails : [])
      .map((e) => String((e && typeof e === 'object' ? e.email : e) || '').toLowerCase()).filter(Boolean);
    if (!list.length) return;
    clearTimeout(droppedTimer.current);
    setDropped((prev) => [...new Set([...(prev || []), ...list])]);
    droppedTimer.current = setTimeout(() => setDropped(null), 12000);
  }, []);
  const takeDropped = useCallback((row) => {
    if (!row || typeof row !== 'object' || !('droppedPeople' in row)) return row;
    const { droppedPeople, ...rest } = row;
    noteDropped(droppedPeople);
    return rest;
  }, [noteDropped]);

  // ── Task actions ─────────────────────────────────────────────────────────
  const createTask = useCallback(async (data) => {
    const created = takeDropped(await api.createTask(toBody(data)));
    addRow(created);
    return created;
  }, [takeDropped, addRow]);

  // What a failed save says - for EVERY failure (11/17/2026). A refusal (the
  // server answered: a status) keeps its alert. A save that never reached
  // the server has no `status` (api.js's network error) and used to say
  // nothing at all - the change just went back, after "Completed" had
  // already shown. That one is said in the toast's place, so a dropped
  // connection under a bulk change is one notice and not a stack of alerts.
  const sayNotSaved = useCallback((e, fallback) => {
    if (e?.status === 401) return;
    if (e?.status) dialog.alert(e.message || fallback);
    else offerRef.current?.(`Not saved. ${e?.message || 'Try again.'}`, null);
  }, []);

  // One task's saves go out one at a time, in the order they were made: sent
  // together, the server could take the older of two changes to one field last.
  const lanes = useRef(new Map());   // task id -> the save everything after it waits for
  const editSeq = useRef(0);
  // `quiet`: the caller says what went wrong itself (Move To's dialog), so
  // no alert here as well.
  const updateTask = useCallback(async (id, patch, { quiet = false } = {}) => {
    const n = editSeq.current += 1;
    setTasks({ edit: { n, id, patch } });          // optimistic
    const ahead = lanes.current.get(id);
    let sent = clock.current;
    const send = () => { sent = clock.current; return api.updateTask(id, toBody(patch)); };
    const answer = ahead ? ahead.then(send) : Promise.resolve(send());
    const lane = answer.then(() => {}, () => {});
    lanes.current.set(id, lane);
    lane.then(() => { if (lanes.current.get(id) === lane) lanes.current.delete(id); });
    try {
      // `moved` (11/08/2026): the tasks automatic scheduling placed again
      // with this edit, each with its row - put in place here, and said.
      const { moved, ...saved } = (await answer) || {};
      const crossed = touchedSince(id, sent);
      touch([id]);
      setTasks({ done: n, set: (prev) => prev.map((t) => (t.id === id ? saved : t)) });
      if (crossed) refetchTasks().catch(() => {});
      landRows((moved || []).map((m) => m?.task).filter((t) => t?.id), sent);
      if (moved?.length) offerRef.current?.(`${moved.length} task${moved.length === 1 ? '' : 's'} moved to follow this change`, null);
      announceHeld([saved], patch);
      return saved;
    } catch (e) {
      // Only THIS change goes back - to what the server holds now, under any
      // later edit still on its way.
      setTasks({ done: n });
      refetchTasks().catch(() => {});
      // Surfaces things like a dependency-gate rejection (blocked by an
      // unfinished FS/SS/FF/SF task) - the optimistic change above was just
      // put back, so silence here would look like nothing happened.
      if (!quiet) sayNotSaved(e, 'Could not update this task.');
      throw e;
    }
  }, [landRows, touch, touchedSince, refetchTasks, announceHeld, sayNotSaved]);

  // Undo toast - one at a time; label + a run() that reverses the action.
  // A null run() is a plain notice (no Undo button) in the same spot.
  // `actionLabel` names the button when it is not an undo ("Open").
  const [undo, setUndo] = useState(null);
  const undoTimer = useRef(null);
  const offerUndo = useCallback((label, run, actionLabel = 'Undo') => {
    clearTimeout(undoTimer.current);
    setUndo({ label, run, actionLabel });
    undoTimer.current = setTimeout(() => setUndo(null), 6000);
  }, []);
  useEffect(() => { offerRef.current = offerUndo; }, [offerUndo]);
  const runUndo = useCallback(() => {
    clearTimeout(undoTimer.current);
    setUndo((u) => { if (u?.run) u.run(); return null; });
  }, []);

  // Completing a task celebrates (unicorn + green sweep) and holds the store
  // update briefly so the row visibly turns green BEFORE it jumps to the
  // Completed bucket. Un-completing is instant and silent. The pending set
  // guards double-clicks during the hold. Recurring tasks complete like any
  // other - the SERVER spawns the next occurrence per the actual recurrence
  // rule (daily/weekly/monthly, until/count) and it arrives on the next
  // refetch. The old client-side "roll dueOn +7 days" shortcut fought that
  // generator, hardcoded weekly, and left no completion history (Aug 12).
  const pendingComplete = useRef(new Set());
  const toggleComplete = useCallback((t) => {
    if (t.completed) return updateTask(t.id, { completed: false });
    if (pendingComplete.current.has(t.id)) return undefined;
    pendingComplete.current.add(t.id);
    celebrateCompletion();
    return new Promise((resolve) => {
      setTimeout(() => {
        pendingComplete.current.delete(t.id);
        const recurring = t.status === 'recurring' || !!t.recurrence?.freq;
        // Undo puts back the status it had: without one the server reopens
        // every task as Not Started.
        const back = { completed: false, ...(t.status && t.status !== 'completed' ? { status: t.status } : {}) };
        // "Completed" once the save is in - it used to show first, and a save
        // that then failed left it standing over a task put back to open.
        resolve(updateTask(t.id, { completed: true }).then((saved) => {
          offerUndo(
            recurring
              ? `Completed "${(t.title || '').slice(0, 40)}" - next occurrence created`
              : `Completed "${(t.title || '').slice(0, 40)}"`,
            () => updateTask(t.id, back).catch(() => {}),
          );
          return saved;
        }, () => {}));
      }, 550);
    });
  }, [updateTask, offerUndo]);
  const setStatus = useCallback((id, status) => updateTask(id, { status }), [updateTask]);

  // Move To... (Neil, Oct 22 2026): put a task under another one
  // (`parentTaskId`), or make it a top-level task ('' - it stays in its
  // project unless `projectId` says otherwise, filed into `sectionId`). The
  // server moves the whole subtree with it (PATCH parent_task_id), so the
  // other rows it changed - both parents, the subtasks - come in through a
  // delta refetch. A refusal is the caller's to show (no alert). Undo moves
  // it back with what the move changed on it: its place, section, team and
  // a subtask's "skip this occurrence" rule.
  const moveTask = useCallback(async (id, { parentTaskId = '', projectId, sectionId } = {}) => {
    const before = tasksRef.current.find((t) => t.id === id);
    const body = { parentTaskId: parentTaskId || '' };
    if (!parentTaskId) {
      if (projectId !== undefined) body.projectId = projectId || '';
      if (sectionId !== undefined) body.sectionId = sectionId || '';
    }
    const saved = await updateTask(id, body, { quiet: true });
    refetchTasks().catch(() => {});
    if (before) {
      const back = moveUndoBody(before);
      const target = parentTaskId ? tasksRef.current.find((t) => t.id === parentTaskId) : null;
      offerUndo(
        target ? `Moved under "${(target.title || '').slice(0, 40)}"` : 'Made a top-level task',
        () => updateTask(id, back).then(() => refetchTasks()).catch(() => {}),
      );
    }
    return saved;
  }, [updateTask, refetchTasks, offerUndo]);

  // Rows taken off screen optimistically go back if the server refuses the
  // delete - the delta refetch never returns a row the server did not change.
  const putBack = useCallback((rows) => {
    if (!rows.length) return;
    touch(rows.map((r) => r?.id));
    setTasks((prev) => {
      const have = new Set(prev.map((t) => t.id));
      const missing = rows.filter((r) => r && !have.has(r.id));
      return missing.length ? [...missing, ...prev] : prev;
    });
  }, [touch]);

  // Undo of a delete. DELETE /tasks/{id} moves the task to Trash (task_trash.py),
  // so undo RESTORES it - same id, comments, attachments, history and the
  // subtasks trashed with it - instead of recreating a copy from its fields.
  // The restored row goes straight back on screen; the delta refetch brings
  // the subtasks. Returns { restored, failed } (counts).
  const restoreTasks = useCallback(async (ids) => {
    const results = await Promise.allSettled(ids.map((id) => api.restoreTask(id)));
    const rows = results.filter((r) => r.status === 'fulfilled' && r.value?.id).map((r) => r.value);
    if (rows.length) {
      const map = Object.fromEntries(rows.map((r) => [r.id, r]));
      touch(rows.map((r) => r.id));
      setTasks((prev) => [...rows, ...prev.filter((t) => !map[t.id])]);
    }
    refetchTasks().catch(() => {});
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) {
      const why = failed[0].reason?.message || 'Try again from the Recycle Bin.';
      dialog.alert(failed.length === ids.length && ids.length === 1
        ? `Could not restore this task. ${why}`
        : `Could not restore ${failed.length} of ${ids.length} tasks. ${why}`);
    }
    return { restored: rows.length, failed: failed.length };
  }, [refetchTasks, touch]);

  const deleteTask = useCallback(async (id) => {
    const gone = baseRef.current.find((t) => t.id === id);
    touch([id]);
    setTasks((prev) => prev.filter((t) => t.id !== id));   // optimistic
    try {
      await api.deleteTask(id);
    } catch (e) {
      if (gone) putBack([gone]);
      refetchTasks().catch(() => {});
      throw e;
    }
    touch([id]);
    if (gone) offerUndo(`Deleted "${(gone.title || '').slice(0, 40)}"`, () => { restoreTasks([id]).catch(() => {}); });
  }, [refetchTasks, offerUndo, putBack, restoreTasks, touch]);

  // Several tasks in one go (bulk bar, Data Quality): one batch, ONE toast,
  // and its Undo restores every one that was deleted. A refused delete puts
  // that row back and is counted, never silently dropped. There is no bulk
  // delete endpoint, so it is one DELETE per task, all at once - but a subtask
  // goes to the Trash WITH its task, so one selected under another is not sent
  // (its own DELETE would answer "not found"), unless the one above it was
  // refused.
  // Returns { deleted, failed, error } (counts; error = the first refusal).
  const deleteTasks = useCallback(async (ids) => {
    const list = [...new Set(ids)];
    if (!list.length) return { deleted: 0, failed: 0, error: null };
    const gone = Object.fromEntries(baseRef.current.filter((t) => list.includes(t.id)).map((t) => [t.id, t]));
    const drop = new Set(list);
    const parentOf = new Map(tasksRef.current.map((t) => [t.id, t.parentTaskId]));
    const topOf = (id, ids) => {   // the highest task in `ids` this one sits under, or itself
      let top = id;
      const seen = new Set([id]);
      for (let p = parentOf.get(id); p && !seen.has(p); p = parentOf.get(p)) { seen.add(p); if (ids.has(p)) top = p; }
      return top;
    };
    touch(list);
    setTasks((prev) => prev.filter((t) => !drop.has(t.id)));   // optimistic
    const sent = [];               // the DELETEs that landed - what Undo restores
    const refused = new Map();     // id -> why
    for (let left = list; left.length;) {
      const ids = new Set(left);
      const tops = [...new Set(left.map((id) => topOf(id, ids)))];
      const results = await Promise.allSettled(tops.map((id) => api.deleteTask(id)));
      results.forEach((r, i) => { if (r.status === 'fulfilled') sent.push(tops[i]); else refused.set(tops[i], r.reason); });
      left = left.filter((id) => !refused.has(id) && refused.has(topOf(id, ids)));
    }
    const deletedIds = list.filter((id) => !refused.has(id));
    touch(deletedIds);
    const failedIds = list.filter((id) => refused.has(id));
    if (failedIds.length) {
      putBack(failedIds.map((id) => gone[id]).filter(Boolean));
      refetchTasks().catch(() => {});
    }
    if (deletedIds.length) {
      const label = deletedIds.length === 1
        ? `Deleted "${(gone[deletedIds[0]]?.title || '').slice(0, 40)}"`
        : `Deleted ${deletedIds.length} tasks`;
      offerUndo(label, () => { restoreTasks(sent).catch(() => {}); });
    }
    const error = failedIds.length ? refused.get(failedIds[0]) : null;
    return { deleted: deletedIds.length, failed: failedIds.length, error };
  }, [refetchTasks, offerUndo, putBack, restoreTasks, touch]);

  const bulkUpdate = useCallback(async (ids, patch) => {
    try {
      const sent = clock.current;
      const rows = await api.bulkUpdateTasks(ids, toBody(patch));
      landRows(rows, sent);
      announceHeld(rows, patch);
      return rows;
    } catch (e) {
      sayNotSaved(e, 'Could not update these tasks.');
      throw e;
    }
  }, [announceHeld, sayNotSaved, landRows]);

  // New places in the manual order for the rows a drop pushed along
  // (lib.placedPositions), in one call. The dropped task itself is an
  // ordinary update beside it.
  const orderTasks = useCallback(async (positions) => {
    const at = new Map(positions.map((p) => [p.id, p.position]));
    const before = new Map(tasksRef.current.filter((t) => at.has(t.id)).map((t) => [t.id, t.position]));
    setTasks((prev) => prev.map((t) => (at.has(t.id) ? { ...t, position: at.get(t.id) } : t)));   // optimistic
    try {
      return await api.orderTasks(positions);
    } catch (e) {
      setTasks((prev) => prev.map((t) => (at.has(t.id) && t.position === at.get(t.id) ? { ...t, position: before.get(t.id) } : t)));
      sayNotSaved(e, 'Could not save the new order.');
      throw e;
    }
  }, [sayNotSaved]);

  // Duplicate in the batch bar (01/01/2027): the server copies the tasks in
  // one call (the import engine, source "copy") and the copies come in with
  // the next delta. `importId` makes a second send of the same press safe.
  const duplicateTasks = useCallback(async (ids, importId) => {
    const r = await api.importTasks({ source: 'copy', copy_ids: ids, dry_run: false, notify_assignees: true, import_id: importId });
    noteDropped(r?.droppedPeople);
    await refetchTasks().catch(() => {});
    return r;
  }, [noteDropped, refetchTasks]);

  // Undo of a due-date move (the Calendar drag, Oct 22 2026): the server
  // takes the move out - no extension for the trip back, no second bell.
  const undoDueChange = useCallback(async (id, at) => {
    try {
      const saved = await api.undoTaskDue(id, at);
      if (saved?.id) patchLocalTask(saved.id, saved);
      return saved;
    } catch (e) {
      refetchTasks().catch(() => {});
      sayNotSaved(e, 'Could not undo that change.');
      throw e;
    }
  }, [patchLocalTask, refetchTasks, sayNotSaved]);

  // The batch bar's Dates action (Oct 22 2026): the server moves each task
  // from its own date, so there is nothing to apply optimistically - the
  // rows it answers with land in the store. Answers the server's counts.
  const bulkDates = useCallback(async (ids, dates) => {
    try {
      const sent = clock.current;
      const r = await api.bulkTaskDates(ids, dates);
      landRows(r?.tasks, sent);
      return r;
    } catch (e) {
      sayNotSaved(e, 'Could not change the dates.');
      throw e;
    }
  }, [sayNotSaved, landRows]);

  // The batch bar's Add Label / Remove Label (Oct 22 2026): merged into each
  // task's own labels on the server, under its row locks - the answer lands.
  const bulkLabels = useCallback(async (ids, change) => {
    try {
      const sent = clock.current;
      const rows = await api.bulkTaskLabels(ids, change);
      landRows(rows, sent);
      return rows;
    } catch (e) {
      sayNotSaved(e, 'Could not change the labels.');
      throw e;
    }
  }, [sayNotSaved, landRows]);

  // Comments (loaded on demand, cached)
  // A failed read rejects: [] would say the task has no comments.
  const getComments = useCallback(async (taskId) => {
    const rows = (await api.getTaskComments(taskId)) || [];
    // Oldest first. The API orders them now, but every consumer here (the
    // drawer's Comments tab, Overview's "latest 3") reads position as time -
    // Overview literally slices the tail - so sort on arrival rather than
    // trusting each caller to remember. A comment with no createdAt sorts last,
    // where a just-written one belongs, rather than to the top of the thread.
    const at = (c) => String(c?.createdAt || '￿');
    const sorted = [...rows].sort((a, b) => at(a).localeCompare(at(b)));
    commentCache.current[taskId] = sorted;
    return sorted;
  }, []);
  // `extra`: { parent_id } for a reply in a thread, { assignee_email } to make
  // the comment an action item (Oct 2026).
  const addComment = useCallback(async (taskId, body, extra = {}) => {
    // Files alone: no words, not an empty paragraph the emails would quote.
    const words = isBlankDoc(body) ? '' : await storeInlineImages(body);
    const c = await api.addTaskComment(taskId, { body: words, ...extra });
    commentCache.current[taskId] = [...(commentCache.current[taskId] || []), c];
    refetchTasks().catch(() => {});
    return c;
  }, [refetchTasks]);

  // ── Generic collection helpers ───────────────────────────────────────────
  const mk = (createFn, setFn) => async (data) => { const r = await createFn(toBody(data)); setFn((p) => [r, ...p]); return r; };
  const mkUpd = (updFn, setFn) => async (id, patch) => { const r = await updFn(id, toBody(patch)); setFn((p) => p.map((x) => (x.id === id ? r : x))); return r; };
  const mkDel = (delFn, setFn) => async (id) => { await delFn(id); setFn((p) => p.filter((x) => x.id !== id)); };

  // Adding/removing a project from a portfolio tags the project's own
  // portfolioId server-side too (see backend update_portfolio) - mirror that
  // here so ProjectsView's portfolio badge (which reads project.portfolioId,
  // not the portfolio's projectIds) updates without a full refetch.
  const updatePortfolio = async (id, patch) => {
    const r = await api.updateTaskPortfolio(id, toBody(patch));
    setPortfolios((p) => p.map((x) => (x.id === id ? r : x)));
    if (patch.projectIds) {
      const nextIds = new Set(r.projectIds || []);
      setProjects((prev) => prev.map((proj) => {
        if (nextIds.has(proj.id)) return proj.portfolioId === id ? proj : { ...proj, portfolioId: id };
        if (proj.portfolioId === id) return { ...proj, portfolioId: null };
        return proj;
      }));
    }
    return r;
  };

  // Batch move between portfolios. The server hands back EVERY portfolio, not
  // just the two involved: a project can only sit in one, so a move rewrites
  // the source's list as well as the destination's, and refreshing one of them
  // leaves the other showing a project it no longer holds. The projects' own
  // portfolioId is mirrored here for the same reason updatePortfolio does it -
  // ProjectsView's badge reads that field, not the portfolio's list.
  const toggleBookmark = async (projectId) => {
    // Read through a ref, not the closed-over `bookmarks` and not from inside
    // the updater. The closure was the original bug (frozen in a useMemo, so
    // the toggle only ever added); an updater that writes to an outer variable
    // would fix that but is impure, and StrictMode double-invokes updaters in
    // development, which is a trap to leave lying around. A ref is current and
    // the updater stays pure.
    const on = bookmarksRef.current.has(projectId);
    setBookmarks((prev) => {
      const n = new Set(prev);
      // Optimistic: the star is a one-click toggle and waiting on the round
      // trip makes it feel broken. Reverted below if the write fails.
      on ? n.delete(projectId) : n.add(projectId);
      return n;
    });
    try {
      if (on) await api.removeTaskBookmark(projectId);
      else await api.addTaskBookmark(projectId);
    } catch (e) {
      setBookmarks((prev) => { const n = new Set(prev); on ? n.add(projectId) : n.delete(projectId); return n; });
      throw e;
    }
  };

  const moveProjectsToPortfolio = async (projectIds, portfolioId) => {
    const r = await api.moveProjectsToPortfolio(toBody({ projectIds, portfolioId: portfolioId || '' }));
    setPortfolios(r.portfolios || []);
    const movedSet = new Set(projectIds);
    setProjects((prev) => prev.map((proj) => (
      movedSet.has(proj.id) ? { ...proj, portfolioId: portfolioId || null } : proj
    )));
    return r;
  };

  const applyProjectFollowers = (id, r) => {
    if (!r) return r;
    setProjects((prev) => prev.map((x) => {
      if (x.id !== id) return x;
      return r.name ? r : { ...x, followerIds: Array.isArray(r.followerIds) ? r.followerIds : [] };
    }));
    return r;
  };

  const actions = useMemo(() => ({
    createProject: mk(api.createTaskProject, setProjects),
    updateProject: mkUpd(api.updateTaskProject, setProjects),
    // The Share panel, one person at a time: two people sharing at once both
    // land, and nobody's role is dropped by a screen that had not heard of it.
    setProjectMember: async (id, email, role) => { const r = await api.setTaskProjectMember(id, email, role); setProjects((p) => p.map((x) => (x.id === id ? r : x))); return r; },
    removeProjectMember: async (id, email) => { const r = await api.removeTaskProjectMember(id, email); setProjects((p) => p.map((x) => (x.id === id ? r : x))); return r; },
    // One shared chart at a time (upsert / remove by id). The server merges
    // under a row lock, so two editors sharing at once both land. Not through
    // toBody: a chart is data, its keys stay as the Dashboard wrote them.
    shareProjectChart: async (id, chart) => { const r = await api.putTaskProjectChart(id, chart.id, chart); setProjects((p) => p.map((x) => (x.id === id ? r : x))); return r; },
    unshareProjectChart: async (id, chartId) => { const r = await api.deleteTaskProjectChart(id, chartId); setProjects((p) => p.map((x) => (x.id === id ? r : x))); return r; },
    // Follow a project (Oct 22 2026). Each answers with the project; an
    // unfollow from a project you can no longer see answers with only its
    // followers, so just those are merged in.
    followProject: async (id) => applyProjectFollowers(id, await api.followTaskProject(id)),
    unfollowProject: async (id) => applyProjectFollowers(id, await api.unfollowTaskProject(id)),
    addProjectFollower: async (id, email) => applyProjectFollowers(id, await api.addTaskProjectFollower(id, email)),
    removeProjectFollower: async (id, email) => applyProjectFollowers(id, await api.removeTaskProjectFollower(id, email)),
    // Conditional row colors (Oct 22 2026): the whole ordered list, with the
    // rev it was read at. A 409 means someone else saved first - the reply
    // carries the project as it is now, which replaces ours before the error
    // goes back to the editor. Not through toBody: rules are data.
    saveColorRules: async (id, rules, rev) => {
      try {
        const r = await api.putTaskProjectColorRules(id, rules, rev);
        setProjects((p) => p.map((x) => (x.id === id ? r : x)));
        return r;
      } catch (e) {
        const latest = e?.status === 409 ? e?.detail?.project : null;
        if (latest?.id === id) setProjects((p) => p.map((x) => (x.id === id ? latest : x)));
        throw e;
      }
    },
    // Not mkDel: a project delete bins its tasks server-side too, so the
    // whole core has to be refetched rather than just dropping the project
    // from its own list.
    deleteProject: async (id) => {
      const r = await api.deleteTaskProject(id);
      setProjects((p) => p.filter((x) => x.id !== id));
      loadCore();
      return r;
    },
    createPortfolio: mk(api.createTaskPortfolio, setPortfolios),
    updatePortfolio,
    // Its projects read as on no portfolio from then on (the server keeps the
    // link for a restore and stops sending it) - here at once, so they stand
    // under No Portfolio and not nowhere until the next load.
    deletePortfolio: async (id) => {
      await api.deleteTaskPortfolio(id);
      setPortfolios((p) => p.filter((x) => x.id !== id));
      setProjects((p) => p.map((x) => (x.portfolioId === id ? { ...x, portfolioId: null } : x)));
    },
    moveProjectsToPortfolio,
    createTeam: mk(api.createTaskTeam, setTeams),
    updateTeam: mkUpd(api.updateTaskTeam, setTeams),
    deleteTeam: mkDel(api.deleteTaskTeam, setTeams),
    // Not mk: with live tickets (ticket_events.py) the ping's refetch can
    // land before this answer does, and the new ticket must not be listed twice.
    createTicket: async (data) => { const r = await api.createTaskTicket(toBody(data)); setTickets((p) => [r, ...p.filter((x) => x.id !== r?.id)]); return r; },
    updateTicket: mkUpd(api.updateTaskTicket, setTickets),
    // Undo on an assignment: the server puts back who had it AND the status,
    // quietly. It refuses (409, in a sentence) once the ticket has moved on.
    undoTicketAssign: async (id) => { const r = await api.undoTicketAssign(id); setTickets((p) => p.map((x) => (x.id === id ? r : x))); return r; },
    deleteTicket: mkDel(api.deleteTaskTicket, setTickets),
    // The caller opened a ticket (12/05/2026): the server stamps their own
    // seenAt and the row here follows at once, so the list's unread dot goes
    // out without waiting for the next refetch. Nothing is kept under Act As
    // (the server answers the old value, and the row keeps it).
    markTicketSeen: async (id) => {
      const r = await api.markTicketSeen(id);
      if (r && typeof r.seenAt === 'string') {
        setTickets((p) => p.map((x) => (x.id === id && (x.seenAt || '') !== r.seenAt
          ? { ...x, seenAt: r.seenAt, ...(r.requesterSeenAt ? { requesterSeenAt: r.requesterSeenAt } : {}) } : x)));
      }
      return r;
    },
    createTicketComponent: mk(api.addTicketComponent, setTicketComponents),
    deleteTicketComponent: mkDel(api.deleteTicketComponent, setTicketComponents),
    // link/escalate return the updated ticket(s); refresh the whole list so the
    // inverse link on the other ticket (and any priority bump) is reflected too.
    // The link itself is saved; a failed refetch keeps the list we have
    // (it used to replace it with [], blanking every ticket on screen).
    addTicketLink: async (id, targetId, type) => { const held = ticketsRef.current; const r = await api.addTicketLink(id, { ticket_id: targetId, type }); await reloadTicketsInto(setTickets, held); return r; },
    removeTicketLink: async (id, targetId) => { const held = ticketsRef.current; const r = await api.removeTicketLink(id, targetId); await reloadTicketsInto(setTickets, held); return r; },
    escalateTicket: async (id) => { const r = await api.escalateTicket(id); setTickets((p) => p.map((x) => (x.id === id ? r : x))); return r; },
    // The ticket list alone (Oct 2026 review): an approval decision or a
    // deleted comment changes one ticket, and `refresh` (loadCore) re-pulled
    // the whole task workspace for it.
    // Same stale guard as refreshTickets: a local ticket write that lands
    // while this fetch is on the wire wins, and the older answer is dropped.
    reloadTickets: async () => {
      const gen = ticketGenRef.current;
      let rows;
      try { rows = await api.getTaskTickets(); } catch { return; }
      if (gen !== ticketGenRef.current || !Array.isArray(rows)) return;
      setTickets(rows);
      setTicketsFailed(false);
    },
    // A task made from a ticket (Oct 14 2026): the server links both sides in
    // one save and hands both back.
    createTaskFromTicket: async (id) => {
      // The create underneath is POST /tasks's, so a dropped person is said
      // here too, wherever the server puts the list.
      const top = takeDropped(await api.createTaskFromTicket(id));
      const r = { ...top, task: takeDropped(top.task) };
      addRow(r.task);
      setTickets((p) => p.map((x) => (x.id === id ? r.ticket : x)));
      return r;
    },
    createSavedView: mk(api.createTaskSavedView, setSavedViews),
    deleteSavedView: mkDel(api.deleteTaskSavedView, setSavedViews),
    createTicketView: mk(api.createTicketView, setTicketViews),
    deleteTicketView: mkDel(api.deleteTicketView, setTicketViews),
    createRule: mk(api.createTaskAutomationRule, setRules),
    updateRule: mkUpd(api.updateTaskAutomationRule, setRules),
    deleteRule: mkDel(api.deleteTaskAutomationRule, setRules),
    createTemplate: mk(api.createTaskTemplate, setTemplates),
    deleteTemplate: mkDel(api.deleteTaskTemplate, setTemplates),
    saveTaskAsTemplate: async (taskId, data) => {
      const r = await api.saveTaskAsTemplate(taskId, toBody(data));
      setTemplates((p) => [r, ...p]);
      return r;
    },
    // The main task comes back; its subtasks arrive with the refetch.
    startFromTemplate: async (id, data) => {
      const r = takeDropped(await api.useTaskTemplate(id, toBody(data)));
      addRow(r);
      refetchTasks().catch(() => {});
      return r;
    },
    // Project templates. Saving one is a pure read of the project, so nothing
    // else on screen changes; USING one mints a project plus its sections and
    // tasks, so the core is reloaded rather than patched - the same reason
    // deleteProject reloads instead of splicing one row out.
    createProjectTemplate: mk(api.createTaskProjectTemplate, setProjectTemplates),
    updateProjectTemplate: mkUpd(api.updateTaskProjectTemplate, setProjectTemplates),
    deleteProjectTemplate: mkDel(api.deleteTaskProjectTemplate, setProjectTemplates),
    recaptureProjectTemplate: mkUpd(api.recaptureTaskProjectTemplate, setProjectTemplates),
    // Named createProjectFrom..., not use...: a `useX` identifier reads as a
    // React hook to the rules-of-hooks lint (and to anyone skimming a call
    // site), and this is an ordinary async action.
    createProjectFromTemplate: async (id, data) => {
      const project = await api.useTaskProjectTemplate(id, toBody(data || {}));
      setProjects((p) => [project, ...p]);
      loadCore();
      return project;
    },
    duplicateProject: async (id, data) => {
      const project = await api.duplicateTaskProject(id, toBody(data || {}));
      setProjects((p) => [project, ...p]);
      loadCore();
      return project;
    },
    previewProjectTemplate: (id, params) => api.getTaskProjectTemplatePreview(id, params),
    createCustomField: mk(api.createTaskCustomField, setCustomFields),
    // Editing was never wired up, so fixing a field's name meant deleting and
    // recreating it - and task values are keyed by field id, so every value
    // already captured was orphaned by the rename.
    // A rename also rewrites the formula columns that name the field (Oct 22
    // 2026); the server sends those back so they are right at once, not
    // #Error until the next load.
    updateCustomField: async (id, patch) => {
      const res = await api.updateTaskCustomField(id, toBody(patch));
      setCustomFields((p) => applyFieldUpdate(p, id, res));
      const r = { ...(res || {}) };
      delete r.rewrittenFormulas;
      return r;
    },
    // { force: true } = the caller has already said yes to breaking the
    // formula columns that use it (the server otherwise answers 409).
    deleteCustomField: async (id, { force = false } = {}) => {
      await (force ? api.deleteTaskCustomFieldForced(id) : api.deleteTaskCustomField(id));
      setCustomFields((p) => p.filter((x) => x.id !== id));
    },
    // A merge deletes rows and rewrites the survivor's scope, so the list is
    // re-read rather than patched in place.
    dedupeCustomStatuses: async () => { const r = await api.dedupeTaskCustomStatuses(); await loadCore(); return r; },
    createSection: mk(api.createTaskSection, setSections),
    updateSection: mkUpd(api.updateTaskSection, setSections),
    // The server releases the section's tasks; mirror that here so they drop
    // into "No Section" without waiting for the next refresh.
    deleteSection: async (id) => {
      await api.deleteTaskSection(id);
      setSections((p) => p.filter((x) => x.id !== id));
      setTasks((prev) => prev.map((t) => (t.sectionId === id ? { ...t, sectionId: '' } : t)));
    },
    createCustomStatus: mk(api.createTaskCustomStatus, setCustomStatuses),
    updateCustomStatus: mkUpd(api.updateTaskCustomStatus, setCustomStatuses),
    // The server moves every task in it to Not Started, in the same step
    // (routers/tasks.delete_custom_status); the rows follow once it said yes.
    deleteCustomStatus: async (id) => {
      await api.deleteTaskCustomStatus(id);
      setTasks((p) => p.map((t) => (t.status === id ? { ...t, status: 'not_started' } : t)));
      setCustomStatuses((p) => p.filter((x) => x.id !== id));
      refetchTasks().catch(() => {});
    },
    raiseMemberRequest: mk(api.createTaskMemberRequest, setMemberRequests),
    decideMemberRequest: async (id, status) => {
      const r = await api.decideTaskMemberRequest(id, status);
      setMemberRequests((p) => p.map((x) => (x.id === id ? r : x)));
      loadCore();
      return r;
    },
    createIntakeForm: mk(api.createTaskIntakeForm, setIntakeForms),
    deleteIntakeForm: mkDel(api.deleteTaskIntakeForm, setIntakeForms),
    createChangelog: mk(api.createTaskChangelog, setChangelog),
    updateChangelog: mkUpd(api.updateTaskChangelog, setChangelog),
    deleteChangelog: mkDel(api.deleteTaskChangelog, setChangelog),
    getChangelogComments: (id) => api.getTaskChangelogComments(id),
    addChangelogComment: (id, body) => api.addTaskChangelogComment(id, { body }),
  }), [loadCore, setTickets]);

  const markNotificationRead = useCallback(async (id) => {
    setNotifications((p) => p.map((n) => (n.id === id ? { ...n, read: true } : n)));
    await api.markTaskNotificationRead(id).catch(() => {});
  }, []);
  const markAllNotificationsRead = useCallback(async () => {
    setNotifications((p) => p.map((n) => ({ ...n, read: true })));
    await api.markAllTaskNotificationsRead().catch(() => {});
  }, []);

  // Merged status metadata + order (built-in + custom), recomputed when custom
  // statuses change - the single source every status surface should read from.
  const statusMeta = useMemo(() => buildStatusMeta(customStatuses), [customStatuses]);
  const statusOrder = useMemo(() => buildStatusOrder(customStatuses), [customStatuses]);
  // The board columns / grouping order for one project. Without this a status
  // invented for one project became a column on every board in the workspace.
  const statusOrderFor = useCallback(
    (projectId) => buildStatusOrder(statusesForProject(customStatuses, projectId)),
    [customStatuses],
  );

  const value = {
    loading, loadFailed, ticketsLoaded, ticketsFailed, allTasksLoaded, refetchTasks, myEmail, nameOf,
    tasks, projects, portfolios, teams, tickets, ticketComponents, savedViews, ticketViews, rules, templates,
    projectTemplates,
    customFields, customStatuses, statusMeta, statusOrder, statusOrderFor, notifications, memberRequests, intakeForms, changelog,
    sections,
    taskById, projectById, portfolioById, teamById, projectName, teamName,
    getComments, addComment, commentCache: commentCache.current,
    createTask, updateTask, deleteTask, deleteTasks, restoreTasks, bulkUpdate, orderTasks, duplicateTasks, toggleComplete, setStatus,
    moveTask,
    bulkDates, undoDueChange, bulkLabels,
    // Puts a task the server just returned into the store as-is (the due-date
    // confirm/propose/respond calls answer with the updated task).
    applyServerTask: (saved) => { if (saved?.id) patchLocalTask(saved.id, saved); },
    // Convert to Subtask (Oct 22 2026): the server makes the subtask from a
    // checklist line and removes the line in one commit; the new subtask
    // joins the store (so the drawer's Subtasks list shows it) and the
    // parent takes its fresh counters. People who could not be put on it
    // are said, as for any create. Answers {subtask, task}.
    convertChecklistItem: async (itemId) => {
      const r = await api.convertTaskChecklistItem(itemId);
      const sub = takeDropped(r?.subtask);
      if (sub?.id) addRow(sub);
      if (r?.task?.id) patchLocalTask(r.task.id, r.task);
      return { subtask: sub, task: r?.task };
    },
    // Import from CSV / Excel (Oct 22 2026, ImportTasksModal). A dry run only
    // reports. A real one can mint hundreds of tasks plus sections and select
    // options, so the workspace is re-read rather than patched row by row.
    importTasks: async (data) => {
      const r = await api.importTasks(data);
      if (!data?.dry_run) {
        await Promise.all([loadCore(), loadSections()]).catch(() => {});
      }
      return r;
    },
    // Timer (Oct 2026). Starting on a second task stops the first; the
    // stopped task comes back with its new total and lands in the store too.
    runningTimer,
    startTimer: async (taskId) => {
      const r = await api.startTaskTimer(taskId);
      if (r?.stopped?.task) patchLocalTask(r.stopped.task.id, r.stopped.task);
      timerGen.current += 1;
      setRunningTimer(r ? { entry: r.entry, task: r.task } : null);
      // A timer runs on the shift (Neil, 12/07/2026): clocking out stops it.
      if (r?.clockedIn === false) offerUndo('Timer started - you are not clocked in. Clock in so this time is on your shift.', null);
      return r;
    },
    stopTimer: async (data = {}) => {
      const r = await api.stopTaskTimer(data);
      if (r?.task) patchLocalTask(r.task.id, r.task);
      timerGen.current += 1;
      setRunningTimer(null);
      if (!r) {
        offerUndo(data.note
          ? 'Your timer had already stopped, so your note was not added. You can add it to the time entry.'
          : 'Your timer had already stopped.', null);
      }
      return r;
    },
    markNotificationRead, markAllNotificationsRead, refresh: loadCore,
    offerUndo,
    // A one-line notice in the undo toast's place, with no Undo (Oct 22 2026).
    notify: (label) => offerUndo(label, null),
    // Bookmarks live HERE, not in `actions` below. That object is
    // useMemo'd on [loadCore] - i.e. built once - so anything stateful put
    // inside it is frozen at its first value: the star never filled in, and
    // toggleBookmark kept reading an empty Set and so could only ever add.
    // `value` is rebuilt every render, which is what state needs.
    bookmarks, toggleBookmark,
    // Personal teams. Both refetch: approval changes who can SEE the team and
    // where its members' project access comes from, which is more than one
    // row's worth of change.
    requestTeamApproval: async (id) => { const r = await api.requestTeamApproval(id); await loadCore(); return r; },
    decideTeamApproval: async (id, decision) => { try { return await api.decideTeamApproval(id, decision); } finally { await loadCore(); } },   // refused = somebody answered first: show that
    ...actions,
  };
  return (
    <Ctx.Provider value={value}>
      {children}
      {/* People a create could not add - above the undo toast when both show. */}
      {dropped?.length > 0 && (
        <div role="status" data-testid="dropped-people" style={{
          position: 'fixed', left: '50%', bottom: undo ? 84 : 24, transform: 'translateX(-50%)', zIndex: 6000,
          display: 'flex', alignItems: 'center', gap: 12, background: '#1f2733', color: '#fff',
          borderRadius: 10, padding: '11px 16px', boxShadow: '0 12px 32px rgba(0,0,0,0.35)',
          fontFamily: "'Inter', sans-serif", fontSize: 13, maxWidth: 'min(92vw, 560px)',
        }}>
          <span>Not added: {dropped.map((e) => nameOf(e) || e).join(', ')} - not in the Nexus directory or no longer with the company.</span>
          <button type="button" onClick={() => { clearTimeout(droppedTimer.current); setDropped(null); }} aria-label="Dismiss" title="Dismiss"
            style={{ border: 'none', background: 'none', color: '#cbd5e1', cursor: 'pointer', fontSize: 15, lineHeight: 1, padding: 2, flexShrink: 0, fontFamily: 'inherit' }}>×</button>
        </div>
      )}
      {/* Undo toast - completes, deletes, and recurring rolls offer a 6s rescue. */}
      {undo && (
        <div style={{
          position: 'fixed', left: '50%', bottom: 24, transform: 'translateX(-50%)', zIndex: 6000,
          display: 'flex', alignItems: 'center', gap: 14, background: '#1f2733', color: '#fff',
          borderRadius: 10, padding: '11px 16px', boxShadow: '0 12px 32px rgba(0,0,0,0.35)',
          fontFamily: "'Inter', sans-serif", fontSize: 13, maxWidth: 'min(92vw, 520px)',
        }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{undo.label}</span>
          {undo.run && <button onClick={runUndo} style={{ border: 'none', background: 'none', color: '#6ea8ff', fontWeight: 700, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0 }}>{undo.actionLabel || 'Undo'}</button>}
        </div>
      )}
    </Ctx.Provider>
  );
}

export function useTasks() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useTasks must be used within TasksProvider');
  return ctx;
}
