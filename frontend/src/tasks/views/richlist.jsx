// Task Module - rich project List view (ported 1:1 from the export's
// NexusTaskListView). Spreadsheet-style grid: Task · Assignee · Project ·
// Due · Estimate · Actual · Priority · Status · Team · +Column, with inline
// pill-menu editing, a complete toggle inline in the Task cell (My Tasks
// style, not its own column), select-all, collapsible groups, and add/remove
// custom-field columns - all wired to the TasksContext.
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2, Circle, XCircle, Diamond, ChevronDown, Check, Minus, Plus, Trash2, Folder,
  // The subtask/comment/attachment icons moved with their badges into
  // components.TaskCountBadges, which My Tasks renders too.
  Hash, List, Calendar, CheckSquare, ListOrdered, CircleDot, BarChart3, TrendingUp, Star, CalendarPlus, CalendarClock, Timer, ArrowLeft, EyeOff,
  Lock, Users, ListChecks, CornerDownRight, ArrowUp, ArrowDown, ChevronRight, Search, Sigma, MoreHorizontal, MoveRight, Maximize2, FolderOpen,
} from 'lucide-react';
import AnchoredMenu from '../../components/AnchoredMenu';
import DictateButton from '../../components/DictateButton';
import MoveTaskModal from '../MoveTaskModal';
import { MyDayMenuItem } from '../MyDayToggle';
import { useCanEditTask } from '../canEditTask';
import { groupTasks, matchesFilter, sortTasks, topLevel, groupAddDefaults, fieldsForProject, teamInProject, teamColumnApplies, rootParent, effectiveProjectId, cfKey, taskAssignees, requiredFieldsFor, projectTracksTime, anyTaskTracksTime, todayISO, withTaskFields, recurrencePatch, placedPositions, fmtDate, dueWords } from '../lib';
import { formatMonthDay } from '../../lib/datetime';
import { formatHoursWords } from '../../lib/hoursText';
import { NX, FONT, btn, input as inputStyle, PRIORITY_META, PRIORITY_ORDER, STATUS_META, STATUS_ORDER, colorForKey, isMissed, MISSED_TITLE } from '../theme';
import { useTableColumns, useTableSetting, ColResizer, nextSort, ResetColumnsButton } from '../tableCols';
import { selectionAfterClick, selectionAfterArrow } from '../rowSelection';
import { LabelPill, LabelStrip, labelKey, mergeLabels, useLabelColors } from '../labels';
import { Avatar, useClickOutside, DateField, TaskCountBadges, SearchSelect, UnassignedAvatar, localTodayISO, useIsMobile, useTouchUi, EmptyMark, ExternalTag } from '../components';
import { readVisualViewport } from '../../lib/useVisualViewport';
import { FormulaValue, FormulaFieldModal } from '../FormulaColumn';
import { formulaEngineFor, fieldNameProblem } from '../formula';
import { totalKind, aggsFor, aggLabel, totalFor, formatTotal, useColumnTotals } from '../totals';
import { emailToName, rootZoom } from '../../lib/utils';
import { matchPeople } from '../../lib/peopleSearch';
import { useListNav } from '../../lib/listNav';
import { searchOptions } from '../entityCodes';
import { AddSectionButton, SectionMenu } from '../SectionControls';
import DueBadge from '../DueBadge';
import TaskTitle from '../TaskTitle';
import { repeatOption } from '../RecurrenceMenu';
import { useFlip } from '../../lib/motion';
import ChangeFlash from '../../components/ChangeFlash';
import { changedRecently } from '../recentChanges';
import { StatusLabel, PrioritySignal, PriorityMark } from '../../components/StatusLabel';
import { useRowColor, rowColorAttrs, boldTitleStyle, srOnly, onTint } from '../rowColorState';
import { assigneeLanePeople } from '../boardLayout';
import { dialog } from '../../ui/dialog';

const BASE_COLS = [
  { key: 'checkbox', label: '', width: 28, fixed: true },
  { key: 'task', label: 'Task', width: 280, template: 'minmax(280px, 1fr)', grow: true },
  { key: 'assignee', label: 'Assignee', width: 120 },
  { key: 'project', label: 'Project', width: 132 },
  { key: 'due', label: 'Due Date', width: 112 },
  // Labelled "Time", not "Estimate" (Sagar, Aug 27). The KEY stays 'estimate' -
  // it is what saved column orders, widths and hidden sets are stored against,
  // and what the sort menu writes; renaming it would silently reset everyone's
  // arrangement of this column.
  { key: 'estimate', label: 'Time', width: 104 },
  { key: 'actual', label: 'Actual', width: 86 },
  { key: 'priority', label: 'Priority', width: 108, center: true },
  { key: 'status', label: 'Status', width: 140, center: true },
  { key: 'team', label: 'Team', width: 126, center: true },
  { key: 'timeline', label: 'Timeline', width: 148, center: true },
];
// Columns that can be hidden via the eye menu (task itself always shows).
const HIDEABLE = ['assignee', 'project', 'due', 'estimate', 'actual', 'priority', 'status', 'team', 'timeline'];
// Column key -> the sort key its header drives. Anything absent (checkbox)
// has no meaningful order and stays a plain label. These are the same
// keys the toolbar's Sort menu writes, so a header click and a Sort pick are
// one state, not two competing ones.
const COL_SORT_KEY = {
  task: 'title', assignee: 'assignee', project: 'project', due: 'dueOn',
  estimate: 'estimate', actual: 'actual', priority: 'priority', status: 'status',
  team: 'team', timeline: 'timeline',
};
const HIDDEN_KEY = 'nexus.richlist.hiddenCols';   // pre-profile, migrated on read
// Stable identities: a fresh [] each render would re-run every consumer's memo.
const EMPTY_LIST = [];
// The status-group key of finished work. Its collapse state is NOT part of the
// stored collapsed list - see RichListView.
const COMPLETED_KEY = 'completed';

// Type picker for "+ Column" - matches the export's AddColumnMenu grid exactly
// (grouped: Recommended / Basic / Planning-Status / Date). Nexus's backend only
// persists 4 kinds of value (text, number, date, select) plus checkbox added
// here - so every visual type below maps onto one of those five storage kinds;
// duplicates (e.g. "Dropdown list" appears twice) just map to the same one.
const TYPE_GROUPS = [
  { label: 'Recommended', types: [
    { key: 'text', label: 'Text/Number', icon: Hash, storage: 'text' },
    { key: 'select', label: 'Dropdown List', icon: List, storage: 'select' },
    { key: 'multiselect', label: 'Multi-Select', icon: ListChecks, storage: 'multiselect' },
    { key: 'people', label: 'People', icon: Users, storage: 'people' },
    { key: 'date', label: 'Date', icon: Calendar, storage: 'date' },
    { key: 'checkbox', label: 'Checkbox', icon: CheckSquare, storage: 'checkbox' },
  ] },
  { label: 'Basic', types: [
    { key: 'text2', label: 'Text/Number', icon: Hash, storage: 'text' },
    { key: 'autonumber', label: 'Auto-Number', icon: ListOrdered, storage: 'number' },
  ] },
  { label: 'Planning/Status', types: [
    { key: 'select2', label: 'Dropdown List', icon: List, storage: 'select' },
    { key: 'checkbox2', label: 'Checkbox', icon: CheckSquare, storage: 'checkbox' },
    { key: 'status', label: 'Status', icon: CircleDot, storage: 'select' },
    { key: 'progress', label: 'Progress', icon: BarChart3, storage: 'number' },
    { key: 'trends', label: 'Trends', icon: TrendingUp, storage: 'number' },
    { key: 'rating', label: 'Ratings', icon: Star, storage: 'number' },
  ] },
  { label: 'Date', types: [
    { key: 'date2', label: 'Date', icon: Calendar, storage: 'date' },
    { key: 'created_date', label: 'Created Date', icon: CalendarPlus, storage: 'date' },
    { key: 'modified_date', label: 'Modified Date', icon: CalendarClock, storage: 'date' },
    { key: 'duration', label: 'Duration', icon: Timer, storage: 'number' },
  ] },
  // Worked out from other fields, never typed in (Oct 22 2026) - opens the
  // formula editor instead of the name/options step.
  { label: 'Calculated', types: [
    { key: 'formula', label: 'Formula', icon: Sigma, storage: 'formula' },
  ] },
];
const FIELD_PALETTE = [NX.blue, NX.purple, NX.green, NX.teal, NX.amber, NX.red, NX.pink, NX.dim];
// Rows mounted per batch. Comfortably more than fills a tall screen, so the
// sentinel below the last row is normally already past the viewport.
const ROW_BATCH = 60;

// Renders its children into document.body, fixed-positioned against
// `anchorRef`'s current on-screen rect. The rich-list table scrolls both
// axes and clips/relocates any position:absolute content that tries to
// escape it (e.g. a dropdown near the table's right edge) - a portal sidesteps
// that entirely by positioning against real viewport coordinates instead of
// an ancestor that might clip or scroll.
const PANEL_MARGIN = 8;   // breathing room between a panel and the window edge

// Above the phone's Filter & Sort sheet (4000), where the Hide and + Column
// menus open from too: at 200 they opened behind it (01/01/2027). The layer
// every other Tasks menu has (components.jsx SelectMenu).
const PANEL_Z = 5000;

// See rootZoom in lib/utils: <html> carries a CSS zoom, so a rect measured in
// the outer space must be divided by it before being written as a CSS length.

function PortalDropdown({ anchorRef, panelRef, align = 'left', width, bare = false, children }) {
  const [pos, setPos] = useState(null);
  const touch = useTouchUi();
  useLayoutEffect(() => {
    const el = anchorRef.current;
    if (!el) return;
    // Clamp to the viewport on BOTH axes. Positioning purely from the anchor
    // put a panel half off-screen whenever its column sat near the right edge -
    // and since this grid scrolls horizontally, any column can end up there.
    // A long option list near the bottom ran under the window the same way.
    const place = () => {
      const z = rootZoom();
      const r = el.getBoundingClientRect();
      const panel = panelRef.current;
      // The panel's own rect is in the outer space too, so every term below
      // stays in one space; only the final write is converted back.
      const pr = panel?.getBoundingClientRect();
      const w = pr?.width || (width || 168) * z;
      const h = pr?.height || 0;
      const gap = 4 * z;
      // A touch screen: what can be seen, above the keyboard.
      const v = touch ? readVisualViewport() : null;
      const seenTop = v ? v.top : 0, seenBottom = v ? v.top + v.height - (v.clear || 0) : window.innerHeight;
      let left = align === 'right' ? r.right - w : r.left;
      left = Math.max(PANEL_MARGIN, Math.min(left, window.innerWidth - w - PANEL_MARGIN));
      let top = r.bottom + gap;
      if (h && top + h > seenBottom - PANEL_MARGIN) {
        // Flip above the anchor when there's room, else sit against the bottom.
        const above = r.top - gap - h;
        top = above >= seenTop + PANEL_MARGIN ? above : Math.max(seenTop + PANEL_MARGIN, seenBottom - h - PANEL_MARGIN);
      }
      // Back into the inner space, which is what a CSS length on this element means.
      // maxWidth is a CSS length on this element, so it belongs in the inner
      // space as well - `calc(100vw - …)` would be off by the same factor.
      setPos({ top: top / z, left: left / z, maxWidth: (window.innerWidth - PANEL_MARGIN * 2) / z,
        ...(v ? { maxHeight: (seenBottom - seenTop - PANEL_MARGIN * 2) / z, overflowY: 'auto' } : null) });
    };
    place();
    // The first pass runs before the portal exists, so the panel has no real
    // size yet - measure again once it's mounted and correct the placement.
    const id = requestAnimationFrame(place);
    // A fixed panel is frozen in viewport space while its anchor moves with the
    // grid, so any scroll after opening leaves the menu behind - visibly offset
    // from the cell it belongs to. Capture-phase catches the grid's own scroll,
    // not just the window's.
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    const vv = touch ? window.visualViewport : null;   // the keyboard resizes only this
    vv?.addEventListener('resize', place);
    vv?.addEventListener('scroll', place);
    return () => {
      cancelAnimationFrame(id);
      vv?.removeEventListener('resize', place);
      vv?.removeEventListener('scroll', place);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchorRef, panelRef, align, width, touch]);
  if (!pos) return null;
  return createPortal(
    <div ref={panelRef} onClick={(e) => e.stopPropagation()} style={{
      position: 'fixed', top: pos.top, left: pos.left, width, zIndex: PANEL_Z, maxWidth: pos.maxWidth, maxHeight: pos.maxHeight, overflowY: pos.overflowY,
      ...(bare ? {} : {
        background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10,
        boxShadow: '0 12px 32px rgba(0,0,0,0.16)',
      }),
    }}>
      {children}
    </div>,
    document.body,
  );
}

const dueColor = (iso, completed) => {
  if (!iso || completed) return NX.faint;
  const today = todayISO();
  if (iso < today) return NX.red;
  if (iso === today) return NX.ink;
  return NX.dim;
};

// A colored pill that opens an app-styled dropdown (matches the export's PillMenu).
// `variant` 'status' / 'priority' draws the shared soft status label or the
// priority signal (components/StatusLabel.jsx) - the monday.com-style solid
// cell fills were retired (Neil, Oct 14 2026).
// Exported for Manage > Data Quality, whose table is this one's (Oct 14 2026).
// `readOnly` (here and on the other cell editors below, 01/01/2027): a task
// this person may only view shows the value with nothing to press.
// `search`: a box over the list - words find a name, digits an option's
// entity number (entityCodes.js) - with Up / Down / Enter.
const SEARCH_FROM = 8;
export function PillSelect({ label, color, tint, icon, options, currentKey, onSelect, center, variant, search = false, hint, readOnly = false }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  const panelRef = useRef(null);
  const close = () => { setOpen(false); setQ(''); };
  useClickOutside([ref, panelRef], close, open);
  const typed = search && q.trim() !== '';
  const shown = typed ? searchOptions(options.filter((o) => o.key !== ''), q) : options;
  const nav = useListNav(shown, { open: open && search, query: q, onPick: (o) => { onSelect(o.key); close(); },
    startAt: shown.findIndex((o) => o.key === currentKey) });
  const face = variant === 'status' ? <StatusLabel className="nx-label-flat" label={label} color={color} />
    : variant === 'priority' ? <PrioritySignal priority={currentKey} />
    : <>{icon}<span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span></>;
  const faceStyle = variant ? {
    display: 'flex', alignItems: 'center', justifyContent: center ? 'center' : 'flex-start', gap: 4, minWidth: 0, width: '100%', padding: 0,
    background: 'none', border: 'none', fontFamily: FONT, color: NX.dim,
  } : {
    display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: '100%', padding: '2px 8px', borderRadius: 999,
    fontSize: 12, fontWeight: 600, background: tint, color, border: 'none',
  };
  if (readOnly) return <span title={hint} style={faceStyle}>{face}</span>;
  return (
    <div ref={ref} style={{ position: 'relative', display: 'flex', justifyContent: center ? 'center' : 'flex-start', minWidth: 0, maxWidth: '100%', ...(variant ? { width: '100%', alignSelf: 'stretch' } : {}) }}>
      <button title={hint} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} style={{ ...faceStyle, cursor: 'pointer' }}>
        {face}
        {/* A label is its own affordance; the hidden chevron's room would
            only truncate it in a narrow column. */}
        {!variant && <ChevronDown size={12} className="rl-chevron" style={{ flexShrink: 0 }} />}
      </button>
      {open && (
        <PortalDropdown anchorRef={ref} panelRef={panelRef} align={center ? 'left' : 'left'} width={search ? 300 : 168}>
          {search && (
            <input className="nx-inline-edit" autoFocus value={q} onChange={(e) => setQ(e.target.value)}
              placeholder={options.some((o) => o.code) ? 'Type a name or entity number' : 'Search'}
              {...nav.inputProps} onKeyDown={nav.onKeyDown}
              style={{ width: '100%', border: 'none', borderBottom: `1px solid ${NX.border}`, padding: '9px 12px', fontSize: 13, fontFamily: FONT, boxSizing: 'border-box', color: NX.ink }} />
          )}
          <div style={{ maxHeight: 256, overflowY: 'auto', padding: 4 }}>
            {typed && !shown.length && <div style={{ padding: '8px', fontSize: 13, color: NX.faint }}>No match for “{q.trim()}”.</div>}
            {shown.map((o, i) => (
              <button key={o.key} className="nx-menu-row" {...(search ? nav.optionProps(i) : null)} onClick={() => { onSelect(o.key); close(); }} style={{
                display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '6px 8px', borderRadius: 6, border: 'none',
                background: o.key === currentKey ? NX.hover : 'transparent', cursor: 'pointer', fontSize: 13, color: NX.ink, textAlign: 'left', fontFamily: FONT,
              }}>
                {variant === 'priority'
                  ? <PriorityMark priority={o.key} color={o.color} />
                  : <span style={{ width: 10, height: 10, borderRadius: '50%', background: o.color || NX.faint, flexShrink: 0, border: '1px solid rgba(0,0,0,0.05)' }} />}
                {o.code ? <span style={{ fontSize: 12, color: NX.faint, fontVariantNumeric: 'tabular-nums', minWidth: 44 }}>{o.code}</span> : null}
                <span style={{ flex: 1 }}>{o.label}</span>
                {o.key === currentKey && <Check size={13} style={{ color: NX.blueInk }} />}
              </button>
            ))}
          </div>
        </PortalDropdown>
      )}
    </div>
  );
}

function AssigneeCell({ value, people, onSelect, compact, readOnly = false }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  const panelRef = useRef(null);
  useClickOutside([ref, panelRef], () => { setOpen(false); setQ(''); }, open);
  const name = value ? (people.find((p) => p.email === value)?.name || emailToName(value)) : null;
  const pick = (em) => { onSelect(em); setOpen(false); setQ(''); };
  const filtered = matchPeople(people, q);
  // Up / Down / Enter (lib/listNav.js). "Unassigned" is reachable only while
  // nothing is typed, so a search that matches nobody never clears the cell.
  const typed = q.trim() !== '';
  const navItems = typed ? filtered : [null, ...filtered];
  const nav = useListNav(navItems, {
    open, query: q, onPick: (p) => pick(p ? p.email : null),
    startAt: navItems.findIndex((p) => (p ? p.email === value : !value)),
  });
  if (readOnly) return value ? <Avatar email={value} name={name} size={26} /> : <UnassignedAvatar size={26} />;
  return (
    <div ref={ref} style={{ position: 'relative', ...(compact ? { width: '100%' } : {}) }}>
      {/* The cell value itself is the dropdown trigger - clicking it opens the
          people list directly (no nested picker button inside the popover).
          compact = monday-style Person cell: just the avatar, centered. */}
      <button title={name || 'Unassigned'} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} style={{ display: 'flex', alignItems: 'center', justifyContent: compact ? 'center' : 'flex-start', gap: 6, width: '100%', border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left', padding: 0 }}>
        {value ? <Avatar email={value} name={name} size={compact ? 26 : 22} />
          : compact ? <UnassignedAvatar size={26} /> : null}
        {!compact && <span style={{ fontSize: 13, color: value ? NX.dim : NX.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name || 'Unassigned'}</span>}
      </button>
      {open && (
        <PortalDropdown anchorRef={ref} panelRef={panelRef} width={240}>
          <div className="nx-scroll" style={{ maxHeight: 280, overflowY: 'auto' }}>
            <input className="nx-inline-edit" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people…"
              {...nav.inputProps} onKeyDown={nav.onKeyDown}
              style={{ width: '100%', border: 'none', borderBottom: `1px solid ${NX.border}`, padding: '9px 12px', fontSize: 13, fontFamily: FONT, boxSizing: 'border-box', color: NX.ink }} />
            <div className="nx-menu-row" {...(typed ? null : nav.optionProps(0))} onClick={() => pick(null)} style={{ padding: '8px 12px', fontSize: 13, color: NX.dim, cursor: 'pointer' }}>Unassigned</div>
            {filtered.map((p, i) => (
              <div key={p.email} className="nx-menu-row" {...nav.optionProps(typed ? i : i + 1)} onClick={() => pick(p.email)} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink }}>
                <Avatar email={p.email} name={p.name} size={22} card={false} />
                <span style={{ flex: 1 }}>{p.name}</span>
                {p.external && <ExternalTag />}
                {p.email === value && <Check size={14} style={{ color: NX.blueInk }} />}
              </div>
            ))}
          </div>
        </PortalDropdown>
      )}
    </div>
  );
}

// The Projects cell's option list. Archived projects are not offered - filing
// live work into an archive is the confusion archiving exists to prevent - but
// one a task already sits in stays in the list, or its own cell would read
// "No project" and quietly lose the link on the next pick.
export function taskProjectOptions(projects) {
  return [{ id: '', label: 'No project' },
    ...(projects || []).filter((p) => !p.archived).slice()
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base', numeric: true }))
      .map((p) => ({ id: p.id, label: p.name }))];
}

function projOptsFor(options, projectId, store) {
  if (!projectId || options.some((o) => o.id === projectId)) return options;
  return [...options, { id: projectId, label: `${store.projectName(projectId) || projectId} (archived)` }];
}

// A typed cell (12/16/2026): a text or number column, Time, Actual. What is
// being typed is the box's own until the person leaves it or presses Enter,
// and is saved once then. Saving on every key sent one save per character,
// and each answer put the row back as the server had it at that moment - so
// the answer to "a", landing after "b" was typed, reset the box to "a".
// Escape puts the saved value back. A box taken off the screen mid-typing (a
// filter, the row moving to another group) saves what it holds.
function TypedCell({ value, onCommit, ...rest }) {
  const [draft, setDraft] = useState(null);   // null = nothing typed
  const saved = value ?? '';
  // The latest of the three, for the save on the way out (below).
  const live = useRef({ draft: null, saved, onCommit });
  useEffect(() => { live.current = { draft, saved, onCommit }; });
  const save = () => {
    const c = live.current;
    if (c.draft === null) return;
    live.current = { ...c, draft: null };   // Enter then blur saves once
    if (String(c.draft) !== String(c.saved)) c.onCommit(c.draft);
  };
  const commit = () => { save(); setDraft(null); };
  // `save` reads only the ref, so the first one is as good as the last.
  useEffect(() => save, []);   // on the way out
  return (
    <input {...rest} value={draft ?? saved}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { commit(); e.currentTarget.blur(); }
        else if (e.key === 'Escape') setDraft(null);
      }} />
  );
}

function TaskRow({ t, cols, customFields = [], store, people, selected, toggleSel, onPick, onOpen, onMove = null, groupColor, onDragStartRow, onDragEndRow, onRowDragOver, onRowDrop, onRowDragLeave, dropEdge = null, band = false, personWidth = 120, projectOptions = [], formula = null, editable = true }) {
  // Only a person-scoped list hands a subtask to this row; then its parent and
  // its parent's project are what the title/project cells show.
  const parent = t.parentTaskId ? rootParent(t, store.taskById) : null;
  const parentProjectId = parent ? effectiveProjectId(t, store.taskById) : '';
  // monday-style spreadsheet cells: every cell carries a right border, rows are
  // a compact ~36px; status and priority are soft labels (Oct 14 2026).
  const cellPad = { minWidth: 0, display: 'flex', alignItems: 'center', minHeight: 36, padding: '2px 8px', borderRight: `1px solid ${NX.border2}`, boxSizing: 'border-box' };
  const editCell = { ...cellPad };
  // A task this person may only view (`editable` false): every cell is its
  // value, and a click anywhere on the row opens the task.
  const stop = editable ? (e) => e.stopPropagation() : undefined;
  const pm = PRIORITY_META[t.priority] || { label: t.priority, color: NX.dim, tint: NX.border2 };
  const sm = store.statusMeta[t.status] || { label: t.status, color: NX.dim, tint: NX.border2 };
  const team = t.teamId ? store.teamById(t.teamId) : null;
  const estH = t.estimateHours ? Math.floor(t.estimateHours) : '';
  const estM = t.estimateHours && t.estimateHours % 1 ? Math.round((t.estimateHours % 1) * 60) : '';
  const setEst = (h, m) => store.updateTask(t.id, { estimateHours: (h || m) ? (Number(h || 0) + Number(m || 0) / 60) : null });
  const assignees = taskAssignees(t);
  // A collaborator who is also assigned is shown once, as an assignee -
  // the same person twice in one stack reads as two people.
  const followers = (t.followerIds || []).filter((f) => f && !assignees.includes(f));
  // One ordered roster - primary assignee, the rest of the assignees, then
  // followers - sliced to whatever the Person column's width can actually show.
  // The primary slot is always there, even with nobody in it: unassigned used
  // to render an empty cell (or just the follower stack), which read as a
  // column that had failed to load rather than as "nobody yet" - and there was
  // nothing to click to fix it (Sagar, Sept 2 2026). Empty email = the dashed
  // placeholder, which is also the picker's trigger.
  const roster = [
    { kind: 'assignee', email: assignees[0] || '', primary: true },
    ...assignees.slice(1).map((email) => ({ kind: 'assignee', email })),
    ...followers.map((email) => ({ kind: 'follower', email })),
  ];
  const staff = useMemo(() => people.filter((p) => !p.external), [people]);   // a custom People field stays staff only
  const fit = peopleStackLayout(personWidth, roster.length);
  const people_ = { ...fit, shown: roster.slice(0, fit.shown), rest: roster.slice(fit.shown) };
  // Zebra band on alternate rows - with this many columns the eye needs
  // something to ride from the title out to the last cell. Selection and hover
  // both win over it, so they restore to the row's own band, not to transparent.
  const rowBg = selected ? 'rgba(37,99,235,0.10)' : band ? NX.zebra : 'transparent';
  // Conditional row color (Oct 22 2026): an accent bar and a faint tint over
  // the band; selection and hover still win (style.css .nx-rc).
  const rc = useRowColor(t.id);
  const rcAttrs = rowColorAttrs(rc);
      // Cells are keyed and rendered in the HEADER's order, not in source
      // order - once columns can be dragged, a row that renders them in a fixed
      // sequence puts every value under the wrong heading. `cols` is already
      // filtered to the visible ones and arranged by the user, so `show()` is
      // no longer needed to gate them here.
      const cells = {
        // checkbox
        checkbox: (
        <div style={{ ...cellPad, justifyContent: 'center', padding: '2px 4px' }}>
          {editable && <button onClick={(e) => { e.stopPropagation(); onPick(t.id, e); }} role="checkbox" aria-checked={selected} aria-label={`Select ${t.title}`} style={{ width: 16, height: 16, borderRadius: 3, border: `1.5px solid ${selected ? NX.primary : NX.border}`, background: selected ? NX.primary : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', padding: 0, flexShrink: 0 }}>
            {selected && <Check size={11} strokeWidth={3} color="#fff" />}
          </button>}
        </div>
        ),
        // task - the complete toggle rides inline, first in the cell, same as
        // My Tasks (MyTasksView.jsx's TaskRow) rather than its own Actions
        // column.
        task: (
        <div style={{ ...cellPad, gap: 6 }}>
          {editable ? (
            <button title={isMissed(t) ? MISSED_TITLE : 'Complete'} onClick={(e) => { e.stopPropagation(); store.toggleComplete(t); }}
              style={{ ...btn('ghost'), padding: 0, flexShrink: 0, color: isMissed(t) ? NX.faint : t.completed ? NX.green : NX.faint }}>
              {isMissed(t) ? <XCircle size={15} /> : t.completed ? <CheckCircle2 size={15} /> : <Circle size={15} />}
            </button>
          ) : (isMissed(t) || t.completed) && (
            <span title={isMissed(t) ? 'Missed' : 'Completed'} style={{ display: 'inline-flex', flexShrink: 0, color: isMissed(t) ? NX.faint : NX.green }}>
              {isMissed(t) ? <XCircle size={15} /> : <CheckCircle2 size={15} />}
            </span>
          )}
          {t.isMilestone && <Diamond size={12} style={{ color: NX.purpleInk, flexShrink: 0 }} />}
          <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: t.completed ? NX.faint : NX.ink, textDecoration: t.completed ? 'line-through' : 'none', ...boldTitleStyle(rc, t.completed) }}><TaskTitle task={t} /></span>
          {rc && <span style={srOnly}>, colored {rc.name}</span>}
          {t.checklistTotal > 0 && (
            <span title={`Checklist ${t.checklistDone || 0} of ${t.checklistTotal} done`} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, fontWeight: 600, flexShrink: 0, color: t.checklistDone === t.checklistTotal ? NX.green : NX.faint }}>
              <ListChecks size={12} />{t.checklistDone || 0}/{t.checklistTotal}
            </span>
          )}
          {/* Labels (Oct 22 2026): the first two as pills, "+N" for the rest,
              every name in the tooltip. */}
          <LabelStrip tags={t.tags} max={2} />
          {/* A subtask only appears as its own row in a person-scoped list (My
              Tasks mode / assignee filter). Say whose subtask it is, and let the
              parent open on click - otherwise it reads as a stray task. */}
          {parent && (
            <span title={`Subtask of "${parent.title}"`} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 12, color: NX.faint, minWidth: 0, flexShrink: 1 }}>
              <CornerDownRight size={11} style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{parent.title}</span>
            </span>
          )}
          {/* Icon + count, present only when there's something to show. Shared
              with My Tasks (components.jsx) so a task cannot look emptier on one
              screen than the other - a plain indicator rather than buttons
              that opened the drawer/file-picker regardless of whether the
              task had anything to show. */}
          <TaskCountBadges t={t} store={store} />
          <RowMenu t={t} onOpen={onOpen} onMove={onMove} />
        </div>
        ),
        // assignee - monday Person cell: avatar + follower stack, spread to
        // whatever room the Person column has been given.
        assignee: (
        <div className="rl-cell" style={editCell} onClick={stop}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%' }}>
            {people_.shown.map((pn, i) => {
              // Faces in the stack overlap; the dashed "nobody yet" chip is not
              // one of them, so whatever follows it starts clear of it instead
              // of sliding halfway over it.
              const ml = i === 0 ? 0 : (i === 1 && !assignees.length ? 3 : people_.step - AVATAR);
              // Assignees sit above followers, and the primary above everyone,
              // so the stack still reads top-down as "who owns this".
              const z = people_.shown.length - i + 1;
              if (pn.primary) {
                return (
                  /* The dropdown re-points the PRIMARY assignee and keeps the
                     others - inline reassign should not silently drop the people
                     sharing the task. Adding or removing the rest is done in the
                     drawer, where there is room for a real multi-picker. */
                  <span key="primary" style={{ display: 'inline-flex', borderRadius: '50%', boxShadow: `0 0 0 2px ${NX.surface}`, zIndex: z }}>
                    <AssigneeCell compact readOnly={!editable} value={assignees[0] || null} people={people}
                      onSelect={(em) => {
                        const rest = assignees.slice(1).filter((x) => x !== em);
                        store.updateTask(t.id, { assigneeIds: em ? [em, ...rest] : rest });
                      }} />
                  </span>
                );
              }
              return (
                <span key={`${pn.kind}-${pn.email}`}
                  title={pn.kind === 'assignee' ? `Also assigned: ${pn.email}` : `Follower: ${pn.email}`}
                  style={{ display: 'inline-flex', marginLeft: ml, borderRadius: '50%', boxShadow: `0 0 0 2px ${NX.surface}`, zIndex: z, opacity: pn.kind === 'follower' ? 0.85 : 1 }}>
                  <Avatar email={pn.email} size={AVATAR} />
                </span>
              );
            })}
            {people_.hidden > 0 && (
              <span title={people_.rest.map((pn) => pn.email).join(', ')}
                style={{ marginLeft: people_.step - AVATAR, zIndex: 1, width: AVATAR, height: AVATAR, borderRadius: '50%', background: NX.border2, color: NX.dim, fontSize: 11, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxShadow: `0 0 0 2px ${NX.surface}` }}>
                +{people_.hidden}
              </span>
            )}
          </div>
        </div>
        ),
        // project
        project: (
        <div className="rl-cell" style={editCell} onClick={stop}>
          {/* Nothing here is built per row: the option list is memoized once for
              the whole table and handed down, and SearchSelect renders its menu
              only while open. The old cell emitted one <option> per project PER
              ROW - rows x projects DOM nodes before a single click, which is
              what pinned the main thread on a full task list. */}
          {parent ? (
            <span title="A subtask lives in its parent's project" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 13, color: parentProjectId ? NX.dim : NX.faint }}>
              {!parentProjectId && <EmptyMark icon={FolderOpen} size={20} />}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{parentProjectId ? store.projectName(parentProjectId) : 'No project'}</span>
            </span>
          ) : !editable ? (
            <span style={{ fontSize: 13, color: t.projectId ? NX.dim : NX.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.projectId ? store.projectName(t.projectId) : 'No project'}</span>
          ) : (
          <SearchSelect value={t.projectId || ''} placeholder="No project" searchPlaceholder="Search projects…"
            emptyText="No projects yet." menuMinWidth={240}
            options={projOptsFor(projectOptions, t.projectId, store)}
            lead={t.projectId ? null : <EmptyMark icon={FolderOpen} size={20} />}
            buttonStyle={{ border: 'none', borderRadius: 6, padding: 0, fontSize: 13, color: t.projectId ? NX.dim : NX.faint, background: 'transparent', fontFamily: FONT, width: '100%', height: 'auto', minHeight: 0, cursor: 'pointer', fontWeight: 400 }}
            onPick={(id) => store.updateTask(t.id, { projectId: id || null })} />
          )}
        </div>
        ),
        // due
        due: (
        <div className="rl-cell" style={{ ...editCell, gap: 4, justifyContent: 'center' }} onClick={stop}>
          {/* Repeat rides in the calendar, as on the task itself (Oct 14 2026). */}
          {!editable ? <span style={{ fontSize: 12, color: onTint(dueColor(t.dueOn, t.completed), rc) }}>{t.dueOn ? dueWords(t.dueOn) : '-'}</span>
          : <DateField value={t.dueOn || ''} onChange={(v) => store.updateTask(t.id, { dueOn: v })} noPast quick color={onTint(dueColor(t.dueOn, t.completed), rc)} title="Due Date" compact relative style={{ fontSize: 12, fontWeight: t.dueOn && t.dueOn <= todayISO() && !t.completed ? 600 : 400 }}
            repeat={repeatOption({
              value: t.recurrence, seedDate: t.dueOn, subtask: !!t.parentTaskId,
              mainRule: t.parentTaskId ? store.taskById?.[t.parentTaskId]?.recurrence || null : null,
              onChange: (r) => store.updateTask(t.id, recurrencePatch(t, r)),
            })} />}
          <DueBadge task={t} nameOf={store.nameOf} compact />
        </div>
        ),
        // estimate
        estimate: (
        <div className="rl-cell" style={{ ...editCell, gap: 2 }} onClick={stop}>
          {!editable ? <span style={{ fontSize: 12, color: NX.dim }}>{t.estimateHours ? formatHoursWords(t.estimateHours, { compact: true }) : '-'}</span> : <>
          <TypedCell type="number" className="rl-num nx-inline-edit" min={0} value={estH} placeholder="hrs" onCommit={(v) => setEst(v, estM)} style={{ width: 30, textAlign: 'right', border: 'none', fontSize: 12, color: NX.dim, fontFamily: FONT }} />
          <span style={{ color: NX.faint, fontSize: 12 }}>:</span>
          <TypedCell type="number" className="rl-num nx-inline-edit" min={0} max={59} step={5} value={estM} placeholder="min" onCommit={(v) => setEst(estH, v)} style={{ width: 30, textAlign: 'left', border: 'none', fontSize: 12, color: NX.dim, fontFamily: FONT }} />
          </>}
        </div>
        ),
        // actual
        actual: (
        <div className="rl-cell" style={{ ...editCell, gap: 3 }} onClick={stop}>
          <TypedCell type="number" className="rl-num nx-inline-edit" min={0} value={t.actualHours ?? ''} placeholder="0"
            readOnly={!editable || t.timeEntryCount > 0} title={t.timeEntryCount > 0 ? `From ${t.timeEntryCount} time ${t.timeEntryCount === 1 ? 'entry' : 'entries'} - edit them in the task` : undefined}
            onCommit={(v) => { if (!editable || t.timeEntryCount > 0) return; store.updateTask(t.id, { actualHours: v === '' ? null : Number(v) }); }}
            style={{ width: 34, textAlign: 'right', border: 'none', fontSize: 12, color: NX.dim, fontFamily: FONT, cursor: !editable || t.timeEntryCount > 0 ? 'default' : 'text' }} />
          <span style={{ color: NX.faint, fontSize: 12 }}>h</span>
        </div>
        ),
        // priority - the shared priority signal (Oct 14 2026)
        priority: (
        <div className="rl-cell" style={editCell} onClick={stop}>
          <PillSelect variant="priority" center readOnly={!editable} label={pm.label} color={pm.color} tint={pm.tint} currentKey={t.priority}
            options={PRIORITY_ORDER.map((p) => ({ key: p, label: PRIORITY_META[p].label, color: PRIORITY_META[p].color }))}
            onSelect={(k) => store.updateTask(t.id, { priority: k })} />
        </div>
        ),
        // status - the shared soft status label (Oct 14 2026)
        status: (
        <div className="rl-cell" style={editCell} onClick={stop}>
          <PillSelect variant="status" center readOnly={!editable} label={sm.label} color={sm.color} tint={sm.tint} currentKey={t.status}
            // This row's OWN project, not the view's - the list is cross-project in My Tasks.
            options={(store.statusOrderFor ? store.statusOrderFor(t.projectId) : store.statusOrder).map((s) => ({ key: s, label: store.statusMeta[s]?.label || s, color: store.statusMeta[s]?.color }))}
            onSelect={(k) => store.setStatus(t.id, k)} />
        </div>
        ),
        // team - scoped to this task's own project, since a team lives inside one project
        team: (
        <div className="rl-cell" style={editCell} onClick={stop}>
          <PillSelect center readOnly={!editable}
            label={team ? team.name : '-'} color={team ? team.color : NX.faint} tint={team ? `${team.color}1a` : 'transparent'}
            icon={team ? <span style={{ width: 8, height: 8, borderRadius: '50%', background: team.color, flexShrink: 0 }} /> : null}
            currentKey={t.teamId || ''}
            options={[{ key: '', label: 'No team', color: NX.faint }, ...store.teams.filter((tm) => teamInProject(tm, t.projectId)).map((tm) => ({ key: tm.id, label: tm.name, color: tm.color }))]}
            onSelect={(k) => store.updateTask(t.id, { teamId: k || null })} />
        </div>
        ),
        // timeline - monday date-range pill in the group's color
        timeline: (
        <div className="rl-cell" style={editCell} onClick={stop}>
          <TimelineCell t={t} readOnly={!editable} color={groupColor || NX.blue} onChange={(patch) => store.updateTask(t.id, patch)} />
        </div>
        ),
      };
  // A column key that is not a built-in one is a custom field (they are columns
  // too, so they order and resize like the rest).
  const cfCell = (key) => {
    const f = customFields.find((x) => x.id === key);
    if (!f) return null;
    // A formula is worked out, never typed (Oct 22 2026): read-only, and a
    // click on it opens the task like any other read-only cell.
    if (f.type === 'formula') {
      return (
        <div className="rl-cell" style={{ ...editCell, justifyContent: 'center' }}>
          <FormulaValue task={t} field={f} engine={formula} />
        </div>
      );
    }
    return (
      <div className="rl-cell" style={{ ...editCell, justifyContent: 'center' }} onClick={stop}>
        <FieldCell field={f} value={(t.customFieldValues || {})[f.id]} people={staff} readOnly={!editable}
          onChange={(v) => store.updateTask(t.id, { customFieldValues: { ...(t.customFieldValues || {}), [f.id]: v } })} />
      </div>
    );
  };
  return (
    <div onClick={(e) => {
      // Ctrl/cmd or shift means "pick rows", not "open this one" - the same
      // split Excel and every file manager make. A bare click still opens.
      if (e.shiftKey || e.ctrlKey || e.metaKey) { e.preventDefault(); onPick(t.id, e); return; }
      onOpen(t.id);
    }}
      // Capture, so a modified click picks the row from ANY cell (Sagar, Oct
      // 13 2026: Ctrl+click did nothing). Every editable cell - Person, Due
      // Date, Priority, a custom field - stops its own click to open its
      // editor, so the row's handler above only ever heard clicks on the
      // title. A click inside one of those cells' portaled menus is not on
      // the row (DOM check), and the checkbox picks for itself.
      onClickCapture={(e) => {
        if (!(e.shiftKey || e.ctrlKey || e.metaKey)) return;
        if (!e.currentTarget.contains(e.target) || e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
        e.stopPropagation(); e.preventDefault();
        onPick(t.id, e);
      }}
      // A Mac turns Ctrl+click into a right-click: no click event comes at
      // all, only contextmenu. Treat it as the Ctrl+click it was meant as.
      onContextMenu={(e) => {
        if (!e.ctrlKey || !e.currentTarget.contains(e.target)) return;
        e.preventDefault();
        onPick(t.id, e);
      }}
      data-task-row data-row-id={t.id} data-flip={t.id} draggable={editable} className={`nx-row-hover${rcAttrs.className ? ` ${rcAttrs.className}` : ''}`} data-selected={selected ? 'true' : undefined} data-row-color={rc?.id}
      onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; onDragStartRow?.(t.id); }}
      onDragEnd={() => onDragEndRow?.()}
      onDragOver={onRowDragOver} onDrop={onRowDrop} onDragLeave={onRowDragLeave}
      style={{
        position: 'relative', borderBottom: `1px solid ${NX.border2}`, background: rowBg, cursor: 'pointer', ...rcAttrs.style,
        // Manual-reorder drop indicator: a colored line on whichever edge the
        // cursor is over, so dropping "reads" as inserting there rather than
        // replacing the row.
        boxShadow: dropEdge === 'above' ? `inset 0 2px 0 ${groupColor}`
          : dropEdge === 'below' ? `inset 0 -2px 0 ${groupColor}` : 'none',
      }}>
      <ChangeFlash value={`${t.status}:${!!t.completed}`} color={sm.color} isFresh={() => changedRecently(t.id)} />
      <div style={{ display: 'grid', gridTemplateColumns: 'var(--nx-grid)', alignItems: 'stretch', fontSize: 13 }}>
        {cols.map((c) => <Fragment key={c.key}>{cells[c.key] ?? cfCell(c.key)}</Fragment>)}
        <div />
      </div>
    </div>
  );
}

// "+ Column" - creates a new custom field. Two steps, matching the export's
// AddColumnMenu: pick a type from the grouped grid, then name/configure it.
// New fields show up as columns immediately since every configured custom
// field is rendered as one (see RichListView below).
// The icon a stored field kind wears in the Existing Fields list - the same
// icons the type grid uses, keyed by what the field IS rather than by the
// visual type it was created as (that is not stored).
const STORAGE_ICON = { text: Hash, number: Hash, select: List, multiselect: ListChecks, people: Users, date: Calendar, checkbox: CheckSquare, formula: Sigma };

// The workspace's custom fields that COULD be added to this project's list but
// are not on it: task fields scoped to other projects. Fields scoped to no
// project are already on every list, so they never qualify.
export function addableFields(allFields, projectId) {
  if (!projectId) return [];
  return (allFields || [])
    .filter((f) => (f.appliesTo || ['task']).includes('task'))
    .filter((f) => { const ids = (f.projectIds || []).filter(Boolean); return ids.length > 0 && !ids.includes(projectId); })
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'en', { sensitivity: 'base' }));
}

function AddFieldMenu({ createCustomField, allCustomFields, updateCustomField, lockedProjectId, store = null, previewTasks = EMPTY_LIST }) {
  const [open, setOpen] = useState(false);
  // Formula is not a name-and-options field: it opens its own editor popup.
  const [formulaOpen, setFormulaOpen] = useState(false);
  const [step, setStep] = useState('pick'); // 'pick' | 'config' | 'existing'
  // Existing Fields: a field defined for another project can be put on this
  // one from here (Neil, Oct 12 2026) instead of a trip to Manage > Custom
  // Fields. It is its own STEP, not a list in the pick panel - a workspace
  // with forty fields would have pushed the type grid off the bottom - so the
  // pick panel carries one row that opens it, and only when there is
  // something to add.
  const [fieldQuery, setFieldQuery] = useState('');
  // The field being added, and why the last add failed. The menu waits for
  // the save: closing at once made a refused or dropped save look like it
  // worked, with no column and nothing said.
  const [adding, setAdding] = useState('');
  const [addError, setAddError] = useState('');
  const addable = useMemo(() => addableFields(allCustomFields, lockedProjectId), [allCustomFields, lockedProjectId]);
  const fq = fieldQuery.trim().toLowerCase();
  const addableShown = fq ? addable.filter((f) => `${f.name} ${f.description || ''}`.toLowerCase().includes(fq)) : addable;
  const [picked, setPicked] = useState(null); // the TYPE_GROUPS entry chosen
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [options, setOptions] = useState(['']);
  const ref = useRef(null);
  const panelRef = useRef(null);
  const close = () => setOpen(false);
  useClickOutside([ref, panelRef], close, open);

  const reset = () => { setStep('pick'); setPicked(null); setName(''); setDescription(''); setOptions(['']); setFieldQuery(''); setAdding(''); setAddError(''); };
  const addExisting = async (f) => {
    if (!updateCustomField || adding) return;
    const ids = (f.projectIds || []).filter(Boolean);
    setAdding(f.id); setAddError('');
    try {
      await updateCustomField(f.id, { projectIds: [...ids, lockedProjectId], base_project_ids: ids });
      reset(); close();
    } catch (e) {
      setAdding('');
      setAddError(e?.status === 403
        ? `You can't add ${f.name} to this project.`
        : `${f.name} could not be added. Try again.`);
    }
  };
  const pickType = (t) => {
    if (t.storage === 'formula') { reset(); close(); setFormulaOpen(true); return; }
    setPicked(t); setName(t.label); setStep('config');
  };
  // Waits for the save and throws on a refusal, so the popup can say why
  // (the server re-checks the formula).
  const createFormula = (d) => createCustomField({ ...d, ...(lockedProjectId ? { projectIds: [lockedProjectId] } : {}) });
  const create = () => {
    if (!picked || !name.trim() || fieldNameProblem(name)) return;
    const needsOptions = picked.storage === 'select' || picked.storage === 'multiselect';
    const opts = needsOptions ? options.map((o) => o.trim()).filter(Boolean) : [];
    // Made from a project's list, the field belongs to that project - which is
    // also all the server lets anyone below manager create (task_config.py).
    createCustomField({ name: name.trim(), description: description.trim(), type: picked.storage, options: opts,
      ...(lockedProjectId ? { projectIds: [lockedProjectId] } : {}) }).catch(() => {});
    reset(); close();
  };

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button onClick={(e) => { e.stopPropagation(); if (!open) reset(); setOpen((o) => !o); }} style={{ ...btn('ghost'), padding: '4px 8px', gap: 5, border: `1px dashed ${NX.border}`, color: NX.dim, fontSize: 12, fontWeight: 600 }}>
        <Plus size={13} />Column
      </button>
      {open && (
        <PortalDropdown anchorRef={ref} panelRef={panelRef} align="right" width={288}>
        <div style={{ maxHeight: '70vh', overflowY: 'auto', padding: 12 }}>
          {step === 'pick' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {addable.length > 0 && (
                <button onClick={() => setStep('existing')} title="Put a field another project already uses on this list" style={{
                  display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderRadius: 8, cursor: 'pointer', fontFamily: FONT,
                  border: `1px solid ${NX.border}`, background: NX.surface2, fontSize: 13, color: NX.ink, textAlign: 'left', width: '100%',
                }}>
                  <Search size={14} style={{ color: NX.dim, flexShrink: 0 }} />
                  <span style={{ flex: 1, fontWeight: 600 }}>Existing Fields</span>
                  <span style={{ fontSize: 12, color: NX.faint, fontWeight: 500 }}>{addable.length}</span>
                  <ChevronRight size={14} style={{ color: NX.faint, flexShrink: 0 }} />
                </button>
              )}
              {TYPE_GROUPS.map((g) => (
                <div key={g.label}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: NX.faint, marginBottom: 6 }}>{g.label}</div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
                    {g.types.map((t) => (
                      <button key={t.key} onClick={() => pickType(t)} style={{
                        display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 8, border: 'none',
                        background: 'transparent', cursor: 'pointer', fontSize: 13, color: NX.ink, textAlign: 'left', fontFamily: FONT,
                      }}
                        onMouseEnter={(e) => { e.currentTarget.style.background = NX.hover; }} onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}>
                        <t.icon size={15} style={{ color: NX.dim, flexShrink: 0 }} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : step === 'existing' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button onClick={() => setStep('pick')} style={{ ...btn('ghost'), padding: 0, fontSize: 12, fontWeight: 600, color: NX.dim, justifyContent: 'flex-start' }}>
                <ArrowLeft size={13} />Existing Fields
              </button>
              {/* A search box only once there are enough rows to need one. */}
              {addable.length > 6 && (
                <input autoFocus value={fieldQuery} onChange={(e) => setFieldQuery(e.target.value)} placeholder="Search fields…"
                  style={{ ...inputStyle, fontSize: 13, padding: '6px 8px' }} />
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {addError && (
                  <div role="alert" style={{ padding: '6px 8px', marginBottom: 4, borderRadius: 8, fontSize: 13, color: NX.redInk, background: 'rgba(220,38,38,0.08)' }}>{addError}</div>
                )}
                {addableShown.map((f) => {
                  const Icon = STORAGE_ICON[f.type] || Hash;
                  const n = (f.projectIds || []).filter(Boolean).length;
                  const busy = adding === f.id;
                  return (
                    <button key={f.id} onClick={() => addExisting(f)} title={f.description || f.name} disabled={!!adding} aria-busy={busy || undefined} style={{
                      display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 8, border: 'none',
                      background: 'transparent', cursor: adding ? 'default' : 'pointer', fontSize: 13, color: NX.ink, textAlign: 'left', fontFamily: FONT, width: '100%',
                      opacity: adding && !busy ? 0.5 : 1,
                    }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = NX.hover; }} onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}>
                      <Icon size={15} style={{ color: NX.dim, flexShrink: 0 }} />
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                      <span style={{ fontSize: 11, color: NX.faint, flexShrink: 0 }}>{busy ? 'Adding…' : `${n} project${n !== 1 ? 's' : ''}`}</span>
                    </button>
                  );
                })}
                {addableShown.length === 0 && (
                  <div style={{ padding: '8px 8px', fontSize: 13, color: NX.faint }}>No fields match “{fieldQuery.trim()}”.</div>
                )}
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button onClick={() => setStep('pick')} style={{ ...btn('ghost'), padding: 0, fontSize: 12, fontWeight: 600, color: NX.dim, justifyContent: 'flex-start' }}>
                <ArrowLeft size={13} />{picked?.label}
              </button>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: NX.dim, marginBottom: 4 }}>Column name</label>
                <input autoFocus value={name} onChange={(e) => setName(e.target.value)}
                  style={{ ...inputStyle, fontSize: 13, padding: '6px 8px' }} onKeyDown={(e) => e.key === 'Enter' && create()} />
                {fieldNameProblem(name) && <div role="alert" style={{ marginTop: 4, fontSize: 12, color: NX.redInk }}>{fieldNameProblem(name)}</div>}
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: NX.dim, marginBottom: 4 }}>Column description (optional)</label>
                <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2}
                  style={{ ...inputStyle, fontSize: 13, padding: '6px 8px', resize: 'none' }} />
              </div>
              {(picked?.storage === 'select' || picked?.storage === 'multiselect') && (
                <div>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: NX.dim, marginBottom: 4 }}>
                    {picked.key === 'status' ? 'Status' : 'Dropdown list'} values
                  </label>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {options.map((o, i) => (
                      <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ width: 12, height: 12, borderRadius: 4, background: FIELD_PALETTE[i % FIELD_PALETTE.length], flexShrink: 0 }} />
                        <input value={o} onChange={(e) => setOptions((arr) => arr.map((x, j) => (j === i ? e.target.value : x)))}
                          placeholder="Enter value" style={{ ...inputStyle, fontSize: 13, padding: '5px 7px' }} />
                      </div>
                    ))}
                  </div>
                  <button onClick={() => setOptions((arr) => [...arr, ''])} style={{ ...btn('ghost'), fontSize: 12, padding: '4px 6px', marginTop: 4 }}><Plus size={11} />Add Value</button>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 2 }}>
                <button onClick={close} style={{ ...btn('ghost'), fontSize: 13, padding: '5px 10px' }}>Cancel</button>
                <button onClick={create} disabled={!name.trim() || !!fieldNameProblem(name)} style={{ ...btn('primary'), fontSize: 13, padding: '5px 12px', opacity: name.trim() && !fieldNameProblem(name) ? 1 : 0.5 }}>Add Column</button>
              </div>
            </div>
          )}
        </div>
        </PortalDropdown>
      )}
      {formulaOpen && (
        <FormulaFieldModal store={store} lockedProjectId={lockedProjectId} previewTasks={previewTasks}
          onClose={() => setFormulaOpen(false)} onSave={createFormula} />
      )}
    </div>
  );
}

// A multiselect cell: the chosen options as chips, with a popover to toggle
// them. Deliberately not PillSelect - that one closes on pick, which is wrong
// when the whole point is choosing several.
// Serves both the multiselect and the people cell. Goes through PortalDropdown
// like every other menu here - an absolutely-positioned panel gets clipped by
// the grid, which scrolls on both axes. `email` on an option renders an avatar.
function MultiPillSelect({ options, picked, onToggle, placeholder = '-', readOnly = false }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const panelRef = useRef(null);
  useClickOutside([ref, panelRef], () => setOpen(false), open);
  const chosen = options.filter((o) => picked.includes(o.key));
  const face = {
    width: '100%', border: 'none', background: 'transparent', fontFamily: FONT,
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4, flexWrap: 'wrap', padding: '2px 0', minHeight: 22,
  };
  const Face = readOnly ? 'span' : 'button';
  return (
    <div ref={ref} style={{ width: '100%' }}>
      <Face onClick={readOnly ? undefined : (e) => { e.stopPropagation(); setOpen((o) => !o); }} style={{ ...face, cursor: readOnly ? 'inherit' : 'pointer' }}>
        {chosen.length === 0 && <span style={{ fontSize: 13, color: NX.faint }}>{placeholder}</span>}
        {chosen.map((o) => (
          <span key={o.key} style={{
            display: 'inline-flex', alignItems: 'center', gap: 4,
            fontSize: 12, fontWeight: 600, color: o.color, background: `${o.color}1a`,
            border: `1px solid ${o.color}55`, borderRadius: 20,
            padding: o.email ? '1px 8px 1px 2px' : '1px 8px', whiteSpace: 'nowrap',
          }}>
            {o.email && <Avatar email={o.email} name={o.label} size={16} card={false} />}
            {o.label}
          </span>
        ))}
      </Face>
      {open && (
        <PortalDropdown anchorRef={ref} panelRef={panelRef} width={208}>
          <div className="nx-scroll" style={{ maxHeight: 260, overflowY: 'auto', padding: 4 }}>
            {options.length === 0 && <div style={{ padding: '8px 10px', fontSize: 13, color: NX.faint }}>No options</div>}
            {options.map((o) => {
              const on = picked.includes(o.key);
              return (
                <button key={o.key} onClick={(e) => { e.stopPropagation(); onToggle(o.key); }} style={{
                  display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                  border: 'none', background: on ? NX.surface2 : 'transparent', cursor: 'pointer',
                  padding: '6px 8px', borderRadius: 7, fontFamily: FONT, fontSize: 13, color: NX.ink,
                }}>
                  <span style={{
                    width: 14, height: 14, borderRadius: 3, flexShrink: 0,
                    border: `1.5px solid ${on ? o.color : NX.border}`, background: on ? o.color : 'transparent',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  }}>{on && <Check size={9} strokeWidth={3} color="#fff" />}</span>
                  {o.email && <Avatar email={o.email} name={o.label} size={18} card={false} />}
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{o.label}</span>
                </button>
              );
            })}
          </div>
        </PortalDropdown>
      )}
    </div>
  );
}

// Options arrive as {id,label,color}; rows written before options carried colors
// hold plain strings, so read both shapes rather than assuming either.
const fieldOpts = (field) =>
  (field.options || []).map((o, i) => (typeof o === 'string'
    ? { key: o, label: o, color: FIELD_PALETTE[i % FIELD_PALETTE.length] }
    : { key: o.id, label: o.label, color: o.color || FIELD_PALETTE[i % FIELD_PALETTE.length], code: o.code || '' }));

// Value editor for one custom-field cell, keyed by type.
function FieldCell({ field, value, onChange, people = [], readOnly = false }) {
  if (field.readOnly) {
    // Calculated in Asana, which rejects writes - display only.
    return (
      <span title="Calculated in Asana - not editable here"
        style={{ fontSize: 13, color: NX.dim, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        {value || '-'}
        <Lock size={10} style={{ color: NX.faint }} />
      </span>
    );
  }
  if (field.type === 'people') {
    const picked = Array.isArray(value) ? value : [];
    // People already chosen but no longer in the directory (someone offboarded,
    // or an Asana-only collaborator) still need to render, so union the two.
    const opts = [...people, ...picked.filter((em) => !people.some((p) => p.email === em))
      .map((em) => ({ email: em, name: emailToName(em) }))]
      .map((p, i) => ({ key: p.email, label: p.name, email: p.email, color: FIELD_PALETTE[i % FIELD_PALETTE.length] }));
    const toggle = (k) => onChange(picked.includes(k) ? picked.filter((x) => x !== k) : [...picked, k]);
    return <MultiPillSelect options={opts} picked={picked} onToggle={toggle} readOnly={readOnly} />;
  }
  if (field.type === 'multiselect') {
    const opts = fieldOpts(field);
    const picked = Array.isArray(value) ? value : [];
    const toggle = (k) => onChange(picked.includes(k) ? picked.filter((x) => x !== k) : [...picked, k]);
    return (
      <MultiPillSelect options={opts} picked={picked} onToggle={toggle} readOnly={readOnly} />
    );
  }
  if (field.type === 'checkbox') {
    return (
      <button disabled={readOnly} onClick={() => onChange(!value)} title={value ? 'Checked' : 'Unchecked'} style={{
        width: 18, height: 18, borderRadius: 4, border: `1.5px solid ${value ? NX.primary : NX.border}`,
        background: value ? NX.primary : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: readOnly ? 'default' : 'pointer', padding: 0,
      }}>
        {value && <Check size={12} strokeWidth={3} color="#fff" />}
      </button>
    );
  }
  if (field.type === 'select') {
    const opts = fieldOpts(field);
    const cur = opts.find((o) => o.key === value);
    // A long list (an Entities field) takes a search box, and an option with
    // an Intacct entity number is found by typing it (Neil, 12/17/2026).
    return (
      <PillSelect center label={cur ? cur.label : '-'} color={cur ? cur.color : NX.faint} tint={cur ? `${cur.color}1a` : 'transparent'}
        currentKey={value || ''} options={[{ key: '', label: 'None', color: NX.faint }, ...opts]} onSelect={onChange}
        search={opts.length > SEARCH_FROM || opts.some((o) => o.code)} hint={cur?.code ? `${cur.code} ${cur.label}` : undefined} readOnly={readOnly} />
    );
  }
  if (readOnly) {
    const text = field.type === 'date' ? fmtDate(value) : value ?? '';
    return <span title={String(text)} style={{ fontSize: 13, color: text === '' ? NX.faint : NX.dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text === '' ? '-' : text}</span>;
  }
  if (field.type === 'date') {
    return <DateField value={value || ''} onChange={onChange} color={NX.dim} compact style={{ fontSize: 12 }} />;
  }
  if (field.type === 'number') {
    return <TypedCell type="number" className="rl-num nx-inline-edit" value={value ?? ''} onCommit={(v) => onChange(v === '' ? null : Number(v))} placeholder="-"
      style={{ width: '100%', border: 'none', fontSize: 13, color: NX.dim, fontFamily: FONT, textAlign: 'center' }} />;
  }
  return <TypedCell className="nx-inline-edit" type="text" value={value || ''} onCommit={onChange} placeholder="-"
    style={{ width: '100%', border: 'none', fontSize: 13, color: NX.dim, fontFamily: FONT, textAlign: 'center' }} />;
}

// monday-style Timeline cell: a colored date-range pill (start → due); click to
// edit both dates in a small popover. Uses the group's color like monday does.
function TimelineCell({ t, color, onChange, readOnly = false }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const panelRef = useRef(null);
  // Not useClickOutside: the date boxes below open their calendar in a
  // portal (data-nx-calendar), and a click there is not "outside" - closing
  // here would unmount the calendar before its day registered.
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (e.target.closest?.('[data-nx-calendar]')) return;
      if (ref.current?.contains(e.target) || panelRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('[data-nx-calendar]')) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const fmtShort = (iso) => formatMonthDay(iso);
  const label = t.startOn && t.dueOn ? `${fmtShort(t.startOn)} – ${fmtShort(t.dueOn)}`
    : t.dueOn ? fmtShort(t.dueOn) : t.startOn ? `${fmtShort(t.startOn)} →` : '';
  if (readOnly) return <span style={{ width: '100%', textAlign: 'center', fontSize: 12, color: label ? NX.dim : NX.faint }}>{label || '-'}</span>;
  return (
    <div ref={ref} style={{ position: 'relative', width: '100%', display: 'flex', justifyContent: 'center' }}>
      <button onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} title="Set Timeline" style={{
        border: 'none', cursor: 'pointer', fontFamily: FONT, whiteSpace: 'nowrap', maxWidth: '100%',
        ...(label
          ? { padding: '3px 12px', borderRadius: 12, background: color, color: '#fff', fontSize: 11, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis' }
          : { padding: '3px 12px', borderRadius: 12, background: NX.border2, color: NX.faint, fontSize: 11, fontWeight: 600 }),
      }}>{label || '-'}</button>
      {open && (
        <PortalDropdown anchorRef={ref} panelRef={panelRef} width={218}>
          <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: NX.faint }}>Start
              <DateField value={t.startOn || ''} onChange={(v) => onChange({ startOn: v || '' })} title="Start Date"
                style={{ ...inputStyle, display: 'flex', marginTop: 3, fontSize: 13, padding: '5px 8px', fontWeight: 400 }} />
            </div>
            <div style={{ fontSize: 11, fontWeight: 700, color: NX.faint }}>Due
              <DateField value={t.dueOn || ''} noPast quick onChange={(v) => { if (!v || v >= localTodayISO()) onChange({ dueOn: v || '' }); }} title="Due Date"
                style={{ ...inputStyle, display: 'flex', marginTop: 3, fontSize: 13, padding: '5px 8px', fontWeight: 400 }} />
            </div>
          </div>
        </PortalDropdown>
      )}
    </div>
  );
}

// Person-cell layout. The overlap is derived from the COLUMN's width, so
// widening the Person column genuinely spreads the faces apart and reveals more
// of them - which is the only reason anyone widens it. A fixed -8px pile meant
// a 300px column showed exactly what a 120px one did.
//
// Computed from the column width rather than measured per row with a
// ResizeObserver: every row shares one number, and a hundred observers cost far
// more than this layout is worth.
const AVATAR = 24;              // face diameter
const TIGHT_STEP = 16;          // fully stacked (the old fixed -8px margin)
const LOOSE_STEP = AVATAR + 4;  // fully separated, with a small gap
const COLLAPSE_W = 120;
const DUE_W_EXTENDED = 188;     // date + "extended 3 times" side by side         // default column width: faces sit collapsed
const SPREAD_W = 280;           // wide enough that they are fully fanned out
export function peopleStackLayout(width, count) {
  const w = width || 0;
  const avail = Math.max(AVATAR, w - 16);   // minus the cell padding
  if (count <= 1) return { shown: count, step: TIGHT_STEP, hidden: 0 };
  // Separation is driven by the COLUMN's width, not by how few people happen to
  // be on this task. Dividing the leftover room among the gaps meant two or
  // three faces jumped to fully separated even in a narrow column, so the
  // narrowest column looked the most scattered - backwards (Sagar, Aug 27).
  const t = Math.min(1, Math.max(0, (w - COLLAPSE_W) / (SPREAD_W - COLLAPSE_W)));
  let step = TIGHT_STEP + t * (LOOSE_STEP - TIGHT_STEP);
  // Never fan out wider than the room actually there.
  step = Math.min(step, Math.max(TIGHT_STEP, (avail - AVATAR) / (count - 1)));
  const maxFit = Math.max(1, Math.floor((avail - AVATAR) / step) + 1);
  if (count <= maxFit) return { shown: count, step, hidden: 0 };
  // Too many even stacked: the last slot becomes the "+N" chip, so it counts.
  const shown = Math.max(1, maxFit - 1);
  return { shown, step: TIGHT_STEP, hidden: count - shown };
}

// Eye menu - hide/show columns, persisted per person (monday's "Hide" toolbar).
function HideColsMenu({ customFields, hidden, setHidden, lockedProjectId, teams, tracksTime = true }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const panelRef = useRef(null);
  useClickOutside([ref, panelRef], () => setOpen(false), open);
  const toggle = (key) => {
    const n = new Set(hidden);
    n.has(key) ? n.delete(key) : n.add(key);
    setHidden([...n]);   // saved to the profile by useHiddenCols
  };
  const entries = [
    // Project isn't offered inside a project - it isn't rendered there, so a
    // toggle for it would be a switch that does nothing. Team goes the same way
    // in a project with fewer than two teams (teamColumnApplies).
    ...BASE_COLS.filter((c) => HIDEABLE.includes(c.key)
      && !(c.key === 'project' && lockedProjectId)
      && !(c.key === 'team' && !teamColumnApplies(teams, lockedProjectId))
      // Not offered where the project does not track time - they are not shown.
      && !((c.key === 'estimate' || c.key === 'actual') && !tracksTime))
      .map((c) => ({ key: c.key, label: c.label })),
    ...customFields.map((f) => ({ key: f.id, label: f.name })),
  ];
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button title="Hide Columns" onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
        style={{ ...btn('ghost'), padding: '4px 8px', gap: 5, color: hidden.size ? NX.blueInk : NX.dim, fontSize: 12, fontWeight: 600 }}>
        <EyeOff size={13} />{hidden.size ? `${hidden.size} hidden` : 'Hide'}
      </button>
      {open && (
        <PortalDropdown anchorRef={ref} panelRef={panelRef} align="right" width={200}>
          <div style={{ padding: 6, maxHeight: 300, overflowY: 'auto' }}>
            {entries.map((c) => (
              <label key={c.key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 6, fontSize: 13, color: NX.ink, cursor: 'pointer' }}>
                <input type="checkbox" className="nx-check" checked={!hidden.has(c.key)} onChange={() => toggle(c.key)} style={{ accentColor: 'var(--pine)', cursor: 'pointer' }} />
                {c.label}
              </label>
            ))}
            {/* The escape hatch for a column arrangement someone regrets - here
                because this menu is already where columns are managed. Renders
                nothing until there is something to restore. */}
            <ResetColumnsButton variant="menu" style={{ borderTop: `1px solid ${NX.border2}`, marginTop: 4, paddingTop: 8 }} />
          </div>
        </PortalDropdown>
      )}
    </div>
  );
}

// Inline "+ Add task" under each group section - the created task inherits the
// section's group context (status / priority / project / due-date bucket) plus
// the workspace's locked project, matching Asana's add-from-a-section flow.
// A project with exactly one team hands it to new tasks automatically; with
// several there's no right answer, so the Team cell stays blank.
const soleTeamId = (store, projectId) => {
  const own = (store.teams || []).filter((t) => teamInProject(t, projectId));
  return own.length === 1 ? own[0].id : '';
};

/** A group's key as a custom field's stored value: a People or multi-select
 *  field keeps a list, a checkbox true / false, a number a number. */
function fieldValueOfGroup(field, key) {
  if (field?.type === 'people' || field?.type === 'multiselect') return String(key).split(',').filter(Boolean);
  if (field?.type === 'checkbox') return key === true || key === 'true';
  if (field?.type === 'number') return Number(key);
  return key;
}

// `onAdded(task)`: what is left to do once the task exists (a personal
// section is filed after the create - groupAddDefaults).
function AddTaskInline({ store, defaults, lockedProjectId, onFullCreate, onAdded = null }) {
  const [title, setTitle] = useState('');
  const addRef = useRef(null);
  const add = () => {
    const t = title.trim(); if (!t) return;
    const projectId = defaults.projectId || lockedProjectId || '';
    const values = Object.entries(defaults.customFieldValues || {})
      .map(([id, key]) => [id, fieldValueOfGroup((store.customFields || []).find((f) => f.id === id), key)]);
    const task = {
      title: t, type: 'task',
      status: defaults.status || 'not_started', priority: defaults.priority || 'medium',
      projectId,
      teamId: defaults.teamId || soleTeamId(store, projectId),
      dueOn: defaults.dueOn || '', assigneeIds: defaults.assigneeIds || (defaults.assigneeId ? [defaults.assigneeId] : []),
      ...(defaults.tags?.length ? { tags: defaults.tags } : {}),
      ...(defaults.sectionId ? { sectionId: defaults.sectionId } : {}),
      ...(values.length ? { customFieldValues: Object.fromEntries(values) } : {}),
    };
    // A project with required custom fields (Oct 13 2026) cannot take a
    // title-only task - the server refuses it - so the full Create form
    // opens with the title already in, to fill in the rest.
    if (onFullCreate && requiredFieldsFor(store.customFields, projectId).length) onFullCreate(task);
    else store.createTask(task).then((made) => onAdded?.(made)).catch((e) => dialog.alert(e?.message || 'Could not add the task.'));
    setTitle('');
  };
  return (
    /* Last row in the group block, which no longer clips its children (see the
       sticky header) - so it carries the rounded bottom corners itself and drops
       the divider that would otherwise cut straight across them. */
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 16px 6px 40px', color: NX.faint, borderBottomLeftRadius: 12, borderBottomRightRadius: 12 }}>
      <Plus size={13} style={{ flexShrink: 0 }} />
      <input ref={addRef} className="nx-inline-edit" value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') add(); if (e.key === 'Escape') setTitle(''); }}
        placeholder="Add task…" aria-label="Add task" style={{ border: 'none', fontSize: 13, fontFamily: FONT, color: NX.ink, width: '100%' }} />
      <DictateButton target={addRef} title="Dictate a Task Name" style={{ width: 28, height: 28 }} size={14} />
    </div>
  );
}

// Hidden columns (the Hide menu), stored in the user's PROFILE alongside their
// column order and widths - nobody wants to re-hide the same four columns on
// every machine they sign in from. A hook so the state can live in
// TasksWorkspace: the controls belong in the main toolbar while the table that
// obeys them is down here.
export function useHiddenCols() {
  const [list, setList] = useTableSetting('richlist', 'hidden', EMPTY_LIST);
  // One-time migration: adopt whatever this browser had hidden before the
  // setting moved to the profile, so the change is invisible to people who
  // already had columns hidden. Runs once, then the local copy is retired.
  useEffect(() => {
    let local = [];
    try { local = JSON.parse(localStorage.getItem(HIDDEN_KEY) || '[]'); } catch { return; }
    if (!local.length) return;
    setList(local);
    try { localStorage.removeItem(HIDDEN_KEY); } catch { /* private mode */ }
  }, [setList]);
  const hidden = useMemo(() => new Set(list), [list]);
  return [hidden, setList];
}

// The Hide + "+ Column" pair, for the workspace toolbar. Rendered there rather
// than above the table so they cost no vertical space at all - they used to sit
// inside the column-header row, which repeated them once per group.
// `customFields` is what is ON this list (scoped to the project); `allCustomFields`
// is the whole workspace's, which the + Column menu's Existing Fields step
// draws from. Outside a project a new field lands on every project, which is
// a manager's to add (`canManageFields`), so + Column is not offered there to
// anyone else.
export function ListColumnControls({ hidden, setHidden, customFields, createCustomField, lockedProjectId, teams, allCustomFields, updateCustomField, tracksTime = true, canManageFields = true, store = null, previewTasks = EMPTY_LIST }) {
  return (
    <>
      <HideColsMenu customFields={customFields} hidden={hidden} setHidden={setHidden} lockedProjectId={lockedProjectId} teams={teams} tracksTime={tracksTime} />
      <TotalsToggle lockedProjectId={lockedProjectId} />
      {(lockedProjectId || canManageFields) && (
        <AddFieldMenu createCustomField={createCustomField} allCustomFields={allCustomFields} updateCustomField={updateCustomField} lockedProjectId={lockedProjectId}
          store={store} previewTasks={previewTasks} />
      )}
    </>
  );
}

// Turns the totals footer on or off for this list (Oct 22 2026). Not on a
// phone: the footer is not drawn there (a sheet-sized screen has no room
// for a second header-width row under every group).
function TotalsToggle({ lockedProjectId }) {
  const isMobile = useIsMobile();
  const { show, setShow } = useColumnTotals(lockedProjectId);
  if (isMobile) return null;
  return (
    <button title={show ? 'Hide Totals' : 'Show Totals'} aria-pressed={show} onClick={(e) => { e.stopPropagation(); setShow(!show); }}
      style={{ ...btn('ghost'), padding: '4px 8px', gap: 5, color: show ? NX.blueInk : NX.dim, fontSize: 12, fontWeight: 600 }}>
      <Sigma size={13} />Totals
    </button>
  );
}

// One cell of a totals footer: the chosen total, or (in the list's own
// footer) a faint "Calculate" to choose one. Click for the menu.
function TotalCell({ kind, agg, value, colKey, field, onPick, placeholder }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const panelRef = useRef(null);
  useClickOutside([ref, panelRef], () => setOpen(false), open);
  const cell = { minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', minHeight: 30, padding: '2px 8px', borderRight: `1px solid ${NX.border2}`, boxSizing: 'border-box' };
  if (!kind) return <div style={cell} />;
  if (!agg && !placeholder) return <div style={cell} />;
  const options = aggsFor(kind);
  return (
    <div ref={ref} style={cell}>
      <button onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} aria-haspopup="menu" aria-expanded={open}
        title={agg ? `${aggLabel(agg)} - click to change` : 'Choose a total for this column'}
        style={{ border: 'none', background: 'transparent', cursor: 'pointer', fontFamily: FONT, padding: '2px 4px', borderRadius: 6, display: 'inline-flex', alignItems: 'baseline', gap: 5, maxWidth: '100%', minWidth: 0 }}>
        {agg ? (
          <>
            <span style={{ fontSize: 11, fontWeight: 600, color: NX.faint, flexShrink: 0 }}>{aggLabel(agg)}</span>
            <span style={{ fontSize: 13, fontWeight: 700, color: NX.ink, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {formatTotal(value, agg, colKey, field)}
            </span>
          </>
        ) : (
          <span style={{ fontSize: 12, color: NX.faint }}>Calculate</span>
        )}
      </button>
      {open && (
        <PortalDropdown anchorRef={ref} panelRef={panelRef} align="right" width={168}>
          <div role="menu" style={{ padding: 4 }}>
            {[{ key: '', label: 'None' }, ...options].map((o) => (
              <button key={o.key || 'none'} role="menuitemradio" aria-checked={(agg || '') === o.key}
                onClick={(e) => { e.stopPropagation(); onPick(o.key); setOpen(false); }}
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 'none', borderRadius: 7, padding: '6px 8px', cursor: 'pointer', fontFamily: FONT, fontSize: 13, color: NX.ink, background: (agg || '') === o.key ? NX.surface2 : 'transparent' }}>
                <span style={{ width: 12, flexShrink: 0, display: 'inline-flex' }}>{(agg || '') === o.key && <Check size={12} />}</span>
                {o.label}
              </button>
            ))}
          </div>
        </PortalDropdown>
      )}
    </div>
  );
}

export default function RichListView({ visible, group, sort, setSort, ctx, store, people, selected, setSelected, toggleSel, onOpen, lockedProjectId = '', hidden, setHidden, onFullCreate, customSections = null, canManageFields = false, narrowed = false, onPickable = null }) {
  // Only rows this person can edit are offered anything to change (the server
  // refuses the rest): the cells, Complete, the checkbox, Move To...
  const canEditTask = useCanEditTask(store);
  const [moving, setMoving] = useState(null);
  // Formula columns (Oct 22 2026): one engine for the snapshot, memoizing
  // every cell; and the totals footer this person chose for this project.
  const formula = formulaEngineFor(store);
  const totals = useColumnTotals(lockedProjectId);
  const isMobile = useIsMobile();
  const [formulaField, setFormulaField] = useState(null);   // the formula column whose editor is open
  // Which groups the person folded away - remembered in their profile, as the
  // other table settings are.
  const [collapsedList, setCollapsedList] = useTableSetting('richlist', 'collapsed', EMPTY_LIST);
  // "None" really is no grouping (12/16/2026): it used to fall back to Status
  // while the Group box went on saying None. One block, titled All Tasks.
  const effGroup = group;
  // Completed is collapsed EVERY time a list opens (Neil, Oct 12 2026). It is
  // the one section that only grows, and on a real project it buries the work
  // still to do under a few hundred finished rows. Its state used to live in
  // the stored list above, which meant opening it once, in any project, left
  // it open in every project from then on - the default never applied again.
  // So it is kept apart: a plain piece of state that starts collapsed, flips
  // when the header is clicked, and resets when the list changes to another
  // project (the component stays mounted across that switch) or is reopened.
  // Any stale 'completed' entry in the stored list is ignored rather than
  // migrated, so nobody's profile needs touching. Only the STATUS grouping has
  // a Completed group; a custom-field option that happens to be keyed
  // 'completed' is an ordinary group.
  const completedGroup = effGroup === 'status';
  const [completedOpen, setCompletedOpen] = useState(false);
  // Reset-on-prop-change during render (the React-documented idiom), not an
  // effect: an effect would paint one frame of the previous project's open
  // section before closing it.
  const [openedFor, setOpenedFor] = useState(lockedProjectId);
  if (openedFor !== lockedProjectId) { setOpenedFor(lockedProjectId); setCompletedOpen(false); }
  const collapsed = useMemo(() => {
    if (!completedGroup) return new Set(collapsedList);
    const n = new Set(collapsedList.filter((k) => k !== COMPLETED_KEY));
    if (!completedOpen) n.add(COMPLETED_KEY);
    return n;
  }, [collapsedList, completedOpen, completedGroup]);
  // Inside a project every row has the same project, so the column is noise - and
  // the same is true of Team once the project has fewer than two of them. Both go
  // through the hidden SET: TaskRow gates cells on `hidden` while the header and
  // grid template come from `cols`, so filtering one alone misaligns every row.
  // Neither is written to the stored hidden list: this is what the data currently
  // makes pointless, not what the user chose to hide.
  // Time / Actual only where time is tracked (Oct 13 2026): the project's
  // own setting inside a project (projectTracksTime), otherwise whether any
  // task on screen is time tracked. Hidden the same data-driven way.
  const tracksTime = useMemo(() => (lockedProjectId
    ? projectTracksTime((store.projects || []).find((p) => p.id === lockedProjectId), store.tasks)
    : anyTaskTracksTime(visible, store.projects, store.tasks)),
  [lockedProjectId, store.projects, store.tasks, visible]);
  const hiddenEff = useMemo(() => {
    const n = new Set(hidden);
    if (!tracksTime) { n.add('estimate'); n.add('actual'); }
    if (!lockedProjectId) return n;
    n.add('project');
    if (!teamColumnApplies(store.teams, lockedProjectId)) n.add('team');
    return n;
  }, [hidden, lockedProjectId, store.teams, tracksTime]);
  const visibleCols = useMemo(() => BASE_COLS.filter((c) => !hiddenEff.has(c.key)), [hiddenEff]);
  // Built once for the whole table, not once per row: every row's project cell
  // reads the same list, and a fresh array per row would be thousands of
  // throwaway objects on a full board.
  const projectOptions = useMemo(() => taskProjectOptions(store.projects), [store.projects]);
  // Only fields scoped to this project (plus global ones) become columns.
  // Unscoped, one field defined anywhere was a column on every board.
  const allCustomFields = fieldsForProject(store.customFields || [], lockedProjectId);
  const customFields = allCustomFields.filter((f) => !hiddenEff.has(f.id));

  // Drag a row onto another group to move it there (status/priority/project/…).
  const [dragId, setDragId] = useState(null);
  const [dragFrom, setDragFrom] = useState(null);   // the group the dragged row was picked up in
  const [dropKey, setDropKey] = useState(null);
  const dropPatch = (key, g = null) => {
    if (g?.cubby) return null;   // only Cubby puts a task there
    // Let go in the group it was picked up in: a drag there only reorders.
    if (key === dragFrom) return null;
    // As between the Board's lanes: the person it came from is swapped for the
    // one it lands on, and anyone else on it stays.
    if (effGroup === 'assignee') {
      const people = taskAssignees(draggedTask(dragId) || {});
      if (!people.includes(dragFrom)) return { assigneeIds: key === '-' ? [] : [key] };
      const next = assigneeLanePeople(people, dragFrom, key === '-' ? '__none' : key);
      return next && { assigneeIds: next };
    }
    if (effGroup === 'section') return customSections ? { section: key } : null;
    // A label MOVE (Oct 22 2026), as between a board's label lanes: the
    // label of the group the row was picked up in comes off, the label of
    // the group it lands in goes on - any other labels stay. Into No Label
    // takes just the one off; out of it, adds one.
    if (effGroup === 'label') {
      const t = draggedTask(dragId);
      if (!t || !dragFrom) return null;
      // The label the row came from, as the task spells it; the one it lands
      // in, as its group shows it ('-' is No Label: neither).
      const fromKey = dragFrom.startsWith('label:') ? dragFrom.slice(6) : '';
      const from = (t.tags || []).find((x) => fromKey && labelKey(x) === fromKey) || '';
      const to = g?.labelName || '';
      const next = mergeLabels(t.tags, to ? [to] : [], from ? [from] : []);
      const same = next.map(labelKey).join('\n') === mergeLabels(t.tags).map(labelKey).join('\n');
      return same ? null : { tags: next };
    }
    const d = groupAddDefaults(effGroup, key);
    return Object.keys(d).length ? d : null;
  };
  // A drop that sets one custom field keeps the task's other field values
  // (withTaskFields) - the patch from groupAddDefaults names only the one.
  const draggedTask = (id) => store.taskById?.[id] || (store.tasks || []).find((x) => x.id === id);

  // Drag a row onto ANOTHER ROW to reorder it (Sort: Manual only - any other
  // sort re-derives the list order every render, so a dragged position would
  // just be overwritten on the next fetch). `dropRow` is the currently
  // hovered target row + which half of it the cursor is over.
  const manualSort = (sort?.key || 'manual') === 'manual';
  const [dropRow, setDropRow] = useState(null);
  // Keyed by group too: a task listed under two labels (or two assignees) is
  // two rows, and only the one under the cursor shows the drop line.
  const rowDragOver = (g, t) => (e) => {
    if (!dragId || dragId === t.id) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const edge = (e.clientY - rect.top) < rect.height / 2 ? 'above' : 'below';
    setDropRow((r) => (r && r.taskId === t.id && r.groupKey === g.key && r.edge === edge ? r : { taskId: t.id, groupKey: g.key, edge }));
  };
  const rowDragLeave = (g, t) => (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    e.stopPropagation();
    setDropRow((r) => (r?.taskId === t.id && r.groupKey === g.key ? null : r));
  };
  const rowDrop = (g, t) => (e) => {
    if (!dragId || dragId === t.id) return;
    e.preventDefault(); e.stopPropagation();
    const list = g.tasks.filter((x) => x.id !== dragId);
    const edge = dropRow?.taskId === t.id && dropRow.groupKey === g.key ? dropRow.edge : 'below';
    // Descending shows the order upside down: turned back, so `at` counts from
    // the smallest position.
    const down = sort?.dir === 'desc';
    if (down) list.reverse();
    const at = list.findIndex((x) => x.id === t.id) + ((edge === 'below') !== down ? 1 : 0);
    const placed = placedPositions(list, dragId, at);
    const newPos = placed.find((p) => p.id === dragId).position;
    const others = placed.filter((p) => p.id !== dragId);
    // Dropping into a DIFFERENT group also re-homes the task onto that group's
    // value (same rule the group-header drop already applies), so a manual
    // drag can move and reorder in one gesture.
    // A Custom section is filed by its own rule (a personal one is not a field
    // on the task at all), then the task takes its place in it.
    const { section, ...groupPatch } = dropPatch(g.key, g) || {};
    const place = () => {
      // Rows that shared a position make room in the same moment, in one call.
      if (others.length) store.orderTasks(others).catch(() => {});
      return store.updateTask(dragId, withTaskFields(draggedTask(dragId), { ...groupPatch, position: newPos }));
    };
    (section === undefined ? place() : customSections.move([dragId], section).then(place)).catch(() => {});
    setDragId(null); setDragFrom(null); setDropKey(null); setDropRow(null);
  };

  // Widths/resize come from the shared column kit (tableCols.jsx) - the same
  // one My Tasks, Projects and Portfolios use. Custom fields are columns too,
  // so they join the list and are resizable like the built-in ones. The
  // trailing gutter is the empty cell header, rows and the group footer each
  // render, so it has to stay in the template.
  // Room for "extended 3 times" beside the date - only when a row on screen
  // actually has one, so a list with no extensions keeps its compact column.
  // A width the person dragged themselves still wins (useTableColumns).
  const anyExtended = useMemo(() => visible.some((t) => t.dueExtensionCount > 0), [visible]);
  const gridCols = useMemo(
    () => [...visibleCols.map((c) => (c.key === 'due' && anyExtended ? { ...c, width: DUE_W_EXTENDED, minWidth: DUE_W_EXTENDED } : c)),
      ...customFields.map((f) => ({ key: f.id, width: 150 }))],
    [visibleCols, customFields, anyExtended],
  );
  // Rows glide when a sort, a group change, a drop or a filter moves them.
  const flipRef = useRef(null);
  useFlip(flipRef);
  const { cols, widths, template, startResize, resetWidth, autofitWidth, wrapRef, dragProps } = useTableColumns({
    table: 'richlist', cols: gridCols, trailing: '12px',
  });
  // Handed to every row so the Person stack can spread to the column's width.
  // Reads the saved width, falling back to the column's default.
  const personWidth = widths.assignee
    ?? BASE_COLS.find((c) => c.key === 'assignee')?.width
    ?? 120;

  // Scoped, not global. A status invented for one project used to become a
  // board column and a grouping bucket on EVERY project - the same scoping
  // fieldsForProject already did for custom fields. statusMeta stays global on
  // purpose: a task carries its status id wherever it is rendered (My Tasks,
  // search, a portfolio rollup) and a missed meta lookup would draw a raw uuid.
  const scopedStatusOrder = store.statusOrderFor ? store.statusOrderFor(lockedProjectId) : store.statusOrder;
  const { map: labelMap } = useLabelColors();
  const groupCtx = { ...ctx, statusMeta: store.statusMeta, statusOrder: scopedStatusOrder, customFields: allCustomFields,
    sections: customSections?.sections, sectionOf: customSections?.sectionOf, labelMap, cubbySection: true };
  // Empty groups are dropped - except a Custom section, which someone made on
  // purpose and has to stay on screen to have tasks dragged into it.
  const groups = useMemo(() => groupTasks(visible, effGroup, groupCtx).filter((g) => g.tasks.length > 0 || g.section),
    [visible, effGroup, ctx, store.statusMeta, scopedStatusOrder, customSections?.sections, customSections?.sectionOf, labelMap]);
  // Incremental rendering. Every task used to mount a full row on first paint -
  // ~80 DOM nodes each, so the real workspace (2,400 tasks) built ~190k nodes
  // synchronously and the tab went "page isn't responding". Rows are handed out
  // from a budget that grows as the sentinel below scrolls into view, so the
  // first paint is bounded no matter how large the list is. Selection and the
  // group tallies still count every task - only the DOM is deferred.
  const totalRows = groups.reduce((n, g) => n + g.tasks.length, 0);
  const [renderBudget, setRenderBudget] = useState(ROW_BATCH);
  // A new filter or grouping is a different list - start over rather than
  // carrying a budget grown against the previous one. Keyed on length rather
  // than the array itself: `visible` is rebuilt upstream on every render, so
  // depending on its identity would reset the budget continuously and make
  // scrolling past the first batch impossible.
  // A few rows more or fewer is the SAME list (12/16/2026): a task added,
  // deleted or arriving from a colleague used to start the list over at its
  // first batch, and someone scrolled to row 200 was thrown back to the top.
  // Only a count that moves by a whole batch or more starts over.
  const lastCount = useRef(visible.length);
  useEffect(() => { setRenderBudget(ROW_BATCH); }, [effGroup, lockedProjectId]);
  useEffect(() => {
    const was = lastCount.current;
    lastCount.current = visible.length;
    if (Math.abs(visible.length - was) >= ROW_BATCH) setRenderBudget(ROW_BATCH);
  }, [visible.length]);
  const groupBudgets = useMemo(() => {
    let left = renderBudget;
    return groups.map((g) => { const n = Math.max(0, Math.min(left, g.tasks.length)); left -= n; return n; });
  }, [groups, renderBudget]);
  const moreRef = useRef(null);
  useEffect(() => {
    const el = moreRef.current;
    if (!el || renderBudget >= totalRows) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setRenderBudget((b) => b + ROW_BATCH);
    }, { rootMargin: '600px' });   // grow before the user reaches the end
    io.observe(el);
    return () => io.disconnect();
  }, [renderBudget, totalRows]);
  // Once each, in the order first shown: grouped by label (or assignee) a task
  // is listed under several groups, and a range or arrow step must not count
  // it twice. A folded group's rows are not on screen, so a range steps over
  // them (12/16/2026) - it used to take them, and the bulk bar then acted on
  // rows nobody was looking at.
  const visibleIds = [...new Set(groups.flatMap((g) => (collapsed.has(g.key) ? [] : g.tasks.map((t) => t.id))))];
  // The rows the caller's bulk bar may act on: on screen, and this person's to
  // change. Said before the paint, so a group folded under the bar never
  // leaves it counting rows that are gone.
  const pickable = groups.flatMap((g) => (collapsed.has(g.key) ? [] : g.tasks)).filter(canEditTask).map((t) => t.id);
  useLayoutEffect(() => { onPickable?.(pickable); });
  // Where a range is measured from, and the end that last moved. Kept here
  // rather than with the selection itself because they are meaningless without
  // the row ORDER, and the order is this component's business - it is what
  // grouping and sorting produce.
  const [anchorId, setAnchorId] = useState(null);
  const [focusId, setFocusId] = useState(null);
  // Refs so the key handler below can stay bound once instead of re-subscribing
  // on every selection change.
  const selRef = useRef({ selected, visibleIds, anchorId, focusId });
  selRef.current = { selected, visibleIds, anchorId, focusId };

  const pickRow = useCallback((id, e) => {
    const cur = selRef.current;
    const next = selectionAfterClick({
      selected: cur.selected, orderedIds: cur.visibleIds, id,
      anchorId: cur.anchorId, focusId: cur.focusId,
      shift: e?.shiftKey, ctrl: e?.ctrlKey || e?.metaKey,
    });
    setSelected(next.selected);
    setAnchorId(next.anchorId);
    setFocusId(next.focusId);
  }, [setSelected]);

  // Shift+arrow walks the far end of the range, Excel-style. Bound to the
  // window rather than to a focused row: the list has no roving focus, and
  // adding one would fight the inline editors in every cell. The guards below
  // are what keep that honest - it must never eat a keystroke meant for a text
  // field, and it leaves the key to the browser whenever the range cannot move
  // (no anchor yet, or already against an end), so a plain scroll still works.
  useEffect(() => {
    const onKey = (e) => {
      if (!e.shiftKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      const cur = selRef.current;
      const next = selectionAfterArrow({
        selected: cur.selected, orderedIds: cur.visibleIds,
        anchorId: cur.anchorId, focusId: cur.focusId,
        dir: e.key === 'ArrowDown' ? 1 : -1,
      });
      if (!next.movedTo) return;   // nothing to extend - let the page scroll
      e.preventDefault();
      setSelected(next.selected);
      setFocusId(next.focusId);
      // The row it grew onto may be below the fold, and the browser will not
      // scroll for us now that the default is prevented.
      // JSON.stringify quotes and escapes it into a valid CSS attribute
      // selector without reaching for CSS.escape, which not every environment
      // this renders in provides.
      // Optional call, not just optional chaining on the element: scrollIntoView
      // is missing in some environments (jsdom among them), and a throw here
      // would take the whole keystroke down with it.
      document.querySelector(`[data-row-id=${JSON.stringify(next.movedTo)}]`)
        ?.scrollIntoView?.({ block: 'nearest' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setSelected]);

  // Shift-clicking a range drag-selects the text across it in every browser.
  // Suppressed only while shift is actually down, so ordinary text selection in
  // the list is untouched.
  useEffect(() => {
    const sync = (e) => { document.body.style.userSelect = e.shiftKey ? 'none' : ''; };
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      document.body.style.userSelect = '';
    };
  }, []);
  const toggleGroup = (k) => {
    if (completedGroup && k === COMPLETED_KEY) { setCompletedOpen((o) => !o); return; }
    const n = new Set(collapsedList);
    n.has(k) ? n.delete(k) : n.add(k);
    setCollapsedList([...n]);
  };

  if (visible.length === 0 && store.loading) {
    // Skeleton while the first fetch is in flight - never a bare "no tasks".
    return (
      <div style={{ margin: 16 }}>
        {[0, 1].map((b) => (
          <div key={b} style={{ marginTop: b ? 22 : 0 }}>
            <span className="skel" style={{ width: 160, height: 18, display: 'block', marginBottom: 10 }} />
            <div style={{ border: `1px solid ${NX.border}`, borderRadius: 12, background: NX.surface, padding: '4px 0' }}>
              {[0, 1, 2, 3].map((r) => (
                <div key={r} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '9px 16px' }}>
                  <span className="skel" style={{ width: 16, height: 16, borderRadius: 4 }} />
                  <span className="skel" style={{ width: `${44 - r * 6}%`, height: 12 }} />
                  <span className="skel" style={{ width: 26, height: 26, borderRadius: '50%', marginLeft: 'auto' }} />
                  <span className="skel" style={{ width: 90, height: 22, borderRadius: 4 }} />
                  <span className="skel" style={{ width: 90, height: 22, borderRadius: 4 }} />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (visible.length === 0) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, border: `1px dashed ${NX.border}`, borderRadius: 16, background: NX.surface, padding: '56px 0', margin: 16, textAlign: 'center' }}>
        <Folder size={26} style={{ color: NX.faint }} />
        {/* `narrowed`: a search or a filter matched nothing - the list is not
            empty, so it does not say "create your first task" (12/16/2026).
            The button is "+ New" (Neil, 11/13/2026), not "New Task". */}
        <div style={{ fontSize: 14, fontWeight: 600, color: NX.ink }}>{narrowed ? 'No Matching Tasks' : 'No Tasks Yet'}</div>
        <div style={{ fontSize: 13, color: NX.dim }}>{narrowed ? 'Nothing matches your search or filters.' : 'Create your first task with the “+ New” button.'}</div>
      </div>
    );
  }

  // monday repeats the column header inside every group block - this renders one.
  const headCell = { position: 'relative', display: 'flex', alignItems: 'center', minWidth: 0, minHeight: 34, padding: '2px 8px', borderRight: `1px solid ${NX.border2}`, boxSizing: 'border-box' };

  // Click a header to sort by it: unsorted -> ascending -> descending -> back
  // to Manual. Returning to Manual matters rather than being tidy - row
  // drag-reorder only works under Manual (see manualSort above), so a column
  // sort has to be undoable from the same control that applied it.
  const sortKeyFor = (key) => COL_SORT_KEY[key] || (customFields.some((f) => f.id === key) ? cfKey(key) : '');
  const cycleSort = (key) => {
    const sk = sortKeyFor(key);
    if (!sk || !setSort) return;
    setSort((prev) => nextSort(prev, sk, { key: 'manual', dir: 'asc' }));
  };
  const cfName = (id) => customFields.find((f) => f.id === id)?.name || '';
  const SortHead = ({ colKey, label, align = 'center', width = 150, drag }) => {
    const sk = sortKeyFor(colKey);
    const active = sk && sort?.key === sk;
    const Arrow = sort?.dir === 'desc' ? ArrowDown : ArrowUp;
    const fField = customFields.find((f) => f.id === colKey && f.type === 'formula');
    return (
      <div {...drag} onClick={sk ? () => cycleSort(colKey) : undefined}
        title={sk ? `Sort by ${label}` : undefined}
        style={{
          ...headCell, justifyContent: align, gap: 4,
          cursor: sk ? 'pointer' : drag ? 'grab' : 'default',
          color: active ? NX.ink : NX.dim,
          fontWeight: active ? 600 : 400,
          userSelect: 'none',
          // The dragged column fades; the one it would land on shows the
          // insertion edge, so a drop reads before the mouse is released.
          opacity: drag?.['data-dragging'] ? 0.4 : 1,
          boxShadow: drag?.['data-dropping'] ? `inset 2px 0 0 ${NX.blue}` : undefined,
        }}>
        {fField && (
          <button type="button" title={canManageFields ? 'Edit Formula' : 'View Formula'} aria-label={`${canManageFields ? 'Edit' : 'View'} formula for ${label}`}
            onClick={(e) => { e.stopPropagation(); setFormulaField(fField); }}
            style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', display: 'inline-flex', color: NX.faint, flexShrink: 0 }}>
            <Sigma size={12} />
          </button>
        )}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        {active && <Arrow size={12} strokeWidth={2.5} style={{ flexShrink: 0, color: NX.primaryInk }} />}
        <ColResizer onMouseDown={startResize(colKey, widths[colKey] ?? width)} onReset={() => resetWidth(colKey)} onAutofit={() => autofitWidth(colKey)} />
      </div>
    );
  };
  // Sticky so the column titles stay put - and stay clickable to sort - however
  // far down a 100-row group you scroll. It sticks against the workspace's own
  // scroll pane: on desktop `.nx-list-scroll` deliberately leaves overflow-x
  // visible, so that pane is the nearest scrollport. On mobile the table scrolls
  // itself horizontally, which makes it the scrollport and the header rides
  // along with it - the right trade there, where a frozen header would eat a
  // third of a short screen.
  // z-index clears the rows: the Person stack layers its avatars up to ~8.
  // Each section's header checkbox covers THAT section's tasks only (Oct 13
  // 2026: ticking it in Recurring also ticked every Missed row - one header
  // shared by every section, checking every visible task). Toggled against
  // the rest of the selection, which it leaves alone.
  const groupSelect = (ids) => {
    const all = ids.length > 0 && ids.every((id) => selected.has(id));
    setSelected((cur) => {
      const next = new Set(cur);
      for (const id of ids) { if (all) next.delete(id); else next.add(id); }
      return next;
    });
  };
  const groupHeader = (g) => {
    const ids = g.tasks.filter(canEditTask).map((t) => t.id);
    const allSel = ids.length > 0 && ids.every((id) => selected.has(id));
    const someSel = !allSel && ids.some((id) => selected.has(id));
    return (
    <div style={{ display: 'grid', gridTemplateColumns: 'var(--nx-grid)', alignItems: 'stretch', borderBottom: `1px solid ${NX.border2}`, background: NX.surface, fontSize: 13, fontWeight: 400, color: NX.dim, position: 'sticky', top: 0, zIndex: 20, borderTopLeftRadius: 12, borderTopRightRadius: 12 }}>
      <div style={{ ...headCell, justifyContent: 'center', padding: '2px 4px' }}>
        <button onClick={() => groupSelect(ids)} title={allSel ? `Deselect all in ${g.label || 'All Tasks'}` : `Select all in ${g.label || 'All Tasks'}`} aria-label={allSel ? `Deselect all in ${g.label || 'All Tasks'}` : `Select all in ${g.label || 'All Tasks'}`} style={{ width: 16, height: 16, borderRadius: 3, border: `1.5px solid ${allSel || someSel ? NX.primary : NX.border}`, background: allSel || someSel ? NX.primary : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', padding: 0, flexShrink: 0 }}>
          {allSel ? <Check size={11} strokeWidth={3} color="#fff" /> : someSel ? <Minus size={11} strokeWidth={3} color="#fff" /> : null}
        </button>
      </div>
      {cols.slice(1).map((c) => (
        <SortHead key={c.key} colKey={c.key} label={c.label ?? cfName(c.key)} width={c.width}
          align={c.key === 'task' ? 'flex-start' : 'center'} drag={dragProps(c.key, !c.fixed)} />
      ))}
      {/* Trailing spacer. Hide / + Column used to live here - inside the header
          row, and therefore repeated in every group block and sitting flush
          against the last column's label. They're now one toolbar above the
          table (see below). */}
      <div />
    </div>
    );
  };

  // Totals footer (Oct 22 2026): under each group once something is picked
  // (and there is more than one group), and under the whole list whenever the
  // row is on - that one also offers "Calculate" in every column that has a
  // total to pick. Worked out over the rows on screen, so it follows the
  // filters; never on a phone.
  const showTotals = totals.show && !isMobile;
  const anyTotal = Object.keys(totals.cols).length > 0;
  const totalsRow = (tasks, overall) => (
    <div data-totals-row={overall ? 'all' : 'group'} style={{
      display: 'grid', gridTemplateColumns: 'var(--nx-grid)', alignItems: 'stretch', fontSize: 13,
      borderTop: `1px solid ${NX.border2}`, background: NX.surface2,
      ...(overall ? { borderRadius: 12 } : null),
    }}>
      {cols.map((c) => {
        if (c.key === 'checkbox') return <div key={c.key} style={{ borderRight: `1px solid ${NX.border2}` }} />;
        if (c.key === 'task') {
          return (
            <div key={c.key} style={{ display: 'flex', alignItems: 'center', padding: '2px 8px', borderRight: `1px solid ${NX.border2}`, fontSize: 12, fontWeight: 600, color: NX.dim, minWidth: 0 }}>
              <Sigma size={12} style={{ marginRight: 6, color: NX.faint, flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {overall ? `All Tasks (${tasks.length})` : `Totals (${tasks.length})`}
              </span>
            </div>
          );
        }
        const field = customFields.find((f) => f.id === c.key) || null;
        const kind = totalKind(c.key, field);
        const chosen = totals.cols[c.key] || '';
        // A pick that no longer fits the column (a field changed type) reads as None.
        const agg = chosen && aggsFor(kind).some((a) => a.key === chosen) ? chosen : '';
        return (
          <TotalCell key={c.key} kind={kind} agg={agg} colKey={c.key} field={field} placeholder={overall}
            value={agg ? totalFor(tasks, c.key, agg, { field, engine: formula }) : null}
            onPick={(a) => totals.setAgg(c.key, a)} />
        );
      })}
      <div />
    </div>
  );

  return (
    <div ref={flipRef} className="nx-list-scroll" style={{ margin: 16, minHeight: 'calc(100% - 32px)' }}>
      <div ref={wrapRef} style={{ minWidth: 'fit-content', '--nx-grid': template }}>
        {groups.map((g, gi) => {
          const isCol = collapsed.has(g.key);
          // monday.com-style group block: colored title and left color bar. The
          // summary footer that used to close each group (due-date range +
          // status bar) is gone - it read as a stray empty row under every
          // group and repeated what the collapsed header already says.
          const gc = g.color || colorForKey(g.key);
          const total = g.tasks.length;
          const byStatus = {};
          for (const t of g.tasks) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
          const statusBar = (h) => (
            <div title={store.statusOrder.filter((s) => byStatus[s]).map((s) => `${store.statusMeta[s]?.label || s}: ${byStatus[s]}/${total}`).join(' · ')}
              style={{ display: 'flex', height: h, borderRadius: 4, overflow: 'hidden', background: NX.border2, width: '100%' }}>
              {store.statusOrder.filter((s) => byStatus[s]).map((s) => (
                <div key={s} style={{ flex: byStatus[s], background: store.statusMeta[s]?.color || NX.faint }} />
              ))}
            </div>
          );
          const isDropTarget = dragId && dropKey === g.key && dropPatch(g.key, g);
          return (
            <div key={g.key} style={{ marginTop: 22 }}
              onDragOver={(e) => { if (dragId && dropPatch(g.key, g)) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dropKey !== g.key) setDropKey(g.key); } }}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDropKey((k) => (k === g.key ? null : k)); }}
              onDrop={(e) => {
                e.preventDefault();
                const patch = dropPatch(g.key, g);
                if (dragId && patch?.section !== undefined) customSections.move([dragId], patch.section).catch(() => {});
                else if (dragId && patch) store.updateTask(dragId, withTaskFields(draggedTask(dragId), patch)).catch(() => {});
                setDragId(null); setDragFrom(null); setDropKey(null);
              }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <button onClick={() => toggleGroup(g.key)} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 2px 8px', border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left', fontFamily: FONT }}>
                <ChevronDown size={17} style={{ color: NX.faint, transform: isCol ? 'rotate(-90deg)' : 'none', transition: 'transform 0.15s' }} />
                <span style={{ width: 10, height: 10, borderRadius: 3, background: gc, flexShrink: 0 }} />
                {g.labelName
                  ? <LabelPill name={g.labelName} style={{ fontSize: 13, lineHeight: '20px', padding: '1px 10px' }} />
                  : <span style={{ fontSize: 15, fontWeight: 700, color: NX.ink, letterSpacing: -0.2 }}>{g.label || (g.key === 'all' ? 'All Tasks' : '')}</span>}
                <span style={{ fontSize: 13, color: NX.faint, fontWeight: 500, marginLeft: 4 }}>{total} item{total !== 1 ? 's' : ''}</span>
                {/* collapsed: the status mix stays visible on the header line */}
                {isCol && total > 0 && <span style={{ display: 'inline-flex', width: 130, marginLeft: 10 }}>{statusBar(12)}</span>}
              </button>
              {g.section && customSections && <span style={{ marginBottom: 8 }}><SectionMenu sec={customSections} group={g} /></span>}
              </div>
              {!isCol && (
                /* No `overflow: hidden` here: it would clip the sticky column
                   header out of existence (a sticky element cannot escape a
                   clipping ancestor). The corners are rounded on the header and
                   on the block itself instead. */
                <div style={{ border: `1px solid ${isDropTarget ? gc : NX.border}`, borderRadius: 12, background: NX.surface, boxShadow: isDropTarget ? `0 0 0 2px ${gc}55` : 'none', transition: 'box-shadow 0.12s' }}>
                  {groupHeader(g)}
                  {g.tasks.slice(0, groupBudgets[gi] ?? g.tasks.length).map((t, ri) => (
                    <TaskRow key={t.id} t={t} editable={canEditTask(t)} band={ri % 2 === 1} cols={cols} customFields={customFields} template={template} store={store} people={people} selected={selected.has(t.id)} toggleSel={toggleSel} onPick={pickRow} onOpen={onOpen}
                      onMove={store.moveTask && !t.hrChecklist && canEditTask(t) ? setMoving : null}
                      personWidth={personWidth} groupColor={gc} projectOptions={projectOptions} onDragStartRow={(id) => { setDragId(id); setDragFrom(g.key); }} onDragEndRow={() => { setDragId(null); setDragFrom(null); setDropKey(null); setDropRow(null); }}
                      onRowDragOver={manualSort ? rowDragOver(g, t) : undefined}
                      onRowDrop={manualSort ? rowDrop(g, t) : undefined}
                      onRowDragLeave={manualSort ? rowDragLeave(g, t) : undefined}
                      dropEdge={manualSort && dropRow?.taskId === t.id && dropRow.groupKey === g.key ? dropRow.edge : null} formula={formula} />
                  ))}
                  {showTotals && anyTotal && groups.length > 1 && totalsRow(g.tasks, false)}
                  {!g.cubby && <AddTaskInline store={store} lockedProjectId={lockedProjectId} defaults={effGroup === 'section' && customSections?.personal ? {} : groupAddDefaults(effGroup, g.key, g)} onFullCreate={onFullCreate}
                    onAdded={effGroup === 'section' && customSections?.personal && g.key !== '-' ? (made) => { if (made?.id) customSections.move([made.id], g.key); } : null} />}
                </div>
              )}
            </div>
          );
        })}
        {/* Grows the render budget as it comes into view - see ROW_BATCH. Kept
            in the flow (not fixed) so it only fires while the user is actually
            near the end of the list. */}
        {showTotals && (
          <div style={{ marginTop: 16, border: `1px solid ${NX.border}`, borderRadius: 12 }}>
            {totalsRow(visible, true)}
          </div>
        )}
        {effGroup === 'section' && customSections && (
          <div style={{ marginTop: 16 }}><AddSectionButton sec={customSections} /></div>
        )}
        {renderBudget < totalRows && (
          <div ref={moreRef} style={{ padding: '18px 2px', textAlign: 'center', fontSize: 13, color: NX.faint }}>
            Showing {renderBudget} of {totalRows}
            <button onClick={() => setRenderBudget(totalRows)}
              style={{ ...btn('ghost'), fontSize: 13, padding: '4px 10px', marginLeft: 8 }}>
              Show all
            </button>
          </div>
        )}
      </div>
      {formulaField && (
        <FormulaFieldModal field={formulaField} store={store} lockedProjectId={lockedProjectId} previewTasks={visible}
          readOnly={!canManageFields} onClose={() => setFormulaField(null)}
          onSave={(d) => store.updateCustomField(formulaField.id, d)} />
      )}
      {moving && <MoveTaskModal taskId={moving} onClose={() => setMoving(null)} />}
    </div>
  );
}

/** A row's own menu (Oct 22 2026): Open Task, Add To / Remove From My Day
 *  (any task you can see - it is your own list), and Move To... - the move a
 *  drag cannot make (under another task, or out to the top) - only on a row
 *  the person can edit (`onMove`). */
function RowMenu({ t, onOpen, onMove }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const stop = (e) => e.stopPropagation();
  const item = { ...btn('ghost'), width: '100%', justifyContent: 'flex-start', gap: 8, fontSize: 13, color: NX.ink };
  return (
    <span onClick={stop} onMouseDown={stop} style={{ display: 'inline-flex', marginLeft: 'auto', flexShrink: 0 }}>
      <button ref={ref} type="button" onClick={() => setOpen((o) => !o)} title="More Actions"
        aria-label={`More actions for ${t.title}`} aria-haspopup="menu" aria-expanded={open}
        style={{ ...btn('ghost'), padding: 2, color: NX.faint }}>
        <MoreHorizontal size={14} />
      </button>
      <AnchoredMenu anchorRef={ref} open={open} onClose={() => setOpen(false)} align="end" aria-label="Task Actions"
        style={{ width: 180, background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 4 }}>
        <button type="button" role="menuitem" onClick={() => { setOpen(false); onOpen(t.id); }} style={item}>
          <Maximize2 size={13} style={{ color: NX.faint }} />Open Task
        </button>
        <MyDayMenuItem task={t} style={item} onDone={() => setOpen(false)} />
        {onMove && (
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onMove(t.id); }} style={item}>
            <MoveRight size={13} style={{ color: NX.faint }} />Move To...
          </button>
        )}
      </AnchoredMenu>
    </span>
  );
}
