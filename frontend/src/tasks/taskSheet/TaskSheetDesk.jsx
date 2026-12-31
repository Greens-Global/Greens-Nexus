// A task on a computer is one conversation (Tasks Round 2, approved by Neil -
// the shape the ticket sheet has had since 12/05/2026). No tabs: ONE page
// that reads top to bottom - the title, one plain sentence under it, where it
// came from, the description, the checklist, the subtasks, the files, then
// the comments and the task's changes in one time order - with the comment
// box always in view at the foot. The everyday fields stand in a column
// beside it (TaskFields.jsx), the rest under its More Details.
//
// The header is the ticket's (12/11/2026): the task's number and project on a
// quiet line, Mark Complete the one button with words, then Discuss in Teams
// (Neil, 12/05/2026 - its own rules, components/DiscussInTeams.jsx, still
// left of Share), Share, "..." and close as plain icons. "..." names every
// other action: My Day, Copy Task Link, Expand, Edit, Duplicate, Move To...,
// Convert to Ticket, Save as Template, Milestone and Delete (asked first).
//
// Phones are untouched: under 641px TaskDetailDrawer.jsx keeps its own stack.
// The 11/17 look: hairlines between sections, titles by size and weight, no
// boxes around sections, no pills, no uppercase, no colored bars.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft, CheckCircle2, Circle, Copy, CornerDownRight, Diamond, Link2, Lock,
  Maximize2, Minimize2, MoreHorizontal, MoveRight, Pencil, LayoutTemplate, Share2, Sun, Ticket, Trash2, X, XCircle,
} from 'lucide-react';
import { NX, FONT, btn, isMissed, MISSED_TITLE } from '../theme';
import { useTasks } from '../TasksContext';
import { richBodyHtml, sameDoc } from '../lib';
import { useMyDay } from '../myDay';
import DiscussInTeams from '../../components/DiscussInTeams';
import MentionedIn from '../../components/MentionedIn';
import FromRecord from '../../components/FromRecord';
import DueNegotiation from '../DueNegotiation';
import Checklist from '../Checklist';
import { draftKey, getDraft, hasWords } from '../taskDrafts';
import { FieldHistoryButton } from '../FieldHistoryPopover';
import {
  Row, Pop, MenuItem, Section, FieldsLock, SourceTicketLink, CubbyLink, JobRow, DescriptionInput,
  Approval, AttachmentsTab, SubtasksTab, VIEW_ONLY_TITLE, useCommentAttachments, useCommentHandlers, useFailureLine, notReachedText,
} from '../TaskDetailDrawer';
import TaskFields from './TaskFields';
import TaskThread from './TaskThread';
import { THREAD_VIEWS, commentStamp, useTaskComments } from './threadModel';
import TaskComposer from './TaskComposer';
import { taskSentence } from './taskSentence';
import './taskSheet.css';

const TONE = {
  late: { color: NX.redInk, fontWeight: 600 },
  now: { color: NX.ink, fontWeight: 600 },
  done: { color: 'var(--ok-fg)', fontWeight: 600 },
};

/** The title: wraps like a heading, saves on blur or Enter. */
function TitleBox({ value, completed, onCommit, readOnly = false }) {
  const [v, setV] = useState(value);
  // A title changed elsewhere (a save, another person) replaces the box's.
  const [was, setWas] = useState(value);
  if (was !== value) { setWas(value); setV(value); }
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !el.scrollHeight) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [v]);
  return (
    <textarea ref={ref} rows={1} value={v} readOnly={readOnly} aria-label="Task name" className="tsk-title nx-inline-edit"
      onChange={(e) => setV(e.target.value.replace(/\n/g, ' '))}
      onBlur={() => { if (!readOnly) onCommit(v); }}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
      style={{ color: completed ? NX.faint : NX.ink, textDecoration: completed ? 'line-through' : 'none' }} />
  );
}

/** "Add To My Day" / "Remove From My Day" as a row of the "..." menu. */
function MyDayRow({ task, close }) {
  const myDay = useMyDay();
  if (!task?.id || !myDay.me) return null;
  const on = myDay.has(task.id);
  return (
    <MenuItem icon={<Sun size={14} style={{ color: on ? NX.amber : undefined }} fill={on ? 'currentColor' : 'none'} />}
      onClick={() => { close(); if (on) myDay.remove(task); else myDay.add(task); }}>
      {on ? 'Remove From My Day' : 'Add To My Day'}
    </MenuItem>
  );
}

/** The description's frame and toolbar, only while it is being edited. */
// The toolbar stays MOUNTED and is only hidden while the box is at rest
// (`.tsk-desc:not(.is-editing) .rd-toolbar`): its Attach menu is a portal and
// its file pickers live inside it, so unmounting it on blur took the menu and
// the picker away mid-click. React's focus events bubble through portals, so
// focus moving into that menu cancels the pending "done editing".
function EditOnFocus({ children }) {
  const [editing, setEditing] = useState(false);
  const off = useRef(0);
  useEffect(() => () => clearTimeout(off.current), []);
  return (
    <div className={`tsk-desc${editing ? ' is-editing' : ''}`}
      onFocus={() => { clearTimeout(off.current); setEditing(true); }}
      onBlur={() => { clearTimeout(off.current); off.current = setTimeout(() => setEditing(false), 120); }}>
      {children(editing)}
    </div>
  );
}

const Sep = () => <div role="separator" style={{ height: 1, background: NX.border2, margin: '4px 6px' }} />;

export default function TaskSheetDesk(props) {
  const {
    task, parent, activeId, trail, taskById, canEdit, canComment, canEditProject, canEditTask, people, nameOf, myEmail,
    projectName, teamName, teams, projects, subtasks, createTask, updateTask, getComments, addComment, refresh, patch,
    blockedBy, blocking, depCandidates, addDependency, removeDependency, setDependencyType, setLag, setScheduleMode,
    shared, teamsChatOf, focusComment, initialTab, composerFocus,
    onMarkComplete, onShare, onBack, onOpenParent, onEdit, onDuplicate, onMove, onConvert, onSaveTemplate, onDelete,
    onOpenSub, onMoveSub, onOpenTicket, onLeave, expanded, onToggleExpand,
  } = props;
  const { statusMeta = {} } = useTasks();
  const readOnly = !canEdit;
  const [view, setView] = useState('all');
  const [comments, reloadComments, readFailed] = useTaskComments(task.id, getComments, commentStamp(task));
  const [attachments, reloadAttachments] = useCommentAttachments(task.id);
  // Who the last comment or reply named that cannot open the task.
  const [notReached, setNotReached] = useFailureLine(task.id);
  const sayNotReached = (c) => setNotReached(notReachedText(c?.notReached));
  const handlers = useCommentHandlers(task, addComment, reloadComments, { canComment, canPin: canEditProject, onPosted: sayNotReached });
  const where = task.projectId ? projectName(task.projectId) : '';
  const sentence = taskSentence(task, { myEmail, nameOf, projectName, statusMeta, shared });
  const hasApproval = !!task.approvalStatus && task.approvalStatus !== 'none';
  const backTitle = trail.length && taskById[trail[trail.length - 1]] ? `Back to ${taskById[trail[trail.length - 1]].title}` : 'Close';

  // Opened for the conversation (a bell about a comment, the Replies log,
  // initialTab "comments" / "activity"): the page starts at the thread.
  const scrollRef = useRef(null);
  const threadHead = useRef(null);
  useEffect(() => {
    if (!focusComment && initialTab !== 'comments' && initialTab !== 'activity') return;
    threadHead.current?.scrollIntoView?.({ block: 'start' });
  }, [activeId]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Keep Editing on the unsent prompt: back to the comment box.
  const composerRef = useRef(null);
  useEffect(() => {
    if (!composerFocus) return;
    const box = composerRef.current?.querySelector?.('[contenteditable="true"]');
    composerRef.current?.scrollIntoView?.({ block: 'nearest' });
    box?.focus?.();
  }, [composerFocus]);

  const copyLink = () => { navigator.clipboard?.writeText(`${window.location.origin}${window.location.pathname}?task=${task.id}`); };
  const missed = isMissed(task);
  const outline = { ...btn('outline'), padding: '6px 10px', fontSize: 12, color: NX.dim, textDecoration: 'none', whiteSpace: 'nowrap' };

  return (
    <div className="tsk" data-testid="task-sheet-desk">
      <div className="tsk-head">
        <div className="tsk-titlerow nx-hist-row">
          {parent && (
            <button type="button" onClick={onOpenParent} title={`Back to ${parent.title}`} aria-label="Back to main task" style={{ ...btn('ghost'), padding: 4, color: NX.faint, marginTop: 4 }}><ArrowLeft size={18} /></button>
          )}
          <TitleBox key={activeId} value={task.title} completed={task.completed} readOnly={readOnly}
            onCommit={(v) => v.trim() && v !== task.title && patch({ title: v.trim() })} />
          <span style={{ display: 'inline-flex', flexShrink: 0, marginTop: 8 }}><FieldHistoryButton field="title" label="Title" /></span>
          <div className="tsk-acts">
            <button type="button" onClick={onMarkComplete} disabled={!canEdit}
              title={!canEdit ? VIEW_ONLY_TITLE : missed ? MISSED_TITLE : task.completed ? 'Completed' : 'Mark Complete'}
              style={{ ...outline, color: missed ? NX.dim : task.completed ? NX.green : NX.dim, ...(!canEdit ? { cursor: 'default', opacity: 0.6 } : null) }}>
              {missed ? <XCircle size={15} /> : task.completed ? <CheckCircle2 size={15} style={{ color: NX.green }} /> : <Circle size={15} />}
              {missed ? 'Missed' : task.completed ? 'Completed' : 'Mark Complete'}
            </button>
            {/* Discuss in Teams (Neil, 12/05/2026), left of Share: one Teams
                chat with the task's people. Both are icons, as on the ticket. */}
            <DiscussInTeams {...teamsChatOf} iconOnly iconSize={17} className="tsk-ico" />
            {canEdit && <button type="button" onClick={onShare} title="Share" aria-label="Share" className="tsk-ico"><Share2 size={17} /></button>}
            <Pop width={230} trigger={(t) => (
              <button type="button" onClick={t} title="More Actions" aria-label="More Actions" className="tsk-ico"><MoreHorizontal size={18} /></button>
            )}>
              {(close) => (
                <>
                  <MyDayRow task={task} close={close} />
                  <MenuItem icon={<Link2 size={14} />} onClick={() => { close(); copyLink(); }}>Copy Task Link</MenuItem>
                  <MenuItem icon={expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />} onClick={() => { close(); onToggleExpand(); }}>
                    {expanded ? 'Collapse' : 'Expand'}
                  </MenuItem>
                  {canEdit && <Sep />}
                  {onEdit && canEdit && <MenuItem icon={<Pencil size={14} />} onClick={() => { close(); onEdit(activeId); }}>Edit Task</MenuItem>}
                  {canEdit && <MenuItem icon={<Copy size={14} />} onClick={() => { close(); onDuplicate(); }}>Duplicate Task</MenuItem>}
                  {canEdit && !task.hrChecklist && <MenuItem icon={<MoveRight size={14} />} onClick={() => { close(); onMove(); }}>Move To...</MenuItem>}
                  {/* Filed as a task when it is really a request for a team
                      (Neil, 10/05: "employees ... may still do it as a task"). */}
                  <MenuItem icon={<Ticket size={14} />} onClick={() => { close(); onConvert(); }}>Convert to Ticket</MenuItem>
                  {canEdit && <MenuItem icon={<LayoutTemplate size={14} />} onClick={() => { close(); onSaveTemplate(); }}>Save as Template</MenuItem>}
                  {canEdit && (
                    <MenuItem icon={<Diamond size={14} style={{ color: task.isMilestone ? NX.purpleInk : undefined }} />} onClick={() => { close(); patch({ isMilestone: !task.isMilestone }); }}>
                      {task.isMilestone ? 'Unmark Milestone' : 'Mark as Milestone'}
                    </MenuItem>
                  )}
                  {canEdit && <Sep />}
                  {canEdit && (
                    <MenuItem danger icon={<Trash2 size={14} />} onClick={() => { close(); onDelete(); }}>
                      {task.parentTaskId ? 'Delete Subtask' : 'Delete Task'}
                    </MenuItem>
                  )}
                </>
              )}
            </Pop>
            <button type="button" onClick={onBack} title={backTitle} aria-label={backTitle} className="tsk-ico"><X size={19} /></button>
          </div>
        </div>
        {/* Whose subtask this is, under the title (Sagar, Oct 13 2026) -
            and the way back to it. */}
        {task.parentTaskId && (
          <div data-testid="subtask-of" className="tsk-quiet">
            <CornerDownRight size={14} style={{ color: NX.faint, flexShrink: 0 }} />
            <span>Subtask of</span>
            {parent ? (
              <button type="button" onClick={onOpenParent} title="Open the main task"
                style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: FONT, fontSize: 13, fontWeight: 600, color: NX.blueInk, textAlign: 'left', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {parent.title}
              </button>
            ) : <span style={{ fontWeight: 600 }}>Private Task</span>}
          </div>
        )}
        <div className="tsk-line">
          <p className="tsk-sentence" data-testid="task-sentence" aria-label={[where, sentence.text].filter(Boolean).join(' · ')}>
            {where && `${where} · `}
            {sentence.parts.map((p, i) => (
              <span key={i}>
                <span style={TONE[p.tone] || undefined}>{i === 0 ? p.text.charAt(0).toUpperCase() + p.text.slice(1) : p.text}</span>
                {i < sentence.parts.length - 1 ? ', ' : '.'}
              </span>
            ))}
          </p>
          {/* Answering an extension or a proposed date takes no project role -
              the server checks who may answer - so it is never locked. A
              plain "waiting for" line ends the sentence's line; a panel with
              buttons takes the next one. Keyed by the task: a proposal half
              filled in on a subtask must not stand open on the main task. */}
          <div className="tsk-neg"><DueNegotiation key={task.id} task={task} inline /></div>
        </div>
        {readOnly && (
          <div data-testid="view-only-note" className="tsk-quiet">
            <Lock size={13} style={{ color: NX.faint, flexShrink: 0 }} />
            {canComment
              ? 'You can comment on this task, attach files and log time. Ask the project owner for edit access to change it.'
              : 'You can view this task. Ask the project owner for access to change it or comment.'}
          </div>
        )}
      </div>

      <div className="tsk-body">
        <div className="tsk-conv">
          <div className="tsk-scroll nx-scroll" ref={scrollRef}>
            {/* Where it came from - the ticket (Oct 14 2026), the Cubby task
                it mirrors (Neil, Oct 30 2026), the record it was made from
                (12/05/2026) and the construction Job (Neil, 11/03/2026). */}
            {(task.sourceTicketId || task.cubbyTaskId || task.originRef || task.projectId) && (
              <div className="tsk-origin">
                {task.sourceTicketId && <Row label="From Ticket"><SourceTicketLink ticketId={task.sourceTicketId} onOpen={onOpenTicket} /></Row>}
                {task.cubbyTaskId && <Row label="From Cubby"><CubbyLink taskId={task.id} /></Row>}
                {task.originRef && <FromRecord refKey={task.originRef} onOpened={onLeave} frame={(body) => <Row label="From">{body}</Row>} />}
                {task.projectId && <JobRow projectId={task.projectId} onLeave={onLeave} />}
              </div>
            )}

            <div className="tsk-sec">
              <h3 className="tsk-h tsk-sr">Description</h3>
              {readOnly ? (
                task.description
                  ? <div className="nx-rich-view" data-testid="description-read-only" style={{ color: NX.ink }} dangerouslySetInnerHTML={{ __html: richBodyHtml(task.description, nameOf) }} />
                  : <div style={{ fontSize: 13, color: NX.faint }}>No description.</div>
              ) : (
                <EditOnFocus>{() => (
                  <DescriptionInput key={task.id} task={task} value={task.description || ''} refresh={refresh} bare
                    placeholder="Add a description - what needs doing and why"
                    onCommit={(v) => !sameDoc(v, task.description) && patch({ description: v })} />
                )}</EditOnFocus>
              )}
            </div>

            {/* Checklist (Oct 2026) - open when it has lines (or a line half
                typed), folded when empty. Its heading says how far along it
                is, or - empty - what it is for (Neil, 12/11/2026: keep both,
                and say which is which). */}
            <Section plain key={`checklist:${task.id}`} defaultOpen={(task.checklistTotal || 0) > 0 || hasWords(getDraft(draftKey(task.id, 'checklist')))} title={<>
              Checklist
              <span className="tsk-count">{task.checklistTotal ? `${task.checklistDone || 0} of ${task.checklistTotal} done` : 'Small steps to tick off'}</span>
            </>}>
              <Checklist desk task={task} people={people} canEdit={!readOnly}
                canConvert={canEditProject && !task.hrChecklist} onOpenTask={onOpenSub} />
            </Section>

            {/* Open whenever the task has subtasks (Oct 13 2026). The add row
                keeps its rules (Neil, Oct 14 2026). */}
            <Section plain key={`subtasks:${task.id}`} defaultOpen={subtasks.length > 0 || hasWords(getDraft(draftKey(task.id, 'subtask')))}
              title={<>Subtasks<span className="tsk-count">{subtasks.length ? `${subtasks.filter((s) => s.completed).length} of ${subtasks.length} done` : 'Work with its own owner or date'}</span></>}>
              <SubtasksTab desk task={task} subtasks={subtasks} createTask={createTask} updateTask={updateTask} people={people} onOpenSub={onOpenSub} onMoveSub={onMoveSub} hideHeading
                canAdd={canEditProject} canEditParent={!readOnly} canEditTask={canEditTask} />
            </Section>

            {hasApproval && (
              <div className="tsk-sec">
                <h3 className="tsk-h">Approval</h3>
                <FieldsLock readOnly={readOnly}><Approval task={task} patch={patch} /></FieldsLock>
              </div>
            )}

            <div className="tsk-sec" data-testid="task-files">
              <h3 className={`tsk-h${(task.attachmentIds || []).length ? '' : ' tsk-sr'}`}>
                Attachments
                {(task.attachmentIds || []).length > 0 && <span className="tsk-count">{(task.attachmentIds || []).length}</span>}
              </h3>
              <AttachmentsTab desk task={task} refresh={() => { refresh?.(); reloadAttachments(); }} canAttach={canComment} canRemoveAny={canEditProject}
                onShowOnCard={readOnly ? null : (v) => patch({ cardPreviewMode: v })} />
            </div>

            {/* The notes that link this task with [[ (11/06/2026) - nothing when none. */}
            <MentionedIn refKey={`task:${task.id}`} nameOf={nameOf}
              frame={(title, body) => <div className="tsk-sec"><h3 className="tsk-h">{title}</h3>{body}</div>} />

            <div className="tsk-sec is-thread" ref={threadHead}>
              <div className="tsk-thead">
                <h3 className="tsk-h" style={{ margin: 0 }}>Comments and Activity</h3>
                <span style={{ flex: 1 }} />
                <div role="group" aria-label="Show" className="tsk-views">
                  {THREAD_VIEWS.map(([key, label]) => (
                    <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}>{label}</button>
                  ))}
                </div>
              </div>
              <TaskThread task={task} comments={comments} nameOf={nameOf} myEmail={myEmail} attachments={attachments}
                handlers={handlers} focusComment={focusComment} view={view} readFailed={readFailed} onRetry={reloadComments} />
            </div>
          </div>
          <TaskComposer ref={composerRef} task={task} addComment={addComment} canComment={canComment}
            reloadAttachments={reloadAttachments} notReached={notReached}
            onPosted={(c) => {
              sayNotReached(c);
              reloadComments();
              // The newest comment is at the foot of the page.
              window.requestAnimationFrame?.(() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; });
            }} />
        </div>
        <TaskFields task={task} patch={patch} readOnly={readOnly} canComment={canComment} people={people} nameOf={nameOf} myEmail={myEmail}
          projectName={projectName} teamName={teamName} teams={teams} projects={projects} subtasks={subtasks} updateTask={updateTask}
          blockedBy={blockedBy} blocking={blocking} depCandidates={depCandidates} addDependency={addDependency} removeDependency={removeDependency}
          setDependencyType={setDependencyType} setLag={setLag} setScheduleMode={setScheduleMode} />
      </div>
    </div>
  );
}
