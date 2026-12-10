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
// PersonMultiSelect, DateField, RecurrencePicker...), so every dated decision
// they carry still holds: Status and Priority read as dropdowns - a mark, the
// word and a chevron (Neil, Oct 14 2026); Projects is ONE field (Neil, Oct 14
// 2026); Collaborators looks like Assignee (Neil, Oct 14 2026); a change on a
// main task is offered to its subtasks (Neil, Oct 14 2026); Team shows only
// where the project has teams (Neil, Oct 14 2026); a subtask repeats with its
// main task unless changed (Sagar, Oct 14 2026); automatic scheduling (Neil,
// 11/08/2026).
import { useMemo } from 'react';
import { Ban, Check, CheckCircle2, ChevronDown, ChevronRight, Link2, UserPlus, X } from 'lucide-react';
import { useTasks } from '../TasksContext';
import { NX, FONT, btn, input as inputStyle, PRIORITY_META, PRIORITY_ORDER } from '../theme';
import { Avatar, PersonMultiSelect, DateField, useIsMobile } from '../components';
import PersonActions from '../../components/PersonActions';
import LocalTimeHint from '../../components/LocalTimeHint';
import AwayHint from '../../components/AwayHint';
import { PriorityMark } from '../../components/StatusLabel';
import DueBadge from '../DueBadge';
import TimeTracking from '../TimeTracking';
import LabelsEditor from '../LabelsEditor';
import { labelsInUse } from '../labels';
import { ShowOnCardSelect } from '../CardPreview';
import { repeatOption } from '../RecurrenceMenu';
import { fmtDate, fmtHours, taskAssignees, teamInProject, taskTracksTime, fieldsForTask, requiredByProjectsOf, isBlankValue } from '../lib';
import {
  Row, Pop, MenuItem, MenuSelect, FieldsLock, ProjectsField, CollaboratorMenuBody, RecurrencePicker,
  TaskSectionRow, TaskCustomFieldRows, Approval, LagBox, DependencyPickerBody, DEP_TYPES, FIELD_BOX,
  useSubtaskCascade,
} from '../TaskDetailDrawer';
import { FieldHistoryButton } from '../FieldHistoryPopover';
import { useMoreDetails } from './moreDetails';

const LABEL_W = 100;

function SmallHead({ children }) {
  return <div style={{ margin: '14px 0 6px', fontSize: 13, fontWeight: 600, color: NX.ink }}>{children}</div>;
}

export default function TaskFields({
  task, patch, readOnly = false, canComment = true, people, nameOf, myEmail, projectName, teamName, teams, projects,
  subtasks, updateTask, blockedBy, blocking, depCandidates, addDependency, removeDependency, setDependencyType, setLag, setScheduleMode,
}) {
  const isMobile = useIsMobile();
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
  const actionRows = assignees.map((e) => {
    const p = people?.find((x) => (x.email || '').toLowerCase() === (e || '').toLowerCase());
    return { e, show: !!p && !p.external && !!e && e.toLowerCase() !== (myEmail || '').toLowerCase() };
  }).filter((r) => r.show);

  return (
    <aside className="tsk-det" aria-label="Task Details" data-testid="task-fields">
      <FieldsLock readOnly={readOnly} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Row label="Assignee" history="assigneeIds" historyLabel="Assignees" {...row}>
          <div style={{ ...FIELD_BOX, flex: 1, minWidth: 0 }}>
            {/* Several people can hold one task; any of them completing it
                completes it for all (one row, one flag). */}
            <PersonMultiSelect value={assignees} people={people} addTitle="Add assignee"
              onChange={(list) => patch({ assigneeIds: list })} placeholder="Unassigned" />
            {/* "It is 9:40 PM for Priya" - only outside their hours (11/13/2026). */}
            <LocalTimeHint emails={assignees} me={myEmail} />
            <AwayHint emails={assignees} due={task.completed ? '' : task.dueOn} me={myEmail} />
            {/* Message / Call each assignee on Teams (Frontline Reach, 11/02/2026). */}
            {actionRows.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', marginTop: 6 }}>
                {actionRows.map(({ e }) => (
                  <span key={e} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--muted)' }}>
                    <span>{(nameOf(e) || e).split(' ')[0]}</span>
                    <PersonActions email={e} name={nameOf(e)} myEmail={myEmail} size="sm" />
                  </span>
                ))}
              </div>
            )}
          </div>
        </Row>

        <Row label="Due Date" history="dueOn" {...row}>
          <DateField value={task.dueOn || ''} onChange={(v) => patch({ dueOn: v || '' })} compact noPast quick relative
            repeat={repeatOption({ value: task.recurrence, seedDate: task.dueOn, onChange: setRecurrence, ...repeatCtx })}
            style={task.dueOn ? { ...inputStyle, width: 'auto', padding: '6px 9px', fontSize: 12 } : undefined} />
          <DueBadge task={task} nameOf={nameOf} />
        </Row>

        {/* Status and Priority are dropdowns, not chips (Neil, Oct 14 2026: a
            chip did not say it could be changed). */}
        <Row label="Priority" history="priority" {...row}>
          <MenuSelect ariaLabel="Priority" label={pm.label || task.priority} color={pm.color} current={task.priority} fill
            options={PRIORITY_ORDER.map((x) => ({ key: x, label: PRIORITY_META[x].label, color: PRIORITY_META[x].color }))}
            mark={(k) => <PriorityMark priority={k} color={PRIORITY_META[k]?.color} />}
            onPick={(x) => patch({ priority: x })} />
        </Row>

        <Row label="Status" history="status" {...row}>
          <MenuSelect ariaLabel="Status" label={sm.label || task.status} color={sm.color} current={task.status} fill
            options={taskStatusOrder.map((x) => ({ key: x, label: statusMeta[x]?.label || x, color: statusMeta[x]?.color }))}
            onPick={(x) => patch({ status: x })} />
        </Row>

        {/* Project and Also In are one field (Neil, Oct 14 2026). A subtask
            lives in its main task's project. */}
        {!task.parentTaskId && (
          <Row label="Projects" history="projectId,projectIds" {...row}>
            <ProjectsField task={task} projects={projects} teams={teams} myEmail={myEmail} projectName={projectName} patch={patch} />
          </Row>
        )}

        {/* The same box as Assignee (Neil, Oct 14 2026). */}
        <Row label="Collaborators" {...row}>
          <Pop width={240} style={{ ...FIELD_BOX, flex: 1, minWidth: 0 }} trigger={(t) => (
            <button type="button" onClick={t} aria-label="Collaborators"
              style={{ ...btn('outline'), flex: 1, minWidth: 0, justifyContent: 'space-between', height: 'auto', minHeight: 36, padding: '5px 10px' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', minWidth: 0 }}>
                {followers.length === 0 && <span style={{ color: NX.faint, fontWeight: 400 }}>No collaborators</span>}
                {followers.map((em) => (
                  <span key={em} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: NX.surface2, border: `1px solid ${NX.border}`, borderRadius: 20, padding: '2px 7px 2px 2px', fontSize: 12, color: NX.ink, fontWeight: 400, maxWidth: '100%' }}>
                    <Avatar email={em} name={nameOf(em)} size={18} card={false} />
                    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nameOf(em)}</span>
                    {/* A span: it sits inside the trigger button. */}
                    <span role="button" tabIndex={-1} title={`Remove ${nameOf(em)}`}
                      onClick={(e) => { e.stopPropagation(); setFollowers(followers.filter((x) => x !== em)); }}
                      style={{ display: 'inline-flex', cursor: 'pointer', color: NX.faint }}><X size={11} /></span>
                  </span>
                ))}
                <span aria-hidden="true" style={{
                  width: 22, height: 22, borderRadius: '50%', border: `1.5px dashed ${NX.border}`, color: NX.faint, flexShrink: 0,
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                }}><UserPlus size={12} /></span>
              </span>
              <ChevronDown size={15} style={{ color: NX.faint, flexShrink: 0 }} />
            </button>
          )}>
            {(close) => <CollaboratorMenuBody people={people} selected={followers}
              onChange={(next, adding) => { setFollowers(next); if (isMobile && adding) close(); }} />}
          </Pop>
        </Row>
        {askBar('followers', true)}

        {/* Beside the due date it repeats from. A subtask repeats with its
            main task by default, and can stay behind or keep its own
            schedule (Sagar, Oct 14 2026). */}
        <Row label="Repeats" {...row}>
          <RecurrencePicker key={task.id} value={task.recurrence} seedDate={task.dueOn} onChange={setRecurrence} {...repeatCtx} />
        </Row>

        {required.size > 0 && (
          <TaskCustomFieldRows task={task} customFields={customFields} projectName={projectName} patch={patchFields}
            only={(f) => required.has(f.id)} {...row} />
        )}
        {!more && askBar('fields', true)}
      </FieldsLock>

      <button type="button" className="tsk-more" aria-expanded={more} aria-controls={`tsk-more-${task.id}`} onClick={toggleMore}>
        More Details <ChevronRight size={14} aria-hidden="true" />
      </button>

      {more && (
        <div id={`tsk-more-${task.id}`} data-testid="task-more-details" className="tsk-morebody">
          <FieldsLock readOnly={readOnly} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {/* Empty is normal - it fills itself when the task leaves Not Started. */}
            <Row label="Start Date" history="startOn" {...row}>
              <DateField value={task.startOn || ''} onChange={(v) => patch({ startOn: v || '' })} compact
                style={task.startOn ? { ...inputStyle, width: 'auto', padding: '6px 9px', fontSize: 12 } : undefined} />
            </Row>

            {/* Team only where the project HAS teams (or the task is already
                on one) (Neil, Oct 14 2026). */}
            {task.projectId && (projectTeams.length > 0 || task.teamId) && (
              <Row label="Team" {...row}>
                <MenuSelect ariaLabel="Team" label={teamName(task.teamId) || 'No Team'} color={task.teamId ? undefined : NX.border} current={task.teamId || ''} fill
                  options={[{ key: '', label: 'No Team', color: NX.border }, ...projectTeams.map((tm) => ({ key: tm.id, label: tm.name, color: tm.color }))]}
                  onPick={(x) => patch({ teamId: x })} />
              </Row>
            )}

            <TaskSectionRow task={task} patch={patch} {...row} />

            {/* Show On Card (Oct 22 2026): what the board card shows under its title. */}
            <Row label="Show On Card" {...row}>
              <ShowOnCardSelect task={task} disabled={readOnly} onChange={(v) => patch({ cardPreviewMode: v })}
                style={{ ...inputStyle, width: '100%', minWidth: 0, padding: '5px 8px', fontSize: 13 }} />
            </Row>

            <Row label="Labels" history="tags" {...row}>
              <LabelsEditor tags={task.tags || []} onChange={(tags) => patch({ tags })} readOnly={readOnly} known={knownLabels} />
            </Row>

            {/* The project's custom columns (Oct 13 2026). */}
            <TaskCustomFieldRows task={task} customFields={customFields} projectName={projectName} patch={patchFields}
              only={(f) => !required.has(f.id)} {...row} />
            {askBar('fields', true)}

            <Row label="Blocked By" {...row}>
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
                <Pop width={280} trigger={(t) => <button onClick={t} style={{ ...btn('outline'), padding: '5px 11px', fontSize: 12 }}>Add Dependency</button>}>
                  {(close) => <DependencyPickerBody candidates={depCandidates} onPick={(c) => { addDependency(c); close(); }} />}
                </Pop>
              </div>
            </Row>

            {/* What waits on this task - the old Dependencies tab's other half. */}
            {blocking.length > 0 && (
              <Row label="Blocking" {...row}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 5, minWidth: 0 }}>
                  {blocking.map((b) => (
                    <span key={b.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.ink }}>
                      <Link2 size={13} style={{ color: NX.faint, flexShrink: 0 }} />
                      <span style={{ overflowWrap: 'anywhere' }}>{b.title}</span>
                    </span>
                  ))}
                </div>
              </Row>
            )}

            {/* Automatic scheduling (Neil, 11/08/2026): Manual, or the dates
                follow the predecessors above (and the subtasks). */}
            {setScheduleMode && (
              <Row label="Scheduling" {...row}>
                <select aria-label="Scheduling" value={task.scheduleMode || 'manual'} onChange={(e) => setScheduleMode(e.target.value)}
                  style={{ ...inputStyle, width: '100%', minWidth: 0, padding: '5px 8px', fontSize: 13 }}>
                  <option value="manual">Manual</option>
                  <option value="auto" disabled={!blockedBy.length && !(task.subtaskIds || []).length}
                    title={!blockedBy.length && !(task.subtaskIds || []).length ? 'Add a dependency or a subtask first - there is nothing to follow' : undefined}>
                    Automatic (follows its predecessors)
                  </option>
                </select>
                {(task.scheduleMode || 'manual') === 'auto' && (
                  <span style={{ fontSize: 12, color: NX.faint }}>Its start follows its predecessors; drag the end of its bar to change its length.</span>
                )}
              </Row>
            )}

            {/* Asking for an approval; one under way stands on the page. */}
            {!hasApproval && (
              <Row label="Approval" history="approvalStatus" {...row}>
                <Approval task={task} patch={patch} />
              </Row>
            )}
          </FieldsLock>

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
            <div className="nx-hist-row" style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              {task.isMilestone ? 'This task is a milestone.' : 'Not a milestone.'}
              <FieldHistoryButton field="isMilestone" label="Milestone" />
            </div>
            <div>Created {fmtDate(task.createdAt) || '-'}, last changed {fmtDate(task.modifiedAt) || '-'}.</div>
          </div>
        </div>
      )}
    </aside>
  );
}
