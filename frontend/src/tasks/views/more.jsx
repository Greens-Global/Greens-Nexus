// Task Module - additional view kinds: Timeline (gantt), Files (attachment
// gallery), Workload (per-assignee load). Ported from the export's
// NexusTimelineView / NexusFilesView / NexusWorkloadView to the Nexus idiom.
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorBanner, LoadingState } from '../../components/AsyncState';
import { Diamond, File, FileImage, FileText, Paperclip, Search, AlertTriangle, Download, ChevronDown, ChevronRight, CornerDownRight, ListTree, Check, HardDrive, ExternalLink, Link2, Layers } from 'lucide-react';
import { api } from '../../api';
import { NX, FONT, btn, input as inputStyle, STATUS_META } from '../theme';
import { Avatar, EmptyState, AttachmentViewer, Modal, useIsMobile } from '../components';
import { fmtDate, taskAssignees, localISO, nestSubtaskRows, roleAtLeast } from '../lib';
import AnchoredMenu from '../../components/AnchoredMenu';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { useCanEditTask } from '../canEditTask';
import { toDownloadUrl } from '../../lib/storageView';
import { isEgnyteLink, safeEgnyteHref } from '../egnyteLinks';
import { isWebLink, safeLinkHref, linkHost, linkLabel } from '../webLinks';
import { useTasks } from '../TasksContext';
import { daysFromPixels, dragModeAt, dragDates, describeMove, HANDLE_W } from '../timelineDrag';
import { useRowColorMap, rowColorAttrs } from '../rowColorState';
import { wasSentForApproval } from '../calendarMove';
import { formatHoursWords } from '../../lib/hoursText';

const DAY = 86400000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// LOCAL day: fromISO below is local midnight, so a UTC toISO would step back
// a day east of UTC (India) on every addDays.
const toISO = localISO;
const fromISO = (s) => new Date(s + 'T00:00:00');
const addDays = (iso, n) => { const d = fromISO(iso); d.setDate(d.getDate() + n); return toISO(d); };

// Automatic scheduling (Neil, 11/08/2026, backend task_schedule.py). The
// server places an auto task; the Timeline only shows the mode (a link glyph)
// and warns on a MANUAL successor that starts before its predecessor is done
// (OpenProject's bracket) - never blocks.
const isAuto = (t) => (t?.scheduleMode || 'manual') === 'auto';
// shortcut: weekends only here - the server's rule also skips the company's
// holidays, so the bracket may miss a start that lands on one; it is a hint.
const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;
const addWorkingDays = (iso, n) => {
  let d = fromISO(iso);
  const step = n < 0 ? -1 : 1;
  while (isWeekend(d)) d.setDate(d.getDate() + step);
  for (let i = 0; i < Math.abs(n); i += 1) { d.setDate(d.getDate() + step); while (isWeekend(d)) d.setDate(d.getDate() + step); }
  return toISO(d);
};
/** Working days from a to b inclusive, at least 1 - a task's length. */
const spanWorking = (a, b) => {
  if (!a || !b) return 1;
  let [d, e] = a <= b ? [fromISO(a), fromISO(b)] : [fromISO(b), fromISO(a)];
  let n = 0;
  for (; d <= e; d.setDate(d.getDate() + 1)) if (!isWeekend(d)) n += 1;
  return Math.max(1, n);
};
/** The earliest start the task's predecessors allow - the server's rule per
 *  dependency type (task_schedule._start_by): FS start = due + lag + 1,
 *  SS start = start + lag, FF due = due + lag, SF due = start + lag (the
 *  task's start = that due - its length + 1). '' with none dated. */
export function earliestStart(t, lookup) {
  let best = '';
  const span = spanWorking(t.startOn, t.dueOn);
  for (const id of t.blockedByIds || []) {
    const p = lookup(id);
    const pStart = p?.startOn || p?.dueOn, pDue = p?.dueOn || p?.startOn;
    if (!pDue) continue;
    const lag = (t.dependencyLags || {})[id] || 0;
    const kind = String((t.dependencyTypes || {})[id] || 'FS').toUpperCase();
    let s;
    if (kind === 'SS') s = addWorkingDays(pStart, lag);
    else if (kind === 'FF') s = addWorkingDays(addWorkingDays(pDue, lag), -(span - 1));
    else if (kind === 'SF') s = addWorkingDays(addWorkingDays(pStart, lag), -(span - 1));
    else s = addWorkingDays(pDue, lag + 1);
    if (s > best) best = s;
  }
  return best;
}
export const startsTooEarly = (t, lookup) => !isAuto(t) && !!t.startOn && (() => { const e = earliestStart(t, lookup); return !!e && t.startOn < e; })();
const slipText = (n) => (n > 0 ? `+${n}d` : `${n}d`);


// Initials from a display name or email (e.g. "Sagar Shoundik" → "SS").
const initialsOf = (label = '') => {
  const s = String(label).trim();
  if (!s) return '';
  const parts = s.includes('@') ? s.split('@')[0].split(/[._-]/) : s.split(/\s+/);
  return parts.filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('');
};

// ── Timeline (gantt) ─────────────────────────────────────────────────────────
const DAY_W = 26, ROW_H = 44, LABEL_W = 230;
// Phones (Oct 21 2026): a narrower title column that stays put while the
// dates scroll under it, and bars that let a swipe scroll - a touch drag
// starts only after a long press.
const LABEL_W_PHONE = 128;
const LONG_PRESS_MS = 350;
const PRESS_SLOP = 8;   // px a finger may wander before the press is a scroll
const MAX_TIMELINE_ROWS = 300;
// showSubtasks / onToggleSubtasks (Oct 22 2026): the workspace's "Show
// Subtasks" switch. When it is on, `tasks` already holds the subtasks; each
// one is drawn right under its parent, indented, and the parent gets a
// chevron to fold them away. A subtask whose parent is not on the timeline
// stands on its own with "in <parent>" under its title. `taskById` names
// those parents.
const INDENT = 14, INDENT_PHONE = 8;
export function TimelineView({ tasks, onOpen, nameOf, showSubtasks = false, onToggleSubtasks = null, taskById = null, projectId = null, projectRole = null }) {
  const store = useTasks();
  const { applyServerTask, offerUndo, statusMeta } = store;
  // Schedule baselines (Neil, 11/08/2026): a project's dates frozen on a
  // day. The menu lists them; the one picked draws every baselined bar as a
  // gray ghost under the current one with the due date's slip at its end,
  // and opens the Changes Since panel. Taken by editors, deleted by the owner.
  const [baselines, setBaselines] = useState(null);     // null = not loaded yet
  const [blOpen, setBlOpen] = useState(false);
  const [baseline, setBaseline] = useState(null);       // the picked diff
  const [panel, setPanel] = useState(false);
  const blRef = useRef(null);
  const canTakeBaseline = !!projectId && (projectRole == null || roleAtLeast(projectRole, 'editor'));
  const canDeleteBaseline = !!projectId && (projectRole == null || roleAtLeast(projectRole, 'owner'));
  const loadBaselines = () => api.getTaskProjectBaselines(projectId).then((r) => setBaselines(r || [])).catch(() => setBaselines([]));
  const openBaselines = () => { if (baselines === null) loadBaselines(); setBlOpen((o) => !o); };
  const pickBaseline = async (b) => {
    setBlOpen(false);
    try {
      const d = await api.getTaskProjectBaselineDiff(projectId, b.id);
      setBaseline(d);
      setPanel(true);
    } catch (err) { say(err?.message || 'That baseline could not be loaded.'); }
  };
  const takeBaseline = async () => {
    setBlOpen(false);
    try {
      const b = await api.takeTaskProjectBaseline(projectId);
      setBaselines((prev) => [b, ...(prev || [])]);
      say(`Baseline "${b.name}" saved with ${b.count} task${b.count === 1 ? '' : 's'}.`);
    } catch (err) { say(err?.message || 'The baseline could not be saved.'); }
  };
  const deleteBaseline = async (b) => {
    await api.deleteTaskProjectBaseline(projectId, b.id);
    setBaselines((prev) => (prev || []).filter((x) => x.id !== b.id));
    if (baseline?.id === b.id) { setBaseline(null); setPanel(false); }
  };
  const clearBaseline = () => { setBaseline(null); setPanel(false); };
  const ghostOf = useMemo(() => new Map((baseline?.snapshot || []).map((s) => [s.id, s])), [baseline]);
  const slipOf = useMemo(() => new Map((baseline?.moved || []).map((m) => [m.id, m.slipDays])), [baseline]);
  // A read-only person sees the bars but cannot drag them (Oct 22 2026).
  const canEditTask = useCanEditTask(store);
  // Conditional row colors (Oct 22 2026): the title column gets the accent
  // and tint like a list row; the bar itself keeps its status color and gains
  // a thin outline in the rule's color.
  const rowColors = useRowColorMap();
  const [collapsed, setCollapsed] = useState(() => new Set());
  const toggleFold = (id) => setCollapsed((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  // Drag (Oct 2026): a bar moves, or its start / end edge stretches. The bar
  // follows the pointer by whole days; on release the server moves the task
  // AND pushes whatever waits on it (POST /tasks/{id}/reschedule), and the
  // notice says what moved. `justDragged` keeps the click that ends a drag
  // from also opening the task.
  const [drag, setDrag] = useState(null);           // { id, mode, startX, days }
  const [busyId, setBusyId] = useState(null);
  const [notice, setNotice] = useState('');
  const justDragged = useRef(false);
  const noticeTimer = useRef(null);
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  const isMobile = useIsMobile();
  const labelW = isMobile ? LABEL_W_PHONE : LABEL_W;
  // A touch press waiting to become a drag: { id, startX, startY, timer }.
  const press = useRef(null);
  const cancelPress = () => { if (press.current) { clearTimeout(press.current.timer); press.current = null; } };
  useEffect(() => () => clearTimeout(press.current?.timer), []);
  // Once a long press has picked a bar up, the finger drags the bar, not the
  // page: the bars allow panning (touch-action pan-x pan-y) so a plain swipe
  // scrolls, and this holds the page still for the drag itself.
  const touchDragging = !!drag?.touch;
  useEffect(() => {
    if (!touchDragging) return undefined;
    const hold = (e) => { if (e.cancelable) e.preventDefault(); };
    document.addEventListener('touchmove', hold, { passive: false });
    return () => document.removeEventListener('touchmove', hold);
  }, [touchDragging]);
  const say = (text) => {
    clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = setTimeout(() => setNotice(''), 6000);
  };
  const allDated = useMemo(() => tasks.filter((t) => t.startOn || t.dueOn), [tasks]);
  // Subtasks nested under their parents when they are shown; otherwise the
  // rows exactly as before, one per task.
  const entries = useMemo(() => (showSubtasks
    ? nestSubtaskRows(allDated, allDated, { collapsed, taskById })
    : allDated.map((t) => ({ task: t, depth: 0, crumb: '', kids: 0 }))), [allDated, showSubtasks, collapsed, taskById]);
  // Render cap: each timeline row draws a label, grid line, bar and dependency
  // arrows; thousands of rows freeze the tab. Cap the rows (the Gantt geometry,
  // rowOf and gridH all derive from this, so capping here keeps them consistent).
  const shownEntries = entries.length > MAX_TIMELINE_ROWS ? entries.slice(0, MAX_TIMELINE_ROWS) : entries;
  const rows = useMemo(() => shownEntries.map((e) => e.task), [shownEntries]);
  const { start, totalDays } = useMemo(() => {
    const dates = rows.flatMap((t) => [t.startOn, t.dueOn].filter(Boolean));
    const min = dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : toISO(new Date());
    const max = dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : toISO(new Date());
    const s = addDays(min, -3);
    const days = Math.max(42, Math.round((fromISO(max).getTime() - fromISO(s).getTime()) / DAY) + 10);
    return { start: s, totalDays: days };
  }, [rows]);

  const subtaskSwitch = onToggleSubtasks && (
    <button type="button" onClick={onToggleSubtasks} aria-pressed={!!showSubtasks}
      title={showSubtasks ? 'Hide the subtasks' : 'Show each subtask under its main task'}
      style={{ ...btn('outline'), fontSize: 13, color: showSubtasks ? NX.blueInk : NX.dim, flexShrink: 0 }}>
      <ListTree size={14} /> Show Subtasks {showSubtasks && <Check size={13} />}
    </button>
  );
  if (rows.length === 0) {
    return (
      <div style={{ padding: 16 }}>
        {subtaskSwitch && <div style={{ marginBottom: 8 }}>{subtaskSwitch}</div>}
        <EmptyState icon={Diamond} title="Nothing Scheduled" hint="Give tasks a start or due date to see them on the timeline." />
      </div>
    );
  }

  const dayOffset = (iso) => Math.round((fromISO(iso).getTime() - fromISO(start).getTime()) / DAY);
  // The dragged bar is drawn where the pointer has taken it, arrows included.
  const previewOf = (t) => {
    if (!drag || drag.id !== t.id || !drag.days) return t;
    const d = dragDates(t, drag.mode, drag.days);
    return d ? { ...t, ...d } : t;
  };
  const barGeom = (raw) => {
    const t = previewOf(raw);
    const s = t.startOn || t.dueOn, e = t.dueOn || t.startOn;
    return { left: dayOffset(s) * DAY_W, width: Math.max(DAY_W, (dayOffset(e) - dayOffset(s) + 1) * DAY_W) };
  };

  const onBarPointerDown = (t, e) => {
    if (e.button !== 0 || busyId || !canEditTask(t)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    let mode = t.isMilestone ? 'move' : dragModeAt(e.clientX - rect.left, rect.width || barGeom(t).width);
    // An auto task's start is computed: dragging it changes its length only.
    if (isAuto(t) && mode === 'move') mode = 'end';
    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      // A finger or a stylus (an iPad pencil pans the page the same way under
      // touch-action pan-x pan-y): wait for a long press, so a swipe across
      // the bars scrolls. A mouse drags at once, as before.
      cancelPress();
      const el = e.currentTarget, pointerId = e.pointerId, startX = e.clientX, startY = e.clientY;
      press.current = {
        id: t.id, startX, startY,
        timer: setTimeout(() => {
          press.current = null;
          try { el.setPointerCapture?.(pointerId); } catch { /* the pointer already left */ }
          navigator.vibrate?.(10);
          setDrag({ id: t.id, mode, startX, days: 0, touch: true });
        }, LONG_PRESS_MS),
      };
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag({ id: t.id, mode, startX: e.clientX, days: 0 });
  };
  const onBarPointerMove = (t, e) => {
    if (press.current?.id === t.id) {
      // Moved before the long press landed: it is a scroll, not a drag.
      if (Math.hypot(e.clientX - press.current.startX, e.clientY - press.current.startY) > PRESS_SLOP) cancelPress();
      return;
    }
    if (!drag || drag.id !== t.id) return;
    const days = daysFromPixels(e.clientX - drag.startX);
    if (days !== drag.days) setDrag({ ...drag, days });
  };
  const onBarPointerUp = async (t, e) => {
    if (press.current?.id === t.id) { cancelPress(); return; }   // a tap: the click opens it
    if (!drag || drag.id !== t.id) return;
    const days = daysFromPixels(e.clientX - drag.startX);
    const dates = dragDates(t, drag.mode, days);
    setDrag(null);
    // Any real travel swallows the trailing click, whether or not it netted a
    // new date - a wobble back to the same day must not open the drawer.
    if (Math.abs(e.clientX - drag.startX) > 6) {   // a quarter day: a wobble is still a click
      justDragged.current = true;
      setTimeout(() => { justDragged.current = false; }, 0);
    }
    if (!dates) return;
    setBusyId(t.id);
    try {
      const res = await api.rescheduleTask(t.id, { start_on: dates.startOn, due_on: dates.dueOn });
      if (res?.task) applyServerTask(res.task);
      for (const m of res?.moved || []) applyServerTask(m);
      if (wasSentForApproval(res?.task, dates)) {
        // Held for approval (task_due.needs_approval): the bar stays where it
        // was. Said the way the store's announceHeld says it, Withdraw as Undo.
        say(`Due date change sent for approval - "${t.title}" stays due ${fmtDate(res.task.dueOn)} until it is approved.`);
        offerUndo?.('Due date change sent for approval', () => {
          api.withdrawTaskDue(t.id).then((x) => x && applyServerTask(x)).catch(() => {});
        });
        return;
      }
      const text = describeMove(t.title, dates, (res?.moved || []).length, (res?.skipped || []).length, fmtDate);
      say(res?.cascadeError ? `${text}. The tasks waiting on it did not move: ${res.cascadeError}` : text);
    } catch (err) {
      say(err?.message || 'That move did not save. Try again.');
    } finally {
      setBusyId(null);
    }
  };
  const openUnlessDragged = (id) => { if (!justDragged.current) onOpen(id); };
  const cursorFor = (t) => {
    if (drag && drag.id === t.id) return drag.mode === 'move' ? 'grabbing' : 'ew-resize';
    return canEditTask(t) ? (isAuto(t) ? 'ew-resize' : 'grab') : 'pointer';
  };
  const lookup = (id) => taskById?.[id] || rows.find((r) => r.id === id) || null;
  const rowOf = new Map(rows.map((t, i) => [t.id, i]));
  const weeks = [];
  for (let i = 0; i < totalDays; i += 7) { const d = fromISO(addDays(start, i)); weeks.push({ x: i * DAY_W, label: `${d.getDate()}`, month: d.getDate() <= 7 ? MONTHS[d.getMonth()] : '' }); }
  const todayX = dayOffset(toISO(new Date())) * DAY_W;
  const gridW = totalDays * DAY_W, gridH = Math.max(rows.length * ROW_H, 120);
  // Opens on today (12/27/2026): a project with one old date opened years back
  // on an empty grid. Once per timeline - after that the scroll is the person's.
  const openOnToday = (el) => {
    if (!el || el.dataset.placed || !rows.length) return;
    el.dataset.placed = '1';
    if (todayX > 0 && todayX <= gridW) el.scrollLeft = Math.max(0, todayX - (el.clientWidth - labelW) / 3);
  };

  return (
    <>
    {entries.length > MAX_TIMELINE_ROWS && (
      <div style={{ margin: '16px 16px 0', padding: '8px 12px', borderRadius: 8, background: NX.border2, color: NX.dim, fontSize: 12, fontFamily: FONT }}>
        Showing {MAX_TIMELINE_ROWS} of {entries.length} scheduled tasks - filter to narrow the timeline.
      </div>
    )}
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: '12px 16px 0' }}>
      {subtaskSwitch}
      {projectId && (
        <span ref={blRef} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button type="button" onClick={openBaselines} aria-haspopup="menu" aria-expanded={blOpen}
            title="Save today's dates as a baseline, or compare the schedule with a saved one"
            style={{ ...btn('outline'), fontSize: 13, color: baseline ? NX.blueInk : NX.dim }}>
            <Layers size={14} /> {baseline ? baseline.name : 'Baseline'} <ChevronDown size={12} />
          </button>
          {baseline && !isMobile && (
            <button type="button" onClick={clearBaseline} title="Hide the baseline" style={{ ...btn('ghost'), padding: '4px 8px', fontSize: 12, color: NX.dim }}>Clear</button>
          )}
          <AnchoredMenu anchorRef={blRef} open={blOpen} onClose={() => setBlOpen(false)}
            style={{ width: 300, background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 4, fontFamily: FONT }}>
            {canTakeBaseline && (
              <button type="button" role="menuitem" className="nx-menu-row" onClick={takeBaseline}
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', padding: '8px 9px', borderRadius: 7, border: 'none', cursor: 'pointer', fontSize: 13, fontFamily: FONT, color: NX.ink, background: 'transparent' }}>
                <Layers size={14} /> Take Baseline
              </button>
            )}
            {baselines === null ? <div style={{ padding: 9, fontSize: 12, color: NX.faint }}>Loading…</div>
              : baselines.length === 0 ? <div style={{ padding: 9, fontSize: 12, color: NX.faint }}>No baselines yet. Take one to compare the schedule later.</div>
              : baselines.map((b) => (
                <div key={b.id} role="menuitem" className="nx-menu-row" style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 4px 4px 9px', borderRadius: 7 }}>
                  <button type="button" onClick={() => pickBaseline(b)} aria-current={baseline?.id === b.id || undefined}
                    style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, textAlign: 'left', border: 'none', background: 'transparent', cursor: 'pointer', padding: '4px 0', fontFamily: FONT }}>
                    <span style={{ fontSize: 13, color: NX.ink, fontWeight: baseline?.id === b.id ? 700 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>{b.name}</span>
                    <span style={{ fontSize: 11, color: NX.faint }}>{fmtDate(b.takenAt)} · {b.count} task{b.count === 1 ? '' : 's'}{b.takenBy ? ` · ${nameOf ? nameOf(b.takenBy) : b.takenBy}` : ''}</span>
                  </button>
                  {canDeleteBaseline && (
                    <HoldButton label="Delete" doneLabel="Deleted" size="sm" holdMs={HOLD_RECORD_MS} ariaLabel={`Delete baseline ${b.name}`}
                      onConfirm={() => deleteBaseline(b)} />
                  )}
                </div>
              ))}
          </AnchoredMenu>
        </span>
      )}
      {/* On a phone the hint takes its own line under the buttons - squeezed beside two of them it wrapped into a column of single words. */}
      <div role="status" aria-live="polite" style={{ flex: 1, minWidth: isMobile && projectId ? '100%' : 0, minHeight: 18, fontSize: 12, fontFamily: FONT, color: notice ? NX.ink : NX.faint }}>
        {notice || (rows.some(canEditTask)
          ? 'Drag a bar to move it, or its edge to change the start or due date. Tasks waiting on it move with it.'
          : 'You can view these dates. Ask the project owner for edit access to change them.')}
      </div>
    </div>
    <div ref={openOnToday} className="nx-scroll" style={{ margin: 16, overflow: 'auto', border: `1px solid ${NX.border}`, borderRadius: 14, background: NX.surface, fontFamily: FONT }}>
      <div style={{ width: labelW + gridW }}>
        <div style={{ position: 'sticky', top: 0, zIndex: 10, display: 'flex', borderBottom: `1px solid ${NX.border}`, background: NX.surface }}>
          <div style={{ width: labelW, flexShrink: 0, borderRight: `1px solid ${NX.border}`, position: 'sticky', left: 0, zIndex: 1, background: NX.surface }} />
          <div style={{ position: 'relative', width: gridW, height: 40 }}>
            {weeks.map((w, i) => (
              <div key={i} style={{ position: 'absolute', top: 0, height: '100%', borderLeft: `1px solid ${NX.border2}`, paddingLeft: 4, fontSize: 11, color: NX.faint, left: w.x }}>
                {w.month && <span style={{ fontWeight: 700, color: NX.ink }}>{w.month} </span>}{w.label}
              </div>
            ))}
            {todayX >= 0 && todayX <= gridW && <div data-today-line="" style={{ position: 'absolute', top: 0, height: '100%', width: 2, background: 'var(--wk-live)', left: todayX }} />}
          </div>
        </div>
        <div style={{ display: 'flex' }}>
          <div data-testid="timeline-titles" style={{ width: labelW, flexShrink: 0, borderRight: `1px solid ${NX.border}`, position: 'sticky', left: 0, zIndex: 4, background: NX.surface }}>
            {shownEntries.map(({ task: t, depth, crumb, kids }) => {
              const pad = isMobile ? 8 : 12;
              const rc = rowColors?.get(t.id) || null;
              const rcAttrs = rowColorAttrs(rc);
              const indent = Math.min(depth, isMobile ? 3 : 8) * (isMobile ? INDENT_PHONE : INDENT);
              const title = (
                <button key={t.id} onClick={() => onOpen(t.id)} title={isMobile || crumb ? `${t.title}${crumb ? ` (subtask of ${crumb})` : ''}` : rc ? `Colored ${rc.name}` : undefined}
                  aria-label={rc ? `${t.title}, colored ${rc.name}` : undefined}
                  data-depth={showSubtasks ? depth : undefined}
                  style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 1, height: '100%', width: '100%', minWidth: 0, flex: 1, border: 'none', padding: showSubtasks ? `0 ${pad}px 0 0` : `0 ${pad}px`, textAlign: 'left', background: 'transparent', cursor: 'pointer', fontSize: 12, fontFamily: FONT }}>
                  <span style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: NX.ink, ...(rc?.bold ? { fontWeight: 700, color: 'var(--rc-ink)' } : null) }}>{t.title}</span>
                  {crumb && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, maxWidth: '100%', fontSize: 11, color: NX.faint, overflow: 'hidden' }}>
                      <CornerDownRight size={10} style={{ flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>in {crumb}</span>
                    </span>
                  )}
                </button>
              );
              if (!showSubtasks) return <div key={t.id} className={rcAttrs.className || undefined} data-row-color={rc?.id} style={{ height: ROW_H, boxSizing: 'border-box', borderBottom: `1px solid ${NX.border2}`, ...rcAttrs.style }}>{title}</div>;
              return (
                <div key={t.id} data-timeline-row={t.id} className={rcAttrs.className || undefined} data-row-color={rc?.id} style={{ display: 'flex', alignItems: 'center', height: ROW_H, boxSizing: 'border-box', borderBottom: `1px solid ${NX.border2}`, paddingLeft: pad + indent - (isMobile ? 4 : 6), ...rcAttrs.style }}>
                  {kids > 0 ? (
                    <button type="button" onClick={() => toggleFold(t.id)} aria-expanded={!collapsed.has(t.id)}
                      aria-label={`${collapsed.has(t.id) ? 'Show' : 'Hide'} the subtasks of ${t.title}`}
                      style={{ border: 'none', background: 'transparent', padding: 2, display: 'flex', color: NX.faint, cursor: 'pointer', flexShrink: 0 }}>
                      {collapsed.has(t.id) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    </button>
                  ) : <span style={{ width: 17, flexShrink: 0 }} />}
                  {title}
                </div>
              );
            })}
          </div>
          <div style={{ position: 'relative', width: gridW, height: gridH }}>
            {rows.map((_, i) => <div key={i} style={{ position: 'absolute', left: 0, right: 0, borderBottom: `1px solid ${NX.border2}`, top: (i + 1) * ROW_H - 1 }} />)}
            {todayX >= 0 && todayX <= gridW && <div data-today-line="" style={{ position: 'absolute', top: 0, height: '100%', width: 2, background: 'color-mix(in srgb, var(--wk-live) 60%, transparent)', left: todayX, pointerEvents: 'none' }} />}
            {/* Dependency arrows: blocker → blocked (elbow connector with arrowhead). */}
            <svg style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} width={gridW} height={gridH}>
              {rows.flatMap((t) => (t.blockedByIds || []).map((bid) => {
                if (!rowOf.has(bid)) return null;
                const from = rows[rowOf.get(bid)];
                const fg = barGeom(from), tg = barGeom(t);
                const x1 = fg.left + fg.width, y1 = rowOf.get(bid) * ROW_H + ROW_H / 2;
                const x2 = tg.left, y2 = rowOf.get(t.id) * ROW_H + ROW_H / 2;
                const midX = Math.max(x1 + 12, x2 - 12);
                return (
                  <g key={`${bid}-${t.id}`}>
                    <path d={`M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`} fill="none" stroke="#94a3b8" strokeWidth={1.5} />
                    <path d={`M ${x2} ${y2} l -6 -4 l 0 8 z`} fill="#94a3b8" />
                  </g>
                );
              }))}
            </svg>
            {rows.map((t, i) => {
              const g = barGeom(t);
              const meta = (statusMeta || STATUS_META)[t.status] || { label: t.status, color: NX.dim };
              const dragging = drag?.id === t.id;
              const pointer = {
                onPointerDown: (e) => onBarPointerDown(t, e),
                onPointerMove: (e) => onBarPointerMove(t, e),
                onPointerUp: (e) => onBarPointerUp(t, e),
                onPointerCancel: () => { cancelPress(); setDrag(null); },
                // No long-press callout or text pick-up on a phone.
                onContextMenu: (e) => { if (press.current || drag?.touch) e.preventDefault(); },
              };
              if (t.isMilestone) {
                return <button key={t.id} {...pointer} onClick={() => openUnlessDragged(t.id)} title={t.title} aria-label={t.title} data-bar={t.id} style={{ position: 'absolute', left: g.left, top: i * ROW_H + 10, height: 24, border: 'none', background: 'transparent', cursor: cursorFor(t), touchAction: 'pan-x pan-y', WebkitTouchCallout: 'none', userSelect: 'none', zIndex: dragging ? 3 : 1, opacity: busyId === t.id ? 0.6 : 1 }}><Diamond size={18} fill={meta.color} style={{ color: meta.color }} /></button>;
              }
              const [primary = ''] = taskAssignees(t);
              const ini = primary ? initialsOf(nameOf ? nameOf(primary) : primary) : '';
              const edge = { position: 'absolute', top: 0, bottom: 0, width: HANDLE_W, cursor: 'ew-resize' };
              const rc = rowColors?.get(t.id);
              const auto = isAuto(t);
              const early = startsTooEarly(t, lookup);
              // The baseline's ghost (desktop only - a phone's bars are too small
              // for two) and the due date's slip, red when later, green when earlier.
              const ghost = !isMobile && ghostOf.get(t.id);
              const ghostG = ghost && (ghost.start || ghost.due) ? (() => {
                const s = ghost.start || ghost.due, e = ghost.due || ghost.start;
                return { left: dayOffset(s) * DAY_W, width: Math.max(DAY_W, (dayOffset(e) - dayOffset(s) + 1) * DAY_W) };
              })() : null;
              const slip = !isMobile && baseline ? slipOf.get(t.id) : null;
              const title = `${t.title} (${meta.label})${rc ? ` - ${rc.name}` : ''}${auto ? ' - automatic: starts after its predecessors; drag to change its length' : ''}`;
              return (
                <Fragment key={t.id}>
                {ghostG && (
                  <div data-ghost={t.id} title={`Baseline: ${fmtDate(ghost.start || ghost.due)}${ghost.due && ghost.start && ghost.due !== ghost.start ? ` - ${fmtDate(ghost.due)}` : ''}`}
                    style={{ position: 'absolute', left: ghostG.left, width: ghostG.width, top: i * ROW_H + 37, height: 5, borderRadius: 3, background: '#94a3b8', opacity: 0.7, pointerEvents: 'none' }} />
                )}
                {early && (
                  <span data-early={t.id} role="img" aria-label="Starts before its predecessor finishes" title="Starts before its predecessor finishes"
                    style={{ position: 'absolute', left: g.left - 7, top: i * ROW_H + 6, width: 5, height: 32, borderLeft: `2px solid ${NX.amber}`, borderTop: `2px solid ${NX.amber}`, borderBottom: `2px solid ${NX.amber}`, borderRadius: '2px 0 0 2px', pointerEvents: 'auto', zIndex: 2 }} />
                )}
                <button {...pointer} onClick={() => openUnlessDragged(t.id)} title={title} aria-label={rc ? `${t.title}, colored ${rc.name}` : t.title} data-bar={t.id} data-auto={auto || undefined}
                  style={{ position: 'absolute', left: g.left, width: g.width, top: i * ROW_H + 8, height: 28, display: 'flex', alignItems: 'center', gap: 4, borderRadius: 6, padding: '0 8px', fontSize: 11, fontWeight: 600, color: '#fff', border: 'none', cursor: cursorFor(t), background: meta.color, overflow: 'hidden', touchAction: 'pan-x pan-y', WebkitTouchCallout: 'none', userSelect: 'none', zIndex: dragging ? 3 : 1, opacity: busyId === t.id ? 0.6 : 1, boxShadow: dragging ? '0 6px 18px rgba(0,0,0,0.25)' : 'none', transition: dragging ? 'none' : 'left 0.12s, width 0.12s', ...(rc ? { outline: `2px solid ${rc.hex}`, outlineOffset: 1 } : null) }} data-row-color={rc?.id}>
                  <span style={{ ...edge, left: 0 }} />
                  {auto && <Link2 size={11} aria-hidden="true" style={{ flexShrink: 0, opacity: 0.9 }} />}
                  {ini && <span style={{ flexShrink: 0, fontWeight: 700, opacity: 0.9 }}>{ini}</span>}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.95 }}>{t.title}</span>
                  <span style={{ ...edge, right: 0 }} />
                </button>
                {slip != null && slip !== 0 && (
                  <span data-slip={t.id} title={slip > 0 ? `Due ${slip} working day${slip === 1 ? '' : 's'} later than the baseline` : `Due ${-slip} working day${slip === -1 ? '' : 's'} earlier than the baseline`}
                    style={{ position: 'absolute', left: g.left + g.width + 5, top: i * ROW_H + 14, fontSize: 11, fontWeight: 700, color: slip > 0 ? NX.redInk : NX.green, pointerEvents: 'none', whiteSpace: 'nowrap' }}>
                    {slipText(slip)}
                  </span>
                )}
                </Fragment>
              );
            })}
          </div>
        </div>
      </div>
    </div>
    {panel && baseline && (
      <BaselineChanges baseline={baseline} nameOf={nameOf} onOpen={onOpen} onClose={() => setPanel(false)} onClear={clearBaseline} />
    )}
    </>
  );
}

// The Changes Since panel (a list, so a sheet from the right on a desktop and
// the phone sheet on a phone): Added / Removed / Moved since the baseline,
// Clear hides the ghosts, Close keeps them.
function BaselineChanges({ baseline: b, nameOf, onOpen, onClose, onClear }) {
  const span = (r) => (r.start && r.due && r.start !== r.due ? `${fmtDate(r.start)} - ${fmtDate(r.due)}` : fmtDate(r.due || r.start) || 'No dates');
  const section = (title, rows, line) => (
    <div style={{ marginBottom: 16 }}>
      <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: NX.faint, marginBottom: 6 }}>{title} · {rows.length}</div>
      {rows.length === 0 ? <div style={{ fontSize: 13, color: NX.faint }}>None</div> : rows.map((r) => (
        <button key={r.id} type="button" onClick={() => onOpen?.(r.id)} className="nx-menu-row"
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, width: '100%', textAlign: 'left', padding: '7px 9px', borderRadius: 8, border: 'none', background: 'transparent', cursor: 'pointer', fontFamily: FONT }}>
          <span style={{ fontSize: 13, color: NX.ink, fontWeight: 600 }}>{r.title}</span>
          <span style={{ fontSize: 12, color: NX.dim }}>{line(r)}</span>
        </button>
      ))}
    </div>
  );
  return (
    <Modal title={`Changes Since ${b.name}`} onClose={onClose} width="min(480px, 100vw)" minHeight="auto"
      footer={(
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, width: '100%' }}>
          <button type="button" onClick={onClear} style={{ ...btn('outline'), fontSize: 13 }}>Clear</button>
          <button type="button" onClick={onClose} style={{ ...btn('primary'), fontSize: 13 }}>Close</button>
        </div>
      )}>
      <div style={{ fontSize: 13, color: NX.dim, marginBottom: 14 }}>
        Taken {fmtDate(b.takenAt)}{b.takenBy ? ` by ${nameOf ? nameOf(b.takenBy) : b.takenBy}` : ''} · {b.unchanged} task{b.unchanged === 1 ? '' : 's'} unchanged
      </div>
      {section('Moved', b.moved || [], (m) => (
        <>
          {span(m.from)} <span aria-hidden="true">→</span> {span(m.to)}
          {m.slipDays != null && m.slipDays !== 0 && (
            <span style={{ marginLeft: 6, fontWeight: 700, color: m.slipDays > 0 ? NX.redInk : NX.green }}>{slipText(m.slipDays)}</span>
          )}
        </>
      ))}
      {section('Added', b.added || [], span)}
      {section('Removed', b.removed || [], (r) => `${span(r)} · no longer in the project`)}
    </Modal>
  );
}

// ── Files (attachment gallery across the visible tasks) ──────────────────────
// Web links (Oct 22 2026) are listed with the files, as Planner's Files tab
// lists them: the link icon, the name, the website, opening in a new tab -
// never the viewer or a download, which are for files stored in Nexus.
function iconFor(kind) {
  if (kind === 'egnyte') return <HardDrive size={18} style={{ color: NX.blueInk }} />;
  if (kind === 'link') return <Link2 size={18} style={{ color: NX.blueInk }} />;
  if (kind === 'image') return <FileImage size={18} style={{ color: NX.teal }} />;
  if (kind === 'doc') return <FileText size={18} style={{ color: NX.blueInk }} />;
  return <File size={18} style={{ color: NX.dim }} />;
}
const FILE_LISTS = 500;   // tasks one read answers for (routers/tasks.py MAX_FILE_LISTS)

export function FilesView({ tasks, onOpen, nameOf }) {
  const [atts, setAtts] = useState(null);
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);
  const [query, setQuery] = useState('');
  const [view, setView] = useState(null);   // attachment open in the in-app viewer
  // Read again only when a task with files changed, not on every refresh of the
  // task list (a new array each time, usually with nothing new in it).
  const wanted = useMemo(() => tasks.filter((t) => (t.attachmentIds || []).length)
    .map((t) => `${t.id}|${t.modifiedAt || ''}|${t.attachmentIds.join()}`).sort().join('\n'), [tasks]);
  useEffect(() => {
    let alive = true;
    const ids = wanted ? wanted.split('\n').map((x) => x.split('|')[0]) : [];
    const reads = [];
    for (let i = 0; i < ids.length; i += FILE_LISTS) reads.push(api.getTaskAttachmentsOf(ids.slice(i, i + FILE_LISTS)));
    Promise.all(reads)
      .then((all) => { if (alive) { setAtts(all.flat()); setFailed(false); } })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [wanted, again]);
  const rows = useMemo(() => {
    if (!atts) return null;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    return atts.filter((a) => byId.has(a.taskId)).map((a) => ({ a, t: byId.get(a.taskId) }))
      .sort((x, y) => String(y.a.addedAt || '').localeCompare(String(x.a.addedAt || '')));
  }, [atts, tasks]);

  const files = useMemo(() => {
    if (!rows) return [];
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(({ a, t }) => `${a.name} ${isWebLink(a) ? a.url : ''} ${t.title} ${t.code}`.toLowerCase().includes(q));
  }, [rows, query]);

  return (
    <div style={{ padding: 16, fontFamily: FONT }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 14 }}>
        <div style={{ position: 'relative', width: 300 }}>
          <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: NX.faint }} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search files or tasks…" style={{ ...inputStyle, paddingLeft: 32 }} />
        </div>
        {rows && <span style={{ fontSize: 12, color: NX.dim }}>{files.length} file{files.length === 1 ? '' : 's'}</span>}
      </div>
      {failed && (
        <div style={{ marginBottom: 12 }}>
          <ErrorBanner message={rows ? 'The files could not be refreshed - some may be missing.' : 'The files could not be loaded.'}
            retryLabel="Try Again" onRetry={() => { setFailed(false); setAgain((n) => n + 1); }} />
        </div>
      )}
      {rows === null ? (failed ? null : <LoadingState />)
        : files.length === 0 ? (!failed && <EmptyState icon={Paperclip} title="No Attachments Yet" hint="Files attached to any task show up here." />)
          : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12 }}>
              {files.slice(0, 200).map(({ a, t }) => {
                const href = a.dataUrl || a.url;
                // An Egnyte link (Oct 22 2026) opens in Egnyte, a web link in a
                // new tab - no copy here to view or download.
                const egnyte = isEgnyteLink(a) ? safeEgnyteHref(a) : null;
                const web = isWebLink(a) ? safeLinkHref(a) : null;
                return (
                <div key={a.id} style={{ display: 'flex', flexDirection: 'column', gap: 8, border: `1px solid ${NX.border}`, borderRadius: 12, background: NX.surface, padding: 14 }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
                    {iconFor(a.kind)}
                    {href && egnyte === null && web === null && <a href={toDownloadUrl(href)} download={a.name} title="Download" style={{ color: NX.faint }}><Download size={14} /></a>}
                  </div>
                  {web !== null ? (
                    <a href={web || undefined} target="_blank" rel="noopener noreferrer" title={`Open ${a.url} in a new tab`} data-testid="files-web-link"
                      style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden', fontSize: 13, fontWeight: 600, color: NX.ink, textDecoration: 'none' }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{linkLabel(a)}</span>
                      <ExternalLink size={12} style={{ flexShrink: 0, color: NX.blueInk }} />
                    </a>
                  ) : egnyte !== null ? (
                    <a href={egnyte || undefined} target="_blank" rel="noopener noreferrer" title="Open In Egnyte"
                      style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden', fontSize: 13, fontWeight: 600, color: NX.ink, textDecoration: 'none' }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</span>
                      <ExternalLink size={12} style={{ flexShrink: 0, color: NX.blueInk }} />
                    </a>
                  ) : href ? (
                    // Opens the in-app viewer - never a new tab.
                    <button type="button" onClick={() => setView({ ...a, url: href })} title={`View ${a.name}`}
                      style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: 600, color: NX.ink, background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit' }}>{a.name}</button>
                  ) : (
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: 600, color: NX.faint, textDecoration: 'line-through' }}
                      title="This file failed to upload and isn't available">{a.name}</div>
                  )}
                  <div style={{ fontSize: 11, color: NX.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{web !== null ? linkHost(a.url) : a.size}{a.addedAt ? ` · ${fmtDate(a.addedAt)}` : ''}</div>
                  <button onClick={() => onOpen(t.id)} title={t.title} style={{ display: 'block', width: '100%', textAlign: 'left', marginTop: 2, border: 'none', background: 'transparent', cursor: 'pointer', fontSize: 12, color: NX.blueInk, padding: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.title}
                  </button>
                  {a.addedBy && <div style={{ fontSize: 11, color: NX.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nameOf?.(a.addedBy) || a.addedBy}</div>}
                </div>
                );
              })}
              {files.length > 200 && <div style={{ gridColumn: '1 / -1', padding: '6px 2px', fontSize: 12, color: NX.faint }}>Showing 200 of {files.length} files - search to narrow down.</div>}
            </div>
          )}
      {view && <AttachmentViewer att={view} onClose={() => setView(null)} />}
    </div>
  );
}

// ── Workload (open-task hours per assignee) ──────────────────────────────────
const CAPACITY = 40; // default weekly capacity (Nexus has no per-user capacity field)
export function WorkloadView({ tasks, nameOf, showSubtasks = false, onToggleSubtasks = null }) {
  const rows = useMemo(() => {
    // Counted per ASSIGNEE, not per task: a task two people share is real work
    // on both their plates, and a workload view that credited only the primary
    // would under-report the second person's load - the exact thing this screen
    // exists to show.
    const open = tasks.filter((t) => !t.completed && taskAssignees(t).length);
    const byPerson = new Map();
    for (const t of open) {
      for (const who of taskAssignees(t)) {
        const e = byPerson.get(who) || { email: who, tasks: 0, hours: 0 };
        e.tasks += 1; e.hours += t.estimateHours || 0;
        byPerson.set(who, e);
      }
    }
    return [...byPerson.values()].sort((a, b) => b.hours - a.hours);
  }, [tasks]);
  const maxHours = Math.max(1, CAPACITY, ...rows.map((r) => r.hours));

  // The Board's and the Timeline's switch: a subtask's hours count too.
  const subtasksSwitch = onToggleSubtasks && (
    <button type="button" onClick={onToggleSubtasks} aria-pressed={!!showSubtasks}
      title={showSubtasks ? 'Count main tasks only' : 'Count the hours on subtasks too'}
      style={{ ...btn('outline'), fontSize: 13, color: showSubtasks ? NX.blueInk : NX.dim, flexShrink: 0 }}>
      <ListTree size={14} /> Show Subtasks {showSubtasks && <Check size={13} />}
    </button>
  );

  if (!rows.length) return <div style={{ padding: 16 }}>{subtasksSwitch}<EmptyState icon={AlertTriangle} title="No Assigned Open Tasks" hint="Assign tasks with estimates to see workload." /></div>;

  return (
    <div style={{ margin: 16, border: `1px solid ${NX.border}`, borderRadius: 14, background: NX.surface, padding: 20, fontFamily: FONT }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: NX.ink }}>Team Workload</div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: NX.dim }}>Open task hours vs {CAPACITY}h weekly capacity</span>
          {subtasksSwitch}
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {rows.map((r) => {
          const over = r.hours > CAPACITY;
          return (
            <div key={r.email} style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <div style={{ width: 190, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
                <Avatar email={r.email} name={nameOf(r.email)} size={30} />
                <div style={{ lineHeight: 1.2 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: NX.ink }}>{nameOf(r.email)}</div>
                  <div style={{ fontSize: 11, color: NX.faint }}>{r.tasks} open task{r.tasks === 1 ? '' : 's'}</div>
                </div>
              </div>
              <div style={{ position: 'relative', height: 30, flex: 1, borderRadius: 8, background: NX.surface2, overflow: 'hidden' }}>
                <div style={{ position: 'absolute', top: 0, height: '100%', borderRight: `2px dashed ${NX.faint}`, left: `${(CAPACITY / maxHours) * 100}%` }} />
                <div style={{ display: 'flex', alignItems: 'center', height: '100%', borderRadius: 8, padding: '0 8px', fontSize: 11, fontWeight: 700, color: '#fff', width: `${(r.hours / maxHours) * 100}%`, background: over ? NX.red : NX.blue }}>{formatHoursWords(r.hours, { compact: true })}</div>
              </div>
              <div style={{ width: 116, flexShrink: 0, fontSize: 12 }}>
                {over ? <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontWeight: 600, color: NX.redInk }}><AlertTriangle size={13} /> Over by {formatHoursWords(r.hours - CAPACITY, { compact: true })}</span>
                  : <span style={{ color: NX.dim }}>{formatHoursWords(CAPACITY - r.hours, { compact: true })} free</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
