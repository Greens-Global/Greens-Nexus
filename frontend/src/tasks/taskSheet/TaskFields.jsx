// A task's fields in a column BESIDE its conversation on a computer (Tasks
// Round 2, the shape TicketDetails.jsx gives a ticket): the everyday fields -
// Assignee, Due Date, Priority, Status, Projects, Collaborators, Repeats - and
// under ONE "More Details" the rest of what the Overview and the Properties
// and Dependencies tabs held: Start Date, Team, Section, Show On Card, Labels,
// custom fields, Blocked By / Blocking with their lag, Scheduling, time, the
// approval and the dates. Nothing is gone, it is folded. Whether More Details
// is open is the person's own, kept in this browser.
//
// The controls are the ones the Overview used (MenuSelect, ProjectsField,
// the people menu, DateField, RecurrencePicker...) in their `cell` form, so every dated decision
// they carry still holds: Status and Priority read as dropdowns - a mark, the
// word and a chevron (Neil, Oct 14 2026); Projects is ONE field (Neil, Oct 14
// 2026); Collaborators looks like Assignee (Neil, Oct 14 2026); a change on a
// main task is offered to its subtasks (Neil, Oct 14 2026); Team shows only
// where the project has teams (Neil, Oct 14 2026); a subtask repeats with its
// main task unless changed (Sagar, Oct 14 2026); automatic scheduling (Neil,
// 11/08/2026).
import { useMemo } from 'react';
import { Ban, Check, CheckCircle2, ChevronDown, ChevronRight, Link2, UserPlus, X, PanelTop, CalendarClock, ShieldCheck } from 'lucide-react';
import { useTasks } from '../TasksContext';
import { NX, FONT, PRIORITY_META, PRIORITY_ORDER } from '../theme';
import { Avatar, DateField, useIsMobile } from '../components';
import LocalTimeHint from '../../components/LocalTimeHint';
import AwayHint from '../../components/AwayHint';
import { PriorityMark } from '../../components/StatusLabel';
import DueBadge from '../DueBadge';
import { noteRecentPerson } from '../../lib/recentPeople';
import TimeTracking from '../TimeTracking';
import LabelsEditor from '../LabelsEditor';
import { labelsInUse } from '../labels';
import { ShowOnCardSelect } from '../CardPreview';
import { repeatOption } from '../RecurrenceMenu';
import { fmtDate, fmtHours, taskAssignees, teamInProject, taskTracksTime, fieldsForTask, requiredByProjectsOf, isBlankValue } from '../lib';
import {
  Pop, MenuItem, MenuSelect, FieldsLock, ProjectsField, CollaboratorMenuBody, RecurrencePicker,
  TaskSectionRow, TaskCustomFieldRows, LagBox, DependencyPickerBody, DEP_TYPES,
  useSubtaskCascade, TakeCubbyTask,
} from '../TaskDetailDrawer';
import { FieldHistoryButton } from '../FieldHistoryPopover';
import { useMoreDetails } from './moreDetails';

// Rows still drawn by the shared Row (Section, custom fields): a 96px label
// and Row's 12px gap put their values on the grid's value edge (104 + 4).
const LABEL_W = 96;

function SmallHead({ children }) {
  return <div style={{ margin: '14px 0 6px', fontSize: 13, fontWeight: 600, color: NX.ink }}>{children}</div>;
}

// One field on the grid: the label (with its history clock on hover) and the
// value cell. `tall`: a list of people starts at the top, not the middle.
export function Prop({ label, history, historyLabel, tall = false, children }) {
  return (
    <div className={`tsk-prop${history ? ' nx-hist-row' : ''}${tall ? ' is-tall' : ''}`}>
      <span className="tsk-prop-l">
        <span>{label}</span>
        {history && <FieldHistoryButton field={history} label={historyLabel || label} />}
      </span>
      <div className="tsk-prop-v">{children}</div>
    </div>
  );
}

// People as plain lines - a face and a name each - opening the one people
// menu (the Collaborators menu, which Assignee now shares: Neil, Oct 14 2026,
// "Collaborators looks like Assignee"). Each line ends in an x that takes that
// person off in one press (Neil, 12/23/2026: "we aren't able to quickly remove
// an assignee or a collaborator with an x"); the sheet's own Undo puts them back.
// `canRemove` false = view only. No Message or Call here (Neil, 12/23/2026:
// "we don't need the call and message option"); Discuss in Teams is the header's.
// A ticket's Collaborators are this same cell (TicketDrawer.jsx, 12/31/2026).
export function PeopleCell({ list, nameOf, people, empty, label, onChange, canRemove = false, onAdded = null }) {
  const isMobile = useIsMobile();
  return (
    <Pop width={260} style={{ flex: 1, minWidth: 0 }} trigger={(t) => (
      <div className="nx-cell-list">
        {list.length === 0 && (
          <button type="button" className="nx-cell" onClick={t} aria-label={label}>
            <span className="nx-cell-ic"><UserPlus size={15} strokeWidth={1.8} /></span>
            <span className="nx-cell-tx is-empty">{empty}</span>
          </button>
        )}
        {list.map((em) => (
          <div key={em} className="nx-cell-line">
            <button type="button" className="nx-cell" onClick={t} aria-label={`${label}: ${nameOf(em) || em}`}>
              <span className="nx-cell-ic"><Avatar email={em} name={nameOf(em)} size={20} card={false} /></span>
              <span className="nx-cell-tx">{nameOf(em) || em}</span>
            </button>
            {canRemove && (
              <button type="button" className="nx-cell-x" onClick={() => onChange(list.filter((e) => e !== em))} title={`Remove ${nameOf(em) || em}`} aria-label={`Remove ${nameOf(em) || em}`}>
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
      </div>
    )}>
      {(close) => <CollaboratorMenuBody people={people} selected={list} heading={label} onAdded={onAdded}
        onChange={(next, adding) => { onChange(next); if (isMobile && adding) close(); }} />}
    </Pop>
  );
}

export default function TaskFields({
  task, patch, readOnly = false, canComment = true, people, nameOf, myEmail, projectName, teamName, teams, projects,
  subtasks, updateTask, blockedBy, blocking, depCandidates, addDependency, removeDependency, setDependencyType, setLag, setScheduleMode,
}) {
  const { statusMeta, statusOrder, statusOrderFor, customFields = [], tasks: allTasks = [], taskById = {} } = useTasks();
  const [more, toggleMore] = useMoreDetails(myEmail);
  const taskStatusOrder = statusOrderFor ? statusOrderFor(task.projectId) : statusOrder;
  const parent = task.parentTaskId ? taskById[task.parentTaskId] : null;
  const setRecurrence = (rec) => patch({
    recurrence: rec,
    status: rec?.freq ? 'recurring' : (task.status === 'recurring' ? 'not_started' : task.status),
  });
  const repeatCtx = { subtask: !!task.parentTaskId, mainRule: parent?.recurrence || null };
  const sm = statusMeta[task.status] || {};
  const pm = PRIORITY_META[task.priority] || {};
  const projectTeams = (teams || []).filter((tm) => teamInProject(tm, task.projectId));
  const followers = task.followerIds || [];
  const { setFollowers, patchFields, askBar } = useSubtaskCascade({ task, subtasks, patch, updateTask, nameOf, customFields });
  const tracksTime = taskTracksTime(task, projects, allTasks);
  const knownLabels = useMemo(() => labelsInUse(allTasks), [allTasks]);
  const hasApproval = !!task.approvalStatus && task.approvalStatus !== 'none';

  // A field one of the task's projects requires, still empty when the task
  // was opened, stands with the everyday fields - it is the one thing that
  // needs doing, and More Details may be folded. Worked out once per task so
  // the row does not jump away while it is being filled in.
  const values = task.customFieldValues || {};
  const required = useMemo(() => new Set(fieldsForTask(customFields, task)
    .filter((f) => f.type !== 'formula' && requiredByProjectsOf(f, task).length > 0 && isBlankValue(values[f.id]))
    .map((f) => f.id)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [task.id, customFields]);

  const row = { labelWidth: LABEL_W };
  const assignees = taskAssignees(task);
  return (
    <aside className="tsk-det" aria-label="Task Details" data-testid="task-fields">
      <div className="tsk-props"><FieldsLock readOnly={readOnly}>
        {/* One grid (12/11/2026): a label column, then every value starting at
            the same edge - a 20px mark (a face, a calendar, the priority
            arrow, the status dot, a folder, the repeat arrows) and the words in
            one size and weight. No boxes, no pills; a value lights on hover. */}
        <Prop label="Assignee" history="assigneeIds" historyLabel="Assignees" tall={assignees.length > 1}>
          <PeopleCell list={assignees} nameOf={nameOf} people={people} empty="Unassigned" label="Assignee" onAdded={noteRecentPerson}
            onChange={(list) => patch({ assigneeIds: list })} canRemove={!readOnly} />
          <LocalTimeHint emails={assignees} me={myEmail} />
          <AwayHint emails={assignees} due={task.completed ? '' : task.dueOn} me={myEmail} />
          <TakeCubbyTask task={task} me={myEmail} patch={patch} />
        </Prop>

        <Prop label="Due Date" history="dueOn">
          <DateField cell value={task.dueOn || ''} onChange={(v) => patch({ dueOn: v || '' })} noPast quick placeholder="No due date"
            repeat={repeatOption({ value: task.recurrence, seedDate: task.dueOn, onChange: setRecurrence, ...repeatCtx })} />
          <DueBadge task={task} nameOf={nameOf} />
        </Prop>

        {/* Status and Priority are still dropdowns (Neil, Oct 14 2026): the
            chevron shows on hover, the row lights up, a click opens the menu. */}
        <Prop label="Priority" history="priority">
          <MenuSelect cell ariaLabel="Priority" label={pm.label || task.priority} color={pm.color} current={task.priority}
            options={PRIORITY_ORDER.map((x) => ({ key: x, label: PRIORITY_META[x].label, color: PRIORITY_META[x].color }))}
            mark={(k) => <PriorityMark priority={k} color={PRIORITY_META[k]?.color} />}
            onPick={(x) => patch({ priority: x })} />
        </Prop>

        <Prop label="Status" history="status">
          <MenuSelect cell ariaLabel="Status" label={sm.label || task.status} color={sm.color} current={task.status}
            options={taskStatusOrder.map((x) => ({ key: x, label: statusMeta[x]?.label || x, color: statusMeta[x]?.color }))}
            onPick={(x) => patch({ status: x })} />
        </Prop>

        {!task.parentTaskId && (
          <Prop label="Projects" history="projectId,projectIds">
            <ProjectsField cell task={task} projects={projects} teams={teams} myEmail={myEmail} projectName={projectName} patch={patch} />
          </Prop>
        )}

        <Prop label="Collaborators" tall={followers.length > 1}>
          <PeopleCell list={followers} nameOf={nameOf} people={people} empty="Add People" label="Collaborators"
            onChange={(next) => setFollowers(next)} canRemove={!readOnly} />
        </Prop>
        {askBar('followers', true)}

        <Prop label="Repeats">
          <RecurrencePicker cell key={task.id} value={task.recurrence} seedDate={task.dueOn} onChange={setRecurrence} {...repeatCtx} />
        </Prop>

        {required.size > 0 && (
          <TaskCustomFieldRows task={task} customFields={customFields} projectName={projectName} patch={patchFields}
            only={(f) => required.has(f.id)} {...row} />
        )}
        {!more && askBar('fields', true)}
      </FieldsLock></div>

      <button type="button" className="tsk-more" aria-expanded={more} aria-controls={`tsk-more-${task.id}`} onClick={toggleMore}>
        More Details <ChevronRight size={14} aria-hidden="true" />
      </button>

      {more && (
        <div id={`tsk-more-${task.id}`} data-testid="task-more-details" className="tsk-morebody">
          <div className="tsk-props"><FieldsLock readOnly={readOnly}>
            {/* Empty is normal - it fills itself when the task leaves Not Started. */}
            <Prop label="Start Date" history="startOn">
              <DateField cell value={task.startOn || ''} onChange={(v) => patch({ startOn: v || '' })} placeholder="Not started" />
            </Prop>

            {/* Team only where the project HAS teams (or the task is already
                on one) (Neil, Oct 14 2026). */}
            {task.projectId && (projectTeams.length > 0 || task.teamId) && (
              <Prop label="Team">
                <MenuSelect cell ariaLabel="Team" label={teamName(task.teamId) || 'No Team'} color={task.teamId ? undefined : NX.border} current={task.teamId || ''} fill
                  options={[{ key: '', label: 'No Team', color: NX.border }, ...projectTeams.map((tm) => ({ key: tm.id, label: tm.name, color: tm.color }))]}
                  onPick={(x) => patch({ teamId: x })} />
              </Prop>
            )}

            <TaskSectionRow cell task={task} patch={patch} {...row} />

            {/* Show On Card (Oct 22 2026): what the board card shows under its title. */}
            <Prop label="Show On Card">
              <span className="nx-cell nx-cell-sel">
                <span className="nx-cell-ic"><PanelTop size={15} strokeWidth={1.8} /></span>
                <ShowOnCardSelect task={task} disabled={readOnly} onChange={(v) => patch({ cardPreviewMode: v })} style={{}} />
              </span>
            </Prop>

            <Prop label="Labels" history="tags">
              <div className="tsk-plain"><LabelsEditor tags={task.tags || []} onChange={(tags) => patch({ tags })} readOnly={readOnly} known={knownLabels} /></div>
            </Prop>

            {/* The project's custom columns (Oct 13 2026). */}
            <TaskCustomFieldRows task={task} customFields={customFields} projectName={projectName} patch={patchFields}
              only={(f) => !required.has(f.id)} {...row} />
            {askBar('fields', true)}

            <Prop label="Blocked By" tall={blockedBy.length > 0}>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
                {blockedBy.map((b) => {
                  const dt = (task.dependencyTypes || {})[b.id] || 'FS';
                  return (
                    <div key={b.id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.ink, minWidth: 0 }}>
                        <CheckCircle2 size={13} style={{ color: NX.faint, flexShrink: 0 }} />
                        <span style={{ overflowWrap: 'anywhere' }}>{b.title}{b.dueOn ? `, due ${fmtDate(b.dueOn)}` : ''}</span>
                        <button onClick={() => removeDependency(b.id)} aria-label={`Remove dependency on ${b.title}`} title="Remove Dependency" style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: NX.faint, padding: 0, display: 'flex' }}><X size={12} /></button>
                      </span>
                      <Pop width={210} trigger={(t) => (
                        <button onClick={t} style={{ display: 'flex', alignItems: 'center', gap: 5, border: `1px solid ${NX.border}`, borderRadius: 8, background: 'transparent', cursor: 'pointer', padding: '4px 8px', fontSize: 12, fontWeight: 600, color: NX.dim, fontFamily: FONT }}>
                          <Ban size={13} /> {dt} <ChevronDown size={11} />
                        </button>
                      )}>
                        {(close) => Object.entries(DEP_TYPES).map(([k, label]) => (
                          <MenuItem key={k} icon={dt === k ? <Check size={13} /> : <span style={{ width: 13, display: 'inline-block' }} />} onClick={() => { setDependencyType(b.id, k); close(); }}>
                            {label} · {k}
                          </MenuItem>
                        ))}
                      </Pop>
                      {setLag && (
                        <label title="Working days between this task finishing and yours starting - negative overlaps them (automatic scheduling)"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: NX.dim }}>
                          Lag
                          <LagBox value={(task.dependencyLags || {})[b.id] || 0} onCommit={(n) => setLag(b.id, n)} label={`Lag after ${b.title}`} />
                          d
                        </label>
                      )}
                    </div>
                  );
                })}
                <Pop width={280} style={{ display: 'flex', alignSelf: 'stretch' }} trigger={(t) => (
                  <button type="button" onClick={t} className="nx-cell">
                    <span className="nx-cell-ic"><Link2 size={15} strokeWidth={1.8} /></span>
                    <span className="nx-cell-tx is-empty">{blockedBy.length ? 'Add Another' : 'Add Dependency'}</span>
                  </button>
                )}>
                  {(close) => <DependencyPickerBody candidates={depCandidates} onPick={(c) => { addDependency(c); close(); }} />}
                </Pop>
              </div>
            </Prop>

            {/* What waits on this task - the old Dependencies tab's other half. */}
            {blocking.length > 0 && (
              <Prop label="Blocking" tall>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 5, minWidth: 0 }}>
                  {blocking.map((b) => (
                    <span key={b.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.ink }}>
                      <Link2 size={13} style={{ color: NX.faint, flexShrink: 0 }} />
                      <span style={{ overflowWrap: 'anywhere' }}>{b.title}</span>
                    </span>
                  ))}
                </div>
              </Prop>
            )}

            {/* Automatic scheduling (Neil, 11/08/2026): Manual, or the dates
                follow the predecessors above (and the subtasks). */}
            {setScheduleMode && (
              <Prop label="Scheduling">
                <span className="nx-cell nx-cell-sel">
                  <span className="nx-cell-ic"><CalendarClock size={15} strokeWidth={1.8} /></span>
                  <select aria-label="Scheduling" value={task.scheduleMode || 'manual'} onChange={(e) => setScheduleMode(e.target.value)}>
                    <option value="manual">Manual</option>
                    <option value="auto" disabled={!blockedBy.length && !(task.subtaskIds || []).length}
                      title={!blockedBy.length && !(task.subtaskIds || []).length ? 'Add a dependency or a subtask first - there is nothing to follow' : undefined}>
                      Automatic (follows its predecessors)
                    </option>
                  </select>
                </span>
                {(task.scheduleMode || 'manual') === 'auto' && (
                  <span style={{ fontSize: 12, color: NX.faint }}>Its start follows its predecessors; drag the end of its bar to change its length.</span>
                )}
              </Prop>
            )}

            {/* Asking for an approval; one under way stands on the page. */}
            {!hasApproval && (
              <Prop label="Approval" history="approvalStatus">
                <button type="button" className="nx-cell" onClick={() => patch({ approvalStatus: 'pending' })}>
                  <span className="nx-cell-ic"><ShieldCheck size={15} strokeWidth={1.8} /></span>
                  <span className="nx-cell-tx is-empty">Request Approval</span>
                </button>
              </Prop>
            )}
          </FieldsLock></div>

          {/* Time tracking - only where the task's project tracks time, or the
              task already has time on it (Oct 13 2026). */}
          {tracksTime && (<>
            <SmallHead><span className="nx-hist-row" style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              Time Tracking <FieldHistoryButton field="estimateHours" label="Estimate" />
            </span></SmallHead>
            <div style={{ fontSize: 13, color: NX.dim, marginBottom: 6 }}>
              Estimate {task.estimateHours != null ? fmtHours(task.estimateHours) : '-'}, actual {task.actualHours != null ? fmtHours(task.actualHours) : '-'}.
            </div>
            <TimeTracking task={task} canLog={canComment} />
          </>)}

          <div className="tsk-dates">
            {task.isMilestone && <div className="nx-hist-row" style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              This task is a milestone.
              <FieldHistoryButton field="isMilestone" label="Milestone" />
            </div>}
            {/* Not a milestone: no line of its own, but who unmarked one stays
                one hover away on this line. */}
            <div className={task.isMilestone ? undefined : 'nx-hist-row'} style={task.isMilestone ? undefined : { display: 'flex', alignItems: 'center', gap: 2 }}>
              Created {fmtDate(task.createdAt) || '-'}, last changed {fmtDate(task.modifiedAt) || '-'}.
              {!task.isMilestone && <FieldHistoryButton field="isMilestone" label="Milestone" />}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
