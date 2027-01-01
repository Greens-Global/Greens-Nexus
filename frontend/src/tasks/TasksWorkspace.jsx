// Task Module - the Tasks workspace: toolbar (search / group / view-kind) + the
// List and Board views + bulk action bar. Owns the shared view state, mirroring
// the export's viewContext. Calendar/Timeline/Dashboard live in ./views/extras.
import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useState, useRef } from 'react';
import { MoreHorizontal, List, Columns3, Calendar as CalIcon, GanttChart, LayoutDashboard, Paperclip, Gauge, Plus, Search, CheckCircle2, ArrowLeft, Copy, Pencil, LayoutTemplate, Star, Pin, Palette, Upload } from 'lucide-react';
import { useTasks } from './TasksContext';
import { useRole } from '../contexts/RoleContext';
import { EMPTY_FILTER, filterNarrows, matchesFilter, personScoped, sortTasks, taskStats, taskIdFromUrl, clearTaskIdFromUrl, fieldsForProject, cfKey, projectToForm, taskAssignees, fmtDate, taskExportRows, projectTracksTime, anyTaskTracksTime, effectiveProjectView, projectRoleOf, projectRoleWithTeams, roleAtLeast, withSubtasks, topLevel, taskInProject, importedSubtaskFilter, drillFilters } from './lib';
import { NX, FONT, btn, CONTROL_H, CONTROL_FS, CONTROL_ICON, input as inputStyle, STATUS_ORDER, STATUS_META, PRIORITY_META, chip } from './theme';
import { EmptyState, usePeople, useIsMobile, ProjectAccessButton, ExportMenu, SelectMenu } from './components';
import TaskCreate from './TaskCreate';
import MobileTaskBar from './MobileTaskBar';
import TaskDetailDrawer from './TaskDetailDrawer';
import { useTableValue } from './tableCols';
import { formulaHelpers, customFieldExportColumns } from './formula';

// Stable identity: a fresh object each render would re-run consumers' memos.
// Alphabetical A-Z out of the box (Sagar, Aug 27). Note this means row
// drag-reorder is off until someone cycles a header back round to Manual -
// that is the only order a hand-arranged sequence can be stored against.
const WS_DEFAULT_SORT = { key: 'title', dir: 'asc' };
import { CalendarView, DashboardView } from './views/extras';
import { dueFilterHidesUndated } from './calendarMove';
import { TimelineView, FilesView, WorkloadView } from './views/more';
import { ProductivityBar, MobileFilters } from './productivity';
import RichListView, { useHiddenCols, ListColumnControls } from './views/richlist';
import BoardView from './views/board';
// Same dialogs the Projects grid and the Templates tab use - see TemplatesView.
import { SaveTemplateModal, DuplicateProjectModal } from './TemplatesView';
import BulkActionBar from './BulkActionBar';
import { useCustomSections } from './customSections';
import ProjectIcon from './ProjectIcon';
import { useCanRunProject } from './canEditTask';
import { boardSetup, boardHasSections, boardPrefs, effectiveLanes } from './boardLayout';
import { RowColorsProvider, useRowColorScope, useRuleContext } from './rowColorState';
import { RowColorLegend } from './RowColors';
import ColorRulesEditor from './ColorRulesEditor';

// Stable identity for a project with no color rules (see useRowColorScope).
const NO_RULES = [];
import ProjectFollowControl from './ProjectFollow';
import { ProjectStatusChip } from './projectStatus';
import ViewSizeButtons from '../components/ViewSizeButtons';

// Import from CSV / Excel (Oct 22 2026): its own chunk - opened rarely, and
// it brings the file reader with it.
const ImportTasksModal = lazy(() => import('./ImportTasksModal'));

const VIEW_KINDS = [
  { key: 'list', label: 'List', icon: List },
  { key: 'board', label: 'Board', icon: Columns3 },
  { key: 'calendar', label: 'Calendar', icon: CalIcon },
  { key: 'timeline', label: 'Timeline', icon: GanttChart },
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { key: 'workload', label: 'Workload', icon: Gauge },
  { key: 'files', label: 'Files', icon: Paperclip },
];
// 'section' is the Custom grouping - sections people make themselves
// (customSections.js). Labelled Custom below.
const GROUPS = ['status', 'priority', 'assignee', 'project', 'section', 'none'];

export default function TasksWorkspace({ lockedProjectId = null, mine = false, title = 'Tasks', onBack, actions,
                                         initialFilters = null, initialSearch = '' }) {
  const store = useTasks();
  const { tasks, nameOf, projectName, teamName, projectById, portfolioById, toggleComplete, myEmail, teams, bookmarks, toggleBookmark } = store;
  // Owned here so the Hide / + Column controls can live in the toolbar above
  // while RichListView below renders according to them.
  const [hiddenCols, setHiddenCols] = useHiddenCols();
  const { canAccessModule } = useRole();
  // Workload visibility:
  //  • Never on the project task view (lockedProjectId set) - removed per request.
  //  • Elsewhere (e.g. the Manage → Task List embed): management/oversight view,
  //    shown only to manage access (manager+ or a Tasks Owner grant, as Manage).
  const canManage = !!canAccessModule?.('tasks', 'manager', 'owner');
  const showWorkload = !lockedProjectId && canManage;
  const viewKinds = showWorkload ? VIEW_KINDS : VIEW_KINDS.filter((v) => v.key !== 'workload');
  const people = usePeople();
  const assignable = usePeople(true);   // assignee/collaborators - see TaskDetailDrawer
  const isMobile = useIsMobile();
  // Remembered per person, not per project: this is "how I like to look at a
  // task list", the same answer on every project I open.
  const [globalView, setGlobalView] = useTableValue('richlist', 'view', 'list');
  const [globalGroup, setGlobalGroup] = useTableValue('richlist', 'group', 'status');
  // Inside a project (Oct 2026): the person's own choice IN this project wins,
  // then the project's default view (set by its owner), then their general
  // preference. Choices made inside a project are kept per project.
  const [projViews, setProjViews] = useTableValue('projectViews', 'data', {});
  const lockedProjectForView = lockedProjectId ? projectById(lockedProjectId) : null;
  const eff = effectiveProjectView(projViews, lockedProjectForView, globalView, globalGroup);
  const view = lockedProjectId ? eff.view : globalView;
  const group = lockedProjectId ? eff.group : globalGroup;
  const rememberInProject = (patch) => setProjViews((prev) => ({ ...(prev || {}), [lockedProjectId]: { ...((prev || {})[lockedProjectId] || {}), ...patch } }));
  const setView = (next) => (lockedProjectId ? rememberInProject({ view: next }) : setGlobalView(next));
  const setGroup = (next) => (lockedProjectId ? rememberInProject({ group: typeof next === 'function' ? next(group) : next }) : setGlobalGroup(next));
  // Show Subtasks on the Board / Timeline (Oct 22 2026), the Calendar and
  // Workload (01/01/2027): off until turned on,
  // remembered per person - per project inside one, like the view itself.
  const [globalSubs, setGlobalSubs] = useTableValue('richlist', 'showSubtasks', {});
  const subsPref = (lockedProjectId ? (projViews || {})[lockedProjectId]?.showSubtasks : globalSubs) || {};
  const toggleSubtasks = (kind) => {
    const next = { ...subsPref, [kind]: !subsPref[kind] };
    if (lockedProjectId) rememberInProject({ showSubtasks: next }); else setGlobalSubs(next);
  };
  // The Board's layout (Oct 22 2026): its swimlanes (the toolbar's Group on
  // Board - the List keeps its own grouping), its Columns and the Card
  // Previews switch. Remembered per person - per project inside one, like
  // the view itself - with a project's default Board in between
  // (boardLayout.boardPrefs). A stored value the board does not offer here
  // shows as None / Status and is left as it was.
  const [globalBoard, setGlobalBoard] = useTableValue('richlist', 'board', {});
  const myProjectBoard = lockedProjectId ? (projViews || {})[lockedProjectId]?.board : null;
  const boardPref = lockedProjectId
    ? boardPrefs(myProjectBoard, lockedProjectForView?.defaultView, globalBoard)
    : boardPrefs(globalBoard, null, null);
  const setBoardPref = (patch) => (lockedProjectId
    ? rememberInProject({ board: { ...(myProjectBoard || {}), ...patch } })
    : setGlobalBoard({ ...(globalBoard || {}), ...patch }));
  const sec = useCustomSections(lockedProjectId || '');
  const board = boardSetup({
    lanes: boardPref.lanes, columns: boardPref.columns, lockedProjectId: lockedProjectId || '',
    fields: fieldsForProject(store.customFields || [], lockedProjectId), hasSections: boardHasSections(lockedProjectId, sec),
  });
  const onBoard = view === 'board';
  const canSetDefault = !!lockedProjectForView && roleAtLeast(projectRoleOf(lockedProjectForView, myEmail, canManage), 'owner');
  const projDefault = lockedProjectForView?.defaultView;
  const isProjectDefault = !!projDefault && projDefault.view === view && (onBoard
    ? effectiveLanes(projDefault.lanes, board.laneOpts) === board.lanes && (projDefault.columns || 'status') === board.columns
    : (!projDefault.group || projDefault.group === group));
  const [defaultSaving, setDefaultSaving] = useState(false);
  const makeDefault = async () => {
    setDefaultSaving(true);
    // A default Board also has its swimlanes and columns; `group` stays the
    // List's grouping, as it always was.
    const dv = onBoard ? { view, group, lanes: board.lanes, columns: board.columns } : { view, group };
    try { await store.updateProject(lockedProjectId, { defaultView: dv }); } catch { /* the toolbar shows the old state */ } finally { setDefaultSaving(false); }
  };
  const [search, setSearch] = useState(initialSearch || '');
  // Seeded, not forced: header search opens "everything assigned to X" through
  // this, and the user can then clear or widen it like any other filter.
  // It is also the scope the screen was opened with ("Tasks · Ana"): a tab
  // change or a Dashboard click starts over from it, never from everybody.
  const [openedWith] = useState(initialFilters || EMPTY_FILTER);
  const [filters, setFilters] = useState(openedWith);
  const [sort, setSort] = useTableValue('richlist', 'sort', WS_DEFAULT_SORT);
  // What was ticked. The batch itself (`selected`, below `visible`) is only
  // the ticked rows still in the list.
  const [picked, setSelected] = useState(new Set());
  // The rows the list says can be ticked: not in a folded group, and this
  // person's to change (richlist's onPickable). null until it has said.
  const [pickable, setPickable] = useState(null);
  const keepPickable = useCallback((ids) => setPickable((cur) => (
    cur && cur.length === ids.length && cur.every((id, i) => id === ids[i]) ? cur : ids)), []);
  // The Import wizard, and the tasks it just made (View Imported Tasks
  // narrows the list to them until Show All Tasks).
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState(null);   // { projectId, ids } - only for the project it was made in
  const importedIds = imported && imported.projectId === lockedProjectId ? imported.ids : null;
  // Edit Project from inside the project, so settings do not mean navigating
  // back out to the Projects grid first. ProjectsView imports THIS module to
  // render the workspace, so importing its modal statically would be a cycle -
  // it is pulled in on click, which also keeps it out of the initial bundle.
  const [projMod, setProjMod] = useState(null);
  const [editForm, setEditForm] = useState(null);
  const openProjectEdit = async () => {
    if (!lockedProject) return;
    try {
      const m = projMod || await import('./ProjectsView');
      setProjMod(m);
      setEditForm(projectToForm(lockedProject));
    } catch { /* chunk failed to load - the Projects grid still has the editor */ }
  };
  const [templating, setTemplating] = useState(false);   // Save as Template dialog
  const [duplicating, setDuplicating] = useState(false);  // Duplicate Project dialog
  const [openId, setOpenId] = useState(taskIdFromUrl);
  // The link is used once: off the address, so another tab does not open it again.
  useLayoutEffect(clearTaskIdFromUrl, []);
  // The Custom grouping's sections (sec, above): this project's own, shared
  // by everyone on it (customSections.js) - the Board's Section columns too.
  // New task: TaskCreate.jsx picks the form - the quick composer on a phone,
  // the full form on a computer - from the same context defaults. A fresh
  // object each time, so a second tap while "Task Added" shows starts over.
  const [creating, setCreating] = useState(null);
  const openCreate = (defs) => setCreating({ ...(defs || {}) });

  const filter = {
    ...filters, search,
    projectIds: lockedProjectId ? [lockedProjectId] : filters.projectIds,
    assigneeIds: mine && myEmail ? [myEmail] : filters.assigneeIds,
  };
  // Fields in play here - drives the Group/Sort/Filter menus below as well as
  // the columns, so all four offer exactly the same set.
  const activeFields = useMemo(
    () => fieldsForProject(store.customFields || [], lockedProjectId),
    [store.customFields, lockedProjectId],
  );
  // Person-scoped (My Tasks mode or an assignee filter) lists subtasks as their
  // own rows, like Asana; a project/general list stays top-level with subtasks
  // reached through their parent. Project scope resolves through the parent
  // chain so a subtask still counts as being in its parent's project.
  // Formula columns (Oct 22 2026) sort and filter by their computed value -
  // one shared engine per data snapshot (tasks/formula.js).
  const formulas = formulaHelpers(store);
  const visible = useMemo(
    () => sortTasks(personScoped(tasks, filter).filter((t) => matchesFilter(t, filter, store.taskById, formulas.formulaMatch)
      && (!importedIds || importedIds.has(t.id))), sort, activeFields,
      { nameOf, projectName, teamName, statusOrder: store.statusOrder, formulaSortValue: formulas.formulaSortValue }),
    [tasks, search, filters, sort, lockedProjectId, mine, myEmail, activeFields, store.taskById, nameOf, projectName, teamName, store.statusOrder, formulas, importedIds],
  );
  // Only rows still in the list count (12/16/2026), as on My Tasks: a search
  // or a filter that hides a ticked row takes it out of the batch, so the
  // bulk bar never deletes or changes a task the person can no longer see.
  // It comes back, still ticked, when the row does. A folded group's rows are
  // not on screen either (01/01/2027).
  const selected = useMemo(() => {
    const inList = new Set(visible.map((t) => t.id));
    const may = pickable && new Set(pickable);
    const kept = [...picked].filter((id) => inList.has(id) && (!may || may.has(id)));
    return kept.length === picked.size ? picked : new Set(kept);
  }, [picked, visible, pickable]);

  // A view with Show Subtasks on: every subtask that passes the
  // same filter joins the view's rows (lib.withSubtasks).
  // A person-scoped or searched list already holds every subtask as a row
  // of its own (personScoped), so there the switch would do nothing - none.
  const flatScope = !!(filter.assigneeIds?.length || filter.collaboratorIds?.length || (filter.search || '').trim());
  const showSubs = !flatScope && !!subsPref[view];
  const onToggleSubs = flatScope ? null : () => toggleSubtasks(view);
  // The same formula filter `visible` used, and - under the import banner -
  // only the subtasks of the tasks just imported.
  const keepSub = useMemo(() => importedSubtaskFilter(importedIds, store.taskById), [importedIds, store.taskById]);
  // The rows the view on screen draws. Files always counts the subtasks: a
  // file on one is a file in this project.
  const subsHere = view === 'files' || (['board', 'timeline', 'calendar', 'workload'].includes(view) && showSubs);
  const shownTasks = useMemo(() => (subsHere ? withSubtasks(visible, tasks, filter, store.taskById, formulas.formulaMatch, keepSub) : visible),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subsHere, visible, tasks, store.taskById, formulas, keepSub]);

  // Export rows: `visible` plus each row's subtasks, nested - see
  // taskExportRows in lib.js for why the file must not inherit the list's
  // top-level-only shape.
  const exportRows = useMemo(
    () => taskExportRows(visible, tasks, filter, store.taskById, formulas.formulaMatch),
    [visible, tasks, filter, store.taskById, formulas],
  );

  const applyView = (v) => {
    if (v.filters) setFilters({ ...EMPTY_FILTER, ...v.filters });
    if (v.sort) setSort(v.sort);
    // A Board view's `group` is its swimlanes (and it may carry its columns);
    // any other view's is the List's grouping. setView, not switchView: a
    // saved view carries its own filters and must not have them wiped by the
    // tab change it asks for. Inside a project it is ONE write - two would
    // each start from the same stored copy, and the second would drop the
    // first.
    const toBoard = (v.view || view) === 'board';
    const boardPatch = toBoard ? {
      ...(v.group ? { lanes: v.group } : {}),
      ...(v.boardColumns ? { columns: v.boardColumns } : {}),
    } : null;
    if (lockedProjectId) {
      rememberInProject({
        ...(v.view ? { view: v.view } : {}),
        ...(!toBoard && v.group ? { group: v.group } : {}),
        ...(boardPatch && Object.keys(boardPatch).length ? { board: { ...(myProjectBoard || {}), ...boardPatch } } : {}),
      });
      return;
    }
    if (boardPatch && Object.keys(boardPatch).length) setGlobalBoard({ ...(globalBoard || {}), ...boardPatch });
    if (!toBoard && v.group) setGlobalGroup(v.group);
    if (v.view) setGlobalView(v.view);
  };

  // Switching tabs starts clean. A filter set in List used to follow you into
  // Board, where the panel is out of sight, so the missing rows read as lost
  // data rather than a filter still doing its job.
  const switchView = (next) => { setView(next); setFilters(openedWith); };
  // Dashboard KPI tiles / bar charts drill into the List view pre-filtered to
  // whatever slice was clicked (e.g. "Overdue" -> List filtered to due=overdue).
  const goFiltered = (patch) => { setFilters(drillFilters(openedWith, patch)); setView('list'); };
  const stats = useMemo(() => taskStats(visible), [visible]);

  // A search or a filter is narrowing the list (12/16/2026): an empty list
  // then says nothing matches, not "No Tasks Yet - create your first task".
  const narrowed = !!importedIds || filterNarrows({ ...filters, search });
  const toggleSel = (id) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const clearSel = () => setSelected(new Set());
  const selectAll = () => setSelected((s) => {
    const ids = visible.map((t) => t.id);
    const all = ids.length > 0 && ids.every((id) => s.has(id));
    return all ? new Set() : new Set(ids);
  });
  const ctx = { nameOf, projectName, teamName, customFields: activeFields, taskById: store.taskById };
  const lockedProject = lockedProjectId ? projectById(lockedProjectId) : null;
  // Same rule as the list's Time / Actual columns (richlist): the project's
  // time tracking setting, or any task on screen being time tracked.
  // Worked out when the rows or the data change, not on every render, and in
  // one pass over the tasks (lib.anyTaskTracksTime, 12/16/2026).
  const tracksTime = useMemo(() => (lockedProject ? projectTracksTime(lockedProject, store.tasks)
    : anyTaskTracksTime(visible, store.projects, store.tasks)),
  [lockedProject, visible, store.projects, store.tasks]);
  // Conditional row colors (Neil, Oct 22 2026): the project's rules, shared
  // with everyone who opens it; editors change them (Row Colors). Only a
  // project has them here - the person's own rules live on My Tasks.
  const colorRules = lockedProject?.colorRules || NO_RULES;
  const ruleCtx = useRuleContext({ projectId: lockedProjectId || '', sections: lockedProjectId ? sec.sections : null, sectionOf: sec.sectionOf });
  // The map covers the rows this view draws - the Board's and Timeline's
  // subtask cards and bars included when Show Subtasks is on.
  const rowScope = useRowColorScope({ rules: colorRules, tasks: shownTasks, ruleCtx });
  const editorCtx = useMemo(() => ({ ...ruleCtx, people }), [ruleCtx, people]);
  // Editor or better, team roles counted - the same check Import uses (and
  // the server's, which counts team access too).
  const canEditColors = !!lockedProject && roleAtLeast(projectRoleWithTeams(lockedProject, myEmail, teams, canManage), 'editor');
  const canRunProject = useCanRunProject(store);
  const [colorsOpen, setColorsOpen] = useState(false);
  // What the editor's live count runs over: the project's rows as its list
  // shows them, before any filter.
  const projectTasks = useMemo(() => (lockedProjectId ? topLevel(tasks).filter((t) => taskInProject(t, lockedProjectId)) : NO_RULES),
    [tasks, lockedProjectId]);
  const isBookmarked = !!lockedProject && bookmarks?.has(lockedProject.id);
  // Import adds work to the project: editor or better, the server's bar too.
  const canImport = !!lockedProject && roleAtLeast(projectRoleWithTeams(lockedProject, myEmail, teams, canManage), 'editor');
  const toggleStar = () => {
    const id = lockedProject.id;
    const adding = !isBookmarked;
    toggleBookmark(id)
      .then(() => store.offerUndo?.(adding ? 'Added to Bookmarks' : 'Removed from Bookmarks', () => toggleBookmark(id).catch(() => {})))
      .catch(() => {});
  };
  // Only select fields can group or sort meaningfully - a free-text field would
  // make one group per distinct string.
  const groupableFields = activeFields.filter((f) => f.type === 'select');
  const groupOptions = [
    ...GROUPS.map((g) => ({ key: g, label: g === 'none' ? 'None' : g === 'section' ? 'Custom' : g[0].toUpperCase() + g.slice(1) })),
    ...groupableFields.map((f) => ({ key: cfKey(f.id), label: f.name })),
  ];
  // Group by Label (Oct 22 2026) on the List: a task with two labels is
  // listed under each. On Board, labels are swimlanes (board.laneOpts).
  const listGroupOptions = groupOptions.flatMap((o) => (o.key === 'none' ? [{ key: 'label', label: 'Label' }, o] : [o]));
  // The toolbar's Group is the List's grouping on List and the swimlanes on
  // Board (Oct 22 2026 - on Board it used to change nothing), where Columns
  // joins it. Saved views record whichever the view in front of you uses.
  const menuGroup = onBoard ? board.lanes : group;
  const menuSetGroup = onBoard ? (k) => setBoardPref({ lanes: k }) : setGroup;
  const menuGroupOptions = onBoard ? board.laneOpts : view === 'list' ? listGroupOptions : null;
  const columnsMenu = onBoard
    ? { columnOptions: board.columnOpts, columns: board.columns, setColumns: (k) => setBoardPref({ columns: k }) }
    : {};
  const currentView = onBoard ? { view, group: board.lanes, boardColumns: board.columns } : { view, group };
  const sortFieldOptions = activeFields
    .filter((f) => ['select', 'number', 'date', 'text', 'checkbox', 'formula'].includes(f.type))
    .map((f) => ({ key: cfKey(f.id), label: f.name }));

  const exportMenu = (
    <ExportMenu
            title={lockedProject ? `Tasks - ${lockedProject.name}` : 'Tasks'}
            subtitle={`${exportRows.length} task${exportRows.length === 1 ? '' : 's'} including subtasks, as filtered`}
            filenameBase={lockedProject ? `tasks-${lockedProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : 'tasks'}
            rows={exportRows} compact
            columns={[
              // Indented like the screen, AND with an explicit Parent Task
              // column - a spreadsheet loses the indent the moment it is sorted.
              { header: 'Task', width: 30, get: (r) => `${'    '.repeat(r.depth)}${r.task.title}` },
              { header: 'Parent Task', width: 22, get: (r) => r.parent?.title || '' },
              { header: 'Status', width: 12, get: (r) => store.statusMeta?.[r.task.status]?.label || r.task.status || '' },
              { header: 'Priority', width: 10, get: (r) => PRIORITY_META[r.task.priority]?.label || r.task.priority || '' },
              { header: 'Assignee', width: 20, get: (r) => taskAssignees(r.task).map((e) => nameOf(e)).join(', ') },
              { header: 'Project', width: 20, get: (r) => (r.task.projectId ? (projectName(r.task.projectId) || '') : '') },
              { header: 'Team', width: 14, get: (r) => (r.task.teamId ? (teamName(r.task.teamId) || '') : '') },
              { header: 'Start', width: 11, get: (r) => (r.task.startOn ? fmtDate(r.task.startOn) : '') },
              { header: 'Due', width: 11, get: (r) => (r.task.dueOn ? fmtDate(r.task.dueOn) : '') },
              { header: 'Estimate (h)', width: 11, get: (r) => (r.task.estimateHours ?? '') },
              { header: 'Actual (h)', width: 11, get: (r) => (r.task.actualHours ?? '') },
              { header: 'Completed', width: 10, get: (r) => (r.task.completed ? 'Yes' : 'No') },
              // The list's custom columns too, formulas as their computed
              // values (Oct 22 2026).
              // The ones showing in the list - a column hidden there stays out.
              ...customFieldExportColumns(activeFields.filter((f) => !hiddenCols.has(f.id)), store),
            ]}
          />
  );

  return (
    <div style={{ fontFamily: FONT, color: NX.ink, display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%', background: NX.canvas }}>
      {/* Row 1 - back to Projects + project name/team, New task on the right */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 20px 12px', flexWrap: 'wrap', background: NX.surface }}>
        {/* The header's "<- Projects" line is the way back (house rule: never a
            bare arrow beside the name); the arrow stays only where no Back line is drawn. */}
        {onBack && !actions && (
          <button onClick={onBack} title="Back" aria-label="Back" style={{ ...btn('ghost'), padding: 6, marginLeft: -6, color: NX.dim }}><ArrowLeft size={18} /></button>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 18, fontWeight: 700, minWidth: 0 }}>
          {lockedProject ? (
            <>
              <ProjectIcon project={lockedProject} size={19} fallbackColor={NX.purple} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{lockedProject.name}</span>
              {/* Bookmark (Neil, Oct 14 2026): a hollow star beside the name
                  that fills when clicked - the browser's own bookmark star -
                  in place of a wide "Bookmark" button among the actions. It
                  is what pins the project to the Home dashboard; a toast
                  says which way it went, with Undo. */}
              <button type="button" onClick={toggleStar} aria-pressed={isBookmarked}
                aria-label={isBookmarked ? 'Remove from bookmarks' : 'Bookmark this project'}
                title={isBookmarked ? 'Remove from bookmarks' : 'Bookmark - pin this project to your Overview'}
                style={{ ...btn('ghost'), padding: 4, flexShrink: 0, color: isBookmarked ? '#f59e0b' : NX.faint }}>
                <Star size={18} fill={isBookmarked ? 'currentColor' : 'none'} />
              </button>
              {/* Phones: the header's action cluster is hidden, so Follow
                  rides beside the star, icon and count only. */}
              {isMobile && <ProjectFollowControl project={lockedProject} compact />}
              {lockedProject.hrDepartmentName && <span style={chip(NX.dim, NX.border2)}>{lockedProject.hrDepartmentName}</span>}
              {lockedProject.portfolioId && portfolioById(lockedProject.portfolioId) && (
                <span style={chip(NX.purple, NX.border2)}>{portfolioById(lockedProject.portfolioId).name}</span>
              )}
              {/* The project's health (Neil, 11/08/2026) - set from the Projects list; editors change it here too. */}
              <ProjectStatusChip project={lockedProject} nameOf={nameOf}
                onSave={canEditColors ? (p, data) => store.updateProject(p.id, data) : null} />
            </>
          ) : title}
        </div>
        {!isMobile && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginLeft: 'auto' }}>
            {/* Full Width and Full Screen, icons only (Neil, 12/14/2026). */}
            <ViewSizeButtons module="tasks" trail={lockedProject ? `Tasks · ${lockedProject.name}` : 'Tasks'} />
            {lockedProject && <ProjectFollowControl project={lockedProject} />}
            {lockedProject && <ProjectAccessButton project={lockedProject} teams={teams} people={people} />}
            {lockedProject && exportMenu}
            {lockedProject && <ProjectMoreMenu items={[
              ...(canRunProject(lockedProject) ? [{ label: 'Edit Project', icon: Pencil, run: openProjectEdit }] : []),
              // A project setting changed rarely: here, not a header button (Neil,
              // 12/22/2026). Once rules exist the color key's Edit Rules opens it too.
              ...(canEditColors ? [{ label: 'Row Colors...', icon: Palette, run: () => setColorsOpen(true) }] : []),
              { label: 'Save as Template', icon: LayoutTemplate, run: () => setTemplating(true) },
              { label: 'Duplicate', icon: Copy, run: () => setDuplicating(true) },
              ...(canImport ? [{ label: 'Import Tasks...', icon: Upload, run: () => setImporting(true) }] : []),
            ]} />}
            {/* The module's Manage and + New, on this line - not a row of their
                own (Neil, 12/08/2026, the same as My Tasks). */}
            {actions?.(null)}
            {/* No "New Task" here (Neil, Sept 7). A project screen carried a
                THIRD create control, on top of the module bar's "+ Create" and
                the floating "+" in the corner - three buttons for one action,
                each opening the same modal. The two that are on every screen
                are the ones that stay; both pre-fill this project, so nothing
                is lost but the duplication. */}
          </div>
        )}
      </div>

      {/* Row 2 - view tabs + search & filters (desktop). Mobile: replaced by the floating MobileTaskBar. */}
      {!isMobile && (
      <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: '8px 12px', padding: '0 20px 12px', borderBottom: `1px solid ${NX.border}`, background: NX.surface }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, background: NX.border2, borderRadius: 9, padding: 2, flexShrink: 0, maxWidth: '100%', overflowX: 'visible' }}>
          {viewKinds.map((v) => (
            <button key={v.key} onClick={() => switchView(v.key)} title={v.label} style={{
              ...btn('ghost'), padding: '6px 10px', borderRadius: 7, whiteSpace: 'nowrap',
              background: view === v.key ? NX.surface : 'transparent', color: view === v.key ? NX.ink : NX.dim,
              boxShadow: view === v.key ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
            }}><v.icon size={15} />{v.label}</button>
          ))}
        </div>
        {lockedProjectId && (view === 'list' || view === 'board') && (canSetDefault || isProjectDefault) && (
          isProjectDefault
            ? <span title="Everyone opens this project this way unless they pick another view" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: NX.faint, whiteSpace: 'nowrap' }}><Pin size={12} /> Project Default</span>
            : <button type="button" onClick={makeDefault} disabled={defaultSaving} title="Everyone will open this project in this view and grouping unless they pick another"
                style={{ ...btn('ghost'), padding: '4px 8px', fontSize: 12, color: NX.dim, whiteSpace: 'nowrap' }}><Pin size={12} /> Make Default View</button>
        )}
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <div style={{ position: 'relative', width: 143 }}>
            <Search size={CONTROL_ICON} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: NX.faint }} />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search tasks…" style={{ ...inputStyle, paddingLeft: 28, height: CONTROL_H, fontSize: CONTROL_FS, padding: '0 10px 0 28px' }} />
          </div>
          <ProductivityBar
            filters={filters} setFilters={setFilters} sort={sort} setSort={setSort}
            lockedProjectId={lockedProjectId} current={currentView} onApplyView={applyView} onOpenTask={setOpenId}
            group={menuGroup} setGroup={menuSetGroup} {...columnsMenu}
            customFields={activeFields} sortFieldOptions={sortFieldOptions}
            groupOptions={menuGroupOptions}
          />
          {/* Column controls belong to the List view only - they'd have nothing
              to act on in Board/Calendar/Timeline. */}
          {view === 'list' && (
            <ListColumnControls
              hidden={hiddenCols} setHidden={setHiddenCols}
              customFields={fieldsForProject(store.customFields || [], lockedProjectId)} createCustomField={store.createCustomField}
              allCustomFields={store.customFields} updateCustomField={store.updateCustomField}
              tracksTime={tracksTime} canManageFields={canManage}
              lockedProjectId={lockedProjectId} teams={store.teams} store={store} previewTasks={visible}
            />
          )}
          {!lockedProject && exportMenu}
        </div>
      </div>
      )}

      {importedIds && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 20px', background: NX.surface2, borderBottom: `1px solid ${NX.border}`, fontSize: 13, color: NX.dim, flexWrap: 'wrap' }}>
          <span>Showing the {importedIds.size} task{importedIds.size === 1 ? '' : 's'} you just imported.</span>
          <button type="button" onClick={() => setImported(null)} style={{ ...btn('ghost'), padding: '4px 8px', fontSize: 13 }}>Show All Tasks</button>
        </div>
      )}

      {/* The color key - only where a rule can color something here. */}
      {view !== 'dashboard' && view !== 'files' && view !== 'workload' && (
        <RowColorLegend scope={rowScope} canEdit={canEditColors} onEdit={() => setColorsOpen(true)} compact={isMobile} />
      )}

      {/* Body */}
      <RowColorsProvider map={rowScope.map}>
      <div className="nx-scroll" style={{ flex: 1, minHeight: 0, overflow: 'auto', background: NX.canvas, paddingBottom: isMobile ? 88 : undefined }}>
        {view === 'list' ? (
          <RichListView visible={visible} group={group} sort={sort} setSort={setSort} ctx={ctx} store={store} people={assignable} selected={selected} setSelected={setSelected} toggleSel={toggleSel} onOpen={setOpenId} onSelectAll={selectAll} lockedProjectId={lockedProjectId} hidden={hiddenCols} setHidden={setHiddenCols} onFullCreate={openCreate} customSections={sec} canManageFields={canManage} narrowed={narrowed} onPickable={keepPickable} />
        ) : shownTasks.length === 0 ? (
          narrowed
            ? <EmptyState icon={CheckCircle2} title="No Matching Tasks" hint="Nothing matches your search or filters." />
            : <EmptyState icon={CheckCircle2} title="No Tasks Yet" hint="Create your first task to get going." />
        ) : view === 'board' ? (
          <BoardView visible={shownTasks} group={board.lanes} columns={board.columns} sections={sec} ctx={ctx} store={store} onOpen={setOpenId} lockedProjectId={lockedProjectId} onFullCreate={openCreate}
            showSubtasks={showSubs} onToggleSubtasks={onToggleSubs}
            cardPreviews={boardPref.previews !== false} onToggleCardPreviews={() => setBoardPref({ previews: boardPref.previews === false })} />
        ) : view === 'calendar' ? (
          <CalendarView tasks={shownTasks} store={store} showSubtasks={showSubs} onToggleSubtasks={onToggleSubs} lockedProjectId={lockedProjectId} dueFiltered={dueFilterHidesUndated(filter)} onOpen={setOpenId} onCreate={(iso) => openCreate({ projectId: lockedProjectId || '', dueOn: iso })} />
        ) : view === 'timeline' ? (
          <TimelineView tasks={shownTasks} onOpen={setOpenId} nameOf={nameOf} taskById={store.taskById}
            showSubtasks={showSubs} onToggleSubtasks={onToggleSubs}
            projectId={lockedProjectId} projectRole={lockedProject ? projectRoleWithTeams(lockedProject, myEmail, teams, canManage) : null} />
        ) : view === 'files' ? (
          <FilesView tasks={shownTasks} onOpen={setOpenId} nameOf={nameOf} />
        ) : (view === 'workload' && showWorkload) ? (
          <WorkloadView tasks={shownTasks} nameOf={nameOf} showSubtasks={showSubs} onToggleSubtasks={onToggleSubs} />
        ) : (
          <DashboardView tasks={visible} stats={stats} store={store} scopeKey={lockedProjectId || 'workspace'} onFilter={goFiltered} />
        )}
      </div>
      </RowColorsProvider>

      {colorsOpen && lockedProject && canEditColors && (
        <ColorRulesEditor
          title={`Row Colors - ${lockedProject.name}`}
          rules={colorRules}
          onSave={(next) => store.saveColorRules(lockedProject.id, next, lockedProject.colorRulesRev ?? null)}
          onClose={() => setColorsOpen(false)}
          ctx={editorCtx}
          customFields={activeFields}
          statusOrder={ruleCtx.statusOrder}
          countTasks={projectTasks}
          scopeNoun="in this project"
        />
      )}

      {/* Bulk bar */}
      {view === 'list' && <BulkActionBar selected={selected} clearSel={clearSel} store={store} people={assignable} lockedProjectId={lockedProjectId} isMobile={isMobile} sections={sec} />}

      {templating && lockedProject && (
        <SaveTemplateModal projectId={lockedProject.id} onClose={() => setTemplating(false)} />
      )}

      {/* The copy is a different project, so this hands back to whoever owns the
          navigation rather than silently swapping what is on screen. */}
      {duplicating && lockedProject && (
        <DuplicateProjectModal
          project={lockedProject}
          onClose={() => setDuplicating(false)}
          onCreated={() => onBack?.()}
        />
      )}

      {editForm && projMod && (
        <projMod.ProjectModal
          form={editForm} setForm={setEditForm}
          people={people} portfolios={store.portfolios || []}
          onClose={() => setEditForm(null)}
          onSaved={() => setEditForm(null)}
        />
      )}

      {/* While tasks are selected the bulk bar takes this bar's place. */}
      {isMobile && !(view === 'list' && selected.size > 0) && (
        <MobileTaskBar
          views={viewKinds} view={view} setView={switchView}
          onCreate={() => openCreate({ projectId: lockedProjectId || '' })}
          filterSheet={(onClose) => (
            <MobileFilters
              filters={filters} setFilters={setFilters} sort={sort} setSort={setSort}
              group={menuGroup} setGroup={menuSetGroup} {...columnsMenu}
              customFields={activeFields} sortFieldOptions={sortFieldOptions}
              groupOptions={menuGroupOptions}
              current={currentView} onApplyView={applyView}
              search={search} setSearch={setSearch}
              lockedProjectId={lockedProjectId}
              rowColors={canEditColors ? () => setColorsOpen(true) : null}
              columnControls={view === 'list' ? (
                <ListColumnControls
                  hidden={hiddenCols} setHidden={setHiddenCols}
                  customFields={fieldsForProject(store.customFields || [], lockedProjectId)} createCustomField={store.createCustomField}
                  allCustomFields={store.customFields} updateCustomField={store.updateCustomField}
              tracksTime={tracksTime} canManageFields={canManage}
                  lockedProjectId={lockedProjectId} teams={store.teams} store={store} previewTasks={visible}
                />
              ) : null}
              onClose={onClose}
            />
          )}
        />
      )}

      {creating && <TaskCreate defaults={creating} onClose={() => setCreating(null)} lockedProjectId={lockedProjectId || ''} />}
      {openId && <TaskDetailDrawer taskId={openId} onClose={() => setOpenId(null)} />}
      {importing && lockedProject && (
        <Suspense fallback={null}>
          <ImportTasksModal projectId={lockedProject.id} canManage={canManage} onClose={() => setImporting(false)}
            onViewImported={(r) => {
              setImporting(false);
              setFilters(EMPTY_FILTER); setSearch('');
              setImported({ projectId: lockedProject.id, ids: new Set(r?.topLevelIds || []) });
            }} />
        </Suspense>
      )}
    </div>
  );
}

/** The project's less used actions, named, behind one "..." (12/10/2026). */
function ProjectMoreMenu({ items }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  return (
    <span ref={ref} style={{ display: 'inline-flex' }}>
      <button type="button" aria-label="More Project Actions" title="More" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((v) => !v)} style={{ ...btn('outline'), padding: '6px 8px', color: NX.dim }}>
        <MoreHorizontal size={15} />
      </button>
      {open && (
        <SelectMenu anchorRef={ref} onClose={() => setOpen(false)} minWidth={200}>
          <div role="menu" style={{ padding: 4 }}>
            {items.map((it) => (
              <button key={it.label} type="button" role="menuitem" className="nx-menu-row" onClick={() => { setOpen(false); it.run(); }}
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', padding: '7px 9px', borderRadius: 7, border: 'none', cursor: 'pointer', fontSize: 13, fontFamily: FONT, color: NX.ink, background: 'transparent' }}>
                <it.icon size={14} /> {it.label}
              </button>
            ))}
          </div>
        </SelectMenu>
      )}
    </span>
  );
}
