// Task Module - Manage: admin surface for the whole workspace. Internal sub-tab
// strip (Automation rules · Custom fields · Custom statuses · Templates · Intake
// forms · Activity log · Reporting), ported from the export's manage/ + reporting/
// screens onto the Nexus inline-style idiom + FastAPI-backed store.
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import AsyncSection, { LoadingState } from '../components/AsyncState';
import {
  Zap, Plus, Trash2, Pencil, ListChecks, FileText, Inbox, Activity as ActivityIcon,
  BarChart3, Download, X, CheckCircle2, Flag, ArrowRightLeft, User, Calendar, MessageSquare,
  Circle, Palette, Users, List, ChevronDown, Check, AlertTriangle, RotateCcw,
  FolderKanban, Briefcase, LayoutTemplate, Tag,
} from 'lucide-react';
import DataQualityTab from './DataQualityTab';
import { useTasks } from './TasksContext';
import { api } from '../api';
import {
  NX, FONT, card, chip, btn, input as inputStyle,
  STATUS_META, STATUS_ORDER, PRIORITY_META, PRIORITY_ORDER, colorForKey,
} from './theme';
import { Avatar, EmptyState, Modal, SearchSelect, ChipMultiSelect, PersonSelect, usePeople, DateField } from './components';
import {
  TRIGGER_TYPES, ACTION_TYPES, CONDITION_FIELDS, CONDITION_OPS, MAX_CONDITIONS, MAX_ACTIONS,
  COMMENT_PLACEHOLDERS, ruleDraft, ruleProblem, defaultActionValue, describeRule,
  defaultTriggerValue, rulePayload, fieldOptions, EMAIL_TO, MAX_TITLE, MAX_SUBJECT, MAX_BODY, newActionKey,
} from './automationRules';
import { taskStats, topLevel, fmtDate, fmtDateTime, teamProjectIds, todayISO } from './lib';
import TasksWorkspace from './TasksWorkspace';
import { FormulaEditor } from './FormulaColumn';
import { checkFormula, normalizeFormat, formulaContext, previewRows, fieldNameProblem, formulaNameProblem, builtinNameHint, formulasUsing } from './formula';
import { groupFieldChanges, foldBulkChanges } from './fieldHistory';
import { cleanCode, entityByCode, matchEntityCodes } from './entityCodes';
import AnchoredMenu from '../components/AnchoredMenu';
import { TeamModal, deptIcon } from './TeamsView';
import HoldButton, { HOLD_MAJOR_MS, HOLD_RECORD_MS } from '../ui/HoldButton';
import { dialog } from '../ui/dialog';
// Manage > Labels, rarely opened: loaded with the tab (a ring meanwhile).
const LabelsManageTab = lazy(() => import('./LabelsManageTab'));

// ── Small shared bits ─────────────────────────────────────────────────────────
const fieldLabel = { display: 'block', fontSize: 13, fontWeight: 600, color: NX.dim, marginBottom: 6 };
const selectStyle = { ...inputStyle, cursor: 'pointer' };
const iconBadge = { width: 32, height: 32, flexShrink: 0, borderRadius: 9, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: NX.hover };

function Field({ label, children }) {
  return <div style={{ marginBottom: 14 }}><label style={fieldLabel}>{label}</label>{children}</div>;
}

// A team's dozen-plus projects or a field's dozen-plus options used to print
// every single one, which read as a wall of text instead of a summary and
// pushed rows across five wrapped lines. Capped with a "+N more" tail - full
// detail still lives one click away in the row's own Edit modal.
const LIST_CAP = 6;
function capList(items, max = LIST_CAP) {
  if (items.length <= max) return items.join(', ');
  return `${items.slice(0, max).join(', ')} +${items.length - max} more`;
}

function SectionHead({ title, hint, action }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 16 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: NX.ink }}>{title}</div>
        {hint && <div style={{ fontSize: 13, color: NX.dim, marginTop: 2 }}>{hint}</div>}
      </div>
      {action}
    </div>
  );
}

// A sheet's Save: a refusal keeps the sheet open and is said beside the buttons.
function useSheetSave(save) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (data) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await save(data); } catch (e) { setError(e?.message || 'That could not be saved. Please try again.'); } finally { setBusy(false); }
  };
  return { error, busy, run };
}

const SaveError = ({ children }) => (children
  ? <span role="alert" style={{ fontSize: 13, color: NX.redInk, marginRight: 'auto' }}>{children}</span> : null);

function RowCard({ children }) {
  return <div style={{ ...card, display: 'flex', alignItems: 'center', gap: 12, padding: 12, marginBottom: 8 }}>{children}</div>;
}

function IconButton({ icon: Icon, onClick, title, danger }) {
  return (
    <button type="button" title={title} onClick={onClick}
      style={{ ...btn('ghost'), padding: 7, color: danger ? NX.redInk : NX.dim }}>
      <Icon size={16} />
    </button>
  );
}

const STATUS_KEYS = STATUS_ORDER;
const PRIORITY_KEYS = PRIORITY_ORDER;
const humanize = (s = '') => String(s).replace(/_/g, ' ');
const SWATCHES = [NX.blue, NX.green, NX.amber, NX.red, NX.purple, NX.teal, NX.pink, NX.dim];

// ── Sub-tabs registry ─────────────────────────────────────────────────────────
const SUBTABS = [
  { key: 'tasklist', label: 'Task List', icon: List },
  // Company-wide, manager-only: every open task missing a due date, project,
  // priority, or team in one list, editable inline (Neil, Aug 2026).
  { key: 'dataQuality', label: 'Data Quality', icon: AlertTriangle },
  { key: 'departments', label: 'Teams', icon: Users },
  { key: 'rules', label: 'Automation Rules', icon: Zap },
  { key: 'fields', label: 'Custom Fields', icon: ListChecks },
  { key: 'statuses', label: 'Custom Statuses', icon: Palette },
  // Labels (Oct 22 2026): recolor, rename, merge, delete - company-wide.
  { key: 'labels', label: 'Labels', icon: Tag },
  { key: 'templates', label: 'Templates', icon: FileText },
  // Intake Forms removed from the strip (Neil, Sept 8). The tab, its store
  // actions and the backend endpoints are all still here - this is one line,
  // so putting it back is uncommenting rather than rebuilding.
  // { key: 'intake', label: 'Intake Forms', icon: Inbox },
  // Task Notifications moved to the Admin module in full (Pranshu, Sep 9) -
  // no longer a Manage tab. TaskNotifySettings.jsx itself is unchanged.
  { key: 'trash', label: 'Recycle Bin', icon: Trash2 },
  { key: 'activity', label: 'Activity Log', icon: ActivityIcon },
  { key: 'reporting', label: 'Reporting', icon: BarChart3 },
];

export default function ManageView({ onExit }) {
  const store = useTasks();
  const [tab, setTab] = useState('tasklist');

  return (
    <div style={{ fontFamily: FONT, color: NX.ink, display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' }}>
      {/* Sub-tab strip + the way out. Manage is the one screen with no page
          header of its own, so Exit lives on this row - and OUTSIDE the
          scrolling tab strip, or it would scroll off with the tabs on a narrow
          window and strand people on an admin screen. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, borderBottom: `1px solid ${NX.border}`, background: NX.surface }}>
      <div data-tour="task-manage-tabs" className="scroll-tabs" style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '0 16px', flex: 1, minWidth: 0, overflowX: 'auto' }}>
        {SUBTABS.map((t) => {
          const active = tab === t.key;
          return (
            <button key={t.key} onClick={() => setTab(t.key)} style={{
              ...btn('ghost'), flexShrink: 0, padding: '13px 12px', borderRadius: 0,
              borderBottom: `2px solid ${active ? NX.primary : 'transparent'}`,
              color: active ? NX.ink : NX.dim, fontWeight: active ? 700 : 600,
            }}>
              <t.icon size={15} />{t.label}
            </button>
          );
        })}
      </div>
        <button className="nx-iconbtn" onClick={() => onExit?.()} title="Exit Manage"
          style={{ ...btn('outline'), flexShrink: 0, marginRight: 16 }}>
          <X size={14} /> <span className="nx-btn-label">Exit</span>
        </button>
      </div>

      {/* Body - the Task List and Data Quality are full-bleed (wide,
          self-scrolling tables); the rest keep the centered admin column. */}
      {tab === 'tasklist' ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <TasksWorkspace title="Task List" />
        </div>
      ) : tab === 'dataQuality' ? (
        <DataQualityTab store={store} />
      ) : (
        <div className="nx-scroll" style={{ flex: 1, minHeight: 0, overflow: 'auto', background: NX.surface2, padding: 20 }}>
          {/* Full width (Neil, Sept 8). These tabs used to sit in a centred
              940px column, which on a wide screen left a table of custom fields
              or a deleted-tasks list squeezed into the middle third with empty
              gutters either side - and the two tabs that opt out of this
              wrapper entirely (Task List, Data Quality) were already full
              width, so Manage looked like two different screens. */}
          <div>
            {tab === 'departments' && <TeamsTab store={store} />}
            {tab === 'rules' && <RulesTab store={store} />}
            {tab === 'fields' && <FieldsTab store={store} />}
            {tab === 'statuses' && <StatusesTab store={store} />}
            {tab === 'labels' && <Suspense fallback={<LoadingState label="Loading labels" />}><LabelsManageTab /></Suspense>}
            {tab === 'templates' && <TemplatesTab store={store} />}
            {/* {tab === 'intake' && <IntakeTab store={store} />}  - see the tab list */}
            {tab === 'trash' && <DeletedTasksTab store={store} />}
            {tab === 'activity' && <ActivityTab store={store} />}
            {tab === 'reporting' && <ReportingTab store={store} />}
          </div>
        </div>
      )}
    </div>
  );
}


// ── 0. Teams - creation lives here (Manage-only); Teams page browses/edits ──
function TeamsTab({ store }) {
  const { teams, tasks, nameOf, deleteTeam, projects } = store;
  const [editing, setEditing] = useState(null); // {} for new, team object to edit, null closed
  // Dry-run-then-apply, the same shape the Asana cleanups use.
  const [fill, setFill] = useState(null);
  const [fillBusy, setFillBusy] = useState(false);
  const [fillMsg, setFillMsg] = useState('');

  const backfill = async (apply) => {
    setFillBusy(true); setFillMsg('');
    try {
      const r = await api.backfillTaskTeams(apply);
      if (!apply) {
        setFill(r);
        setFillMsg(r.filled
          ? `${r.filled} task(s) across ${r.projects} project(s) would get their project's team. Click again to apply.`
          : 'Nothing to fill in - every task already has a team, or its project has none (or more than one).');
      } else {
        setFill(null);
        await store.refresh?.();
        setFillMsg(`Filled in the team on ${r.filled} task(s).`);
      }
    } catch (e) { setFillMsg(e.message || String(e)); } finally { setFillBusy(false); }
  };

  const taskCountByTeam = useMemo(() => {
    const m = {};
    for (const t of tasks) if (t.teamId) m[t.teamId] = (m[t.teamId] || 0) + 1;
    return m;
  }, [tasks]);
  const projectName = (id) => projects.find((p) => p.id === id)?.name || 'Unassigned';

  return (
    <div>
      <SectionHead title="Teams" hint="Create and manage the teams members are grouped into. A team can serve several projects."
        action={<button style={btn('primary')} onClick={() => setEditing({})}><Plus size={15} />New Team</button>} />

      {/* Tasks created before a project had a team show "-" forever, because
          nothing ever set team_id. This fills those in from the project. */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 14 }}>
        <button onClick={() => backfill(!!(fill && fill.filled))} disabled={fillBusy}
          style={fill && fill.filled ? { ...btn('outline'), color: NX.redInk, borderColor: NX.red } : btn('outline')}>
          {fillBusy ? 'Checking…' : (fill && fill.filled ? `Fill in ${fill.filled} task(s)` : 'Fill team from project')}
        </button>
        <span style={{ fontSize: 12, color: NX.faint, flex: 1, minWidth: 240 }}>
          Sets the Team on tasks that have none, in projects with exactly one team. Never overwrites a
          team already chosen, and skips projects with several - there'd be no right answer.
        </span>
      </div>
      {fillMsg && <div style={{ fontSize: 13, color: NX.dim, marginBottom: 12 }}>{fillMsg}</div>}

      {teams.length === 0 ? (
        <EmptyState icon={Users} title="No Teams Yet" hint="Create a team to group members and their work." />
      ) : (
        teams.map((d) => {
          const Icon = deptIcon(d.icon);
          const color = d.color || NX.blue;
          const members = d.memberIds || [];
          return (
            <RowCard key={d.id}>
              <span style={{ ...iconBadge, background: `${color}1a`, color }}><Icon size={16} /></span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: NX.ink }}>{d.name}</div>
                <div style={{ fontSize: 12, color: NX.faint, marginTop: 1 }}>
                  {(capList(teamProjectIds(d).map(projectName).filter(Boolean)) || 'No project')} · {members.length} member{members.length === 1 ? '' : 's'} · {taskCountByTeam[d.id] || 0} task{(taskCountByTeam[d.id] || 0) === 1 ? '' : 's'}
                </div>
              </div>
              <IconButton icon={Pencil} title="Edit Team" onClick={() => setEditing(d)} />
            </RowCard>
          );
        })
      )}

      {editing && (
        <TeamModal
          team={editing.id ? editing : null}
          onClose={() => setEditing(null)}
          onDelete={editing.id ? () => dialog.confirm(`Delete "${editing.name}"? It goes to the Recycle Bin and can be restored from there. Its tasks and projects stay.`, { title: 'Delete Team?', hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Delete Team', doneText: 'Deleted', onConfirm: async () => { await deleteTeam(editing.id); setEditing(null); } }) : null}
        />
      )}
    </div>
  );
}

// ── 1. Automation rules ───────────────────────────────────────────────────────
// Vocabulary (triggers, conditions, actions, the one-line summaries) lives in
// automationRules.js; the backend engine that runs them is task_automation.py.

/** Option lists every value picker in the rule editor draws from. */
function useRuleContext() {
  const { statusOrder, statusMeta, projects, teams, nameOf, customFields, sections } = useTasks();
  const people = usePeople();
  return useMemo(() => {
    const fields = customFields || [];
    const fieldById = (id) => fields.find((f) => f.id === id);
    return {
      statusOrder, statusMeta, projects: projects || [], teams: teams || [], people,
      customFields: fields, sections: sections || [],
      statusLabel: (id) => statusMeta[id]?.label || id,
      priorityLabel: (k) => PRIORITY_META[k]?.label || k,
      projectName: (id) => (projects || []).find((p) => p.id === id)?.name || id,
      teamName: (id) => (teams || []).find((t) => t.id === id)?.name || id,
      personName: (email) => nameOf(email) || email,
      fieldName: (id) => fieldById(id)?.name || id,
      fieldOptionLabel: (fieldId, v) => fieldOptions(fieldById(fieldId)).find((o) => o.id === v)?.label || v,
      sectionName: (id) => (sections || []).find((s) => s.id === id)?.name || id,
    };
  }, [statusOrder, statusMeta, projects, teams, people, nameOf, customFields, sections]);
}

function RulesTab({ store }) {
  const { rules, createRule, updateRule, deleteRule } = store;
  const ctx = useRuleContext();
  const [editing, setEditing] = useState(null); // rule object or 'new'
  const [runsFor, setRunsFor] = useState(null); // null | '' (all) | rule id

  return (
    <div>
      <SectionHead
        title="Automation Rules"
        hint="When something happens to a task, do something about it. Rules run on every edit, including bulk edits, and on the clock for due dates."
        action={(
          <div style={{ display: 'flex', gap: 8 }}>
            <button style={btn('outline')} onClick={() => setRunsFor('')}><ActivityIcon size={15} />Runs</button>
            <button style={btn('primary')} onClick={() => setEditing('new')}><Plus size={15} />Add Rule</button>
          </div>
        )}
      />
      {rules.length === 0 ? (
        <EmptyState icon={Zap} title="No Rules Yet" hint="Add a rule to route, re-date, tag or escalate tasks automatically." />
      ) : rules.map((r) => (
        <RowCard key={r.id}>
          <span style={{ ...iconBadge, color: r.enabled ? NX.amber : NX.faint }}><Zap size={16} /></span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: r.enabled ? NX.ink : NX.dim }}>{r.name}</div>
            <div style={{ fontSize: 12, color: NX.dim, marginTop: 1 }}>{describeRule(r, ctx)}</div>
            <button type="button" onClick={() => setRunsFor(r.id)} title="Show this rule's runs"
              style={{ ...btn('ghost'), padding: 0, height: 'auto', fontSize: 12, color: NX.faint, marginTop: 3 }}>
              {r.runCount ? `Ran ${r.runCount} time${r.runCount === 1 ? '' : 's'} · last ${fmtDateTime(r.lastRunAt)}` : 'Never run'}
            </button>
          </div>
          <Toggle on={!!r.enabled} onChange={() => updateRule(r.id, { enabled: !r.enabled })
            .catch((e) => dialog.alert(e?.message || 'The rule could not be changed.'))} />
          <IconButton icon={Pencil} title="Edit Rule" onClick={() => setEditing(r)} />
          <IconButton icon={Trash2} title="Delete Rule" danger onClick={() => dialog.confirm(`Delete rule "${r.name}"?`, { title: 'Delete Rule?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Delete', doneText: 'Deleted', onConfirm: () => deleteRule(r.id) })} />
        </RowCard>
      ))}
      {editing && (
        <RuleModal
          rule={editing === 'new' ? null : editing}
          ctx={ctx}
          onClose={() => setEditing(null)}
          onSave={async (data) => {
            if (editing === 'new') await createRule(data);
            else await updateRule(editing.id, data);
            setEditing(null);
          }}
        />
      )}
      {runsFor !== null && (
        <RuleRunsModal ruleId={runsFor} rules={rules} onClose={() => setRunsFor(null)} />
      )}
    </div>
  );
}

function Toggle({ on, onChange }) {
  return (
    <button type="button" onClick={onChange} title={on ? 'Enabled' : 'Disabled'} style={{
      position: 'relative', width: 38, height: 22, borderRadius: 999, border: 'none', cursor: 'pointer',
      background: on ? NX.green : NX.border, transition: 'background 0.15s', flexShrink: 0,
    }}>
      <span style={{ position: 'absolute', top: 2, left: on ? 18 : 2, width: 18, height: 18, borderRadius: '50%', background: '#fff', transition: 'left 0.15s', boxShadow: '0 1px 2px rgba(0,0,0,0.2)' }} />
    </button>
  );
}

/** One value control, chosen by what the trigger / condition / action expects. */
// A Status or Priority condition renders a <select> with no blank option, so
// the browser shows the first choice selected; the draft has to agree or Save
// refuses a row that looks filled in.
function firstConditionValue(field, ctx) {
  const kind = CONDITION_FIELDS.find((x) => x.value === field)?.valueKind;
  if (kind === 'status') return ctx.statusOrder[0] || '';
  if (kind === 'priority') return PRIORITY_KEYS[0] || '';
  return '';
}

function RuleValueInput({ kind, value, onChange, ctx, anyLabel }) {
  const style = { ...selectStyle, flex: 1, minWidth: 0 };
  if (kind === 'none') return null;
  if (kind === 'status') {
    return (
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} style={style}>
        {anyLabel && <option value="">{anyLabel}</option>}
        {ctx.statusOrder.map((s) => <option key={s} value={s}>{ctx.statusLabel(s)}</option>)}
      </select>
    );
  }
  if (kind === 'priority') {
    return (
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} style={style}>
        {anyLabel && <option value="">{anyLabel}</option>}
        {PRIORITY_KEYS.map((p) => <option key={p} value={p}>{PRIORITY_META[p].label}</option>)}
      </select>
    );
  }
  if (kind === 'project' || kind === 'team') {
    const rows = kind === 'project' ? ctx.projects.filter((p) => !p.archived && !p.deletedAt) : ctx.teams;
    const options = [...(anyLabel ? [{ id: '', label: anyLabel }] : []), ...rows.map((r) => ({ id: r.id, label: r.name }))];
    return (
      <div style={{ flex: 1, minWidth: 0 }}>
        <SearchSelect options={options} value={value ?? ''} onPick={onChange}
          placeholder={anyLabel || (kind === 'project' ? 'Choose a project' : 'Choose a team')}
          buttonStyle={{ width: '100%' }} />
      </div>
    );
  }
  if (kind === 'person') {
    return (
      <div style={{ flex: 1, minWidth: 0 }}>
        <PersonSelect value={value || ''} onChange={(email) => onChange(email || '')} people={ctx.people}
          placeholder={anyLabel || 'Choose a person'} />
      </div>
    );
  }
  if (kind === 'days') {
    return (
      <input type="number" step={1} value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
        style={{ ...inputStyle, width: 96, flexShrink: 0 }} />
    );
  }
  if (kind === 'comment') {
    return (
      <textarea value={value ?? ''} onChange={(e) => onChange(e.target.value)} rows={2}
        placeholder="e.g. {assignee}, {title} is due {due} - please confirm the date."
        style={{ ...inputStyle, flex: 1, minWidth: 0, height: 'auto', resize: 'vertical', fontFamily: FONT }} />
    );
  }
  return <input value={value ?? ''} onChange={(e) => onChange(e.target.value)} placeholder={kind === 'text' ? 'Tag' : ''} style={{ ...inputStyle, flex: 1, minWidth: 0 }} />;
}

// ── Custom field, create task, move and email editors (Oct 22 2026) ──────────
const miniLabel = { fontSize: 12, fontWeight: 600, color: NX.dim, minWidth: 92, flexShrink: 0 };
const editorBox = { flexBasis: '100%', display: 'flex', flexDirection: 'column', gap: 8, padding: 10, borderRadius: 10, background: NX.hover };
const editorRow = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' };
const placeholderHint = (extra) => (
  <div style={{ fontSize: 12, color: NX.faint }}>Fill-ins: {COMMENT_PLACEHOLDERS.join(' ')}.{extra ? ` ${extra}` : ''}</div>
);

/** The custom fields this company can see (the store is already company-filtered). */
function CustomFieldPicker({ value, onChange, ctx, writable = false }) {
  // A formula field is calculated, never stored: a rule can neither watch,
  // test nor set it (task_automation.FORMULA_TYPE). Read-only fields can be
  // watched but not set.
  const rows = ctx.customFields.filter((f) => f.type !== 'formula' && (!writable || !f.readOnly));
  return (
    <div style={{ flex: 1, minWidth: 160 }}>
      <SearchSelect options={rows.map((f) => ({ id: f.id, label: f.name }))} value={value || ''}
        onPick={onChange} placeholder="Choose a custom field" emptyText="No custom fields yet."
        buttonStyle={{ width: '100%' }} />
    </div>
  );
}

/** One custom field value, shaped by the field's type. `anyLabel` adds a blank choice. */
function CustomFieldValueInput({ field, value, onChange, ctx, anyLabel }) {
  const style = { ...selectStyle, flex: 1, minWidth: 140 };
  if (!field) return <span style={{ flex: 1, fontSize: 12, color: NX.faint }}>Pick a field first.</span>;
  const type = field.type || 'text';
  if (type === 'select' || type === 'multiselect') {
    return (
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} style={style}>
        {anyLabel ? <option value="">{anyLabel}</option> : <option value="" disabled>Choose an option</option>}
        {fieldOptions(field).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
    );
  }
  if (type === 'checkbox') {
    const v = value === true ? 'checked' : value === false ? 'unchecked' : (value ?? '');
    return (
      <select value={v} onChange={(e) => onChange(e.target.value)} style={style}>
        {anyLabel ? <option value="">{anyLabel}</option> : <option value="" disabled>Choose</option>}
        <option value="checked">Checked</option>
        <option value="unchecked">Unchecked</option>
      </select>
    );
  }
  if (type === 'people') {
    return (
      <div style={{ flex: 1, minWidth: 140 }}>
        <PersonSelect value={value || ''} onChange={(email) => onChange(email || '')} people={ctx.people}
          placeholder={anyLabel || 'Choose a person'} />
      </div>
    );
  }
  if (type === 'date') {
    return (
      <DateField value={value || ''} onChange={(v) => onChange(v || '')} placeholder={anyLabel || 'Pick a date'}
        title={field.name} style={{ ...inputStyle, cursor: 'pointer', flex: 1, minWidth: 140 }} />
    );
  }
  return (
    <input type={type === 'number' ? 'number' : 'text'} value={value ?? ''} onChange={(e) => onChange(e.target.value)}
      placeholder={anyLabel || 'Value'} style={{ ...inputStyle, flex: 1, minWidth: 140 }} />
  );
}

/** Trigger value for "When a custom field changes": the field, then what it changes to. */
function FieldChangeInput({ value, onChange, ctx }) {
  const v = value && typeof value === 'object' ? value : { fieldId: '', to: '' };
  const field = ctx.customFields.find((f) => f.id === v.fieldId);
  return (
    <div style={{ ...editorRow, flex: 1, minWidth: 0 }}>
      <CustomFieldPicker value={v.fieldId} ctx={ctx} onChange={(id) => onChange({ fieldId: id, to: '' })} />
      {field && (
        <CustomFieldValueInput field={field} value={v.to} ctx={ctx} onChange={(to) => onChange({ ...v, to })}
          anyLabel={field.type === 'multiselect' ? 'Any change' : 'Any value'} />
      )}
    </div>
  );
}

function CreateTaskEditor({ value, onChange, ctx }) {
  const v = value && typeof value === 'object' ? value : {};
  const set = (patch) => onChange({ ...v, ...patch });
  // "A specific person" before one is picked has no email to store yet, so
  // the choice is held here.
  const [who, setWho] = useState(() => (v.assignee === '{assignee}' ? 'same' : v.assignee ? 'person' : 'none'));
  const pickWho = (w) => { setWho(w); set({ assignee: w === 'same' ? '{assignee}' : '' }); };
  return (
    <div style={editorBox}>
      <div style={editorRow}>
        <span style={miniLabel}>Title</span>
        <input value={v.title ?? ''} maxLength={MAX_TITLE} onChange={(e) => set({ title: e.target.value })}
          placeholder="e.g. Follow up: {title}" style={{ ...inputStyle, flex: 1, minWidth: 160 }} />
      </div>
      <label style={{ ...editorRow, fontSize: 13, color: NX.ink, cursor: 'pointer' }}>
        <input type="checkbox" checked={!!v.asSubtask} onChange={(e) => set({ asSubtask: e.target.checked })} />
        Create it as a subtask of the task that triggered the rule
      </label>
      {!v.asSubtask && (
        <div style={editorRow}>
          <span style={miniLabel}>Project</span>
          <RuleValueInput kind="project" value={v.projectId || ''} ctx={ctx} anyLabel="Same Project"
            onChange={(id) => set({ projectId: id })} />
        </div>
      )}
      <div style={editorRow}>
        <span style={miniLabel}>Assignee</span>
        <select value={who} onChange={(e) => pickWho(e.target.value)} style={{ ...selectStyle, width: 190, flexShrink: 0 }}>
          <option value="none">Nobody</option>
          <option value="same">The Same Assignees</option>
          <option value="person">A Specific Person</option>
        </select>
        {who === 'person' && (
          <div style={{ flex: 1, minWidth: 140 }}>
            <PersonSelect value={v.assignee || ''} onChange={(email) => set({ assignee: email || '' })} people={ctx.people}
              placeholder="Choose a person" />
          </div>
        )}
      </div>
      <div style={editorRow}>
        <span style={miniLabel}>Due</span>
        <input type="number" step={1} value={v.dueInDays ?? ''} placeholder="-"
          onChange={(e) => set({ dueInDays: e.target.value === '' ? '' : Number(e.target.value) })}
          style={{ ...inputStyle, width: 80, flexShrink: 0 }} />
        <span style={{ fontSize: 12, color: NX.dim }}>days from the day it is created (blank = no due date)</span>
      </div>
      <div style={editorRow}>
        <span style={miniLabel}>Priority</span>
        <select value={v.priority || ''} onChange={(e) => set({ priority: e.target.value })} style={{ ...selectStyle, width: 190, flexShrink: 0 }}>
          <option value="">Default (Medium)</option>
          {PRIORITY_KEYS.map((p) => <option key={p} value={p}>{PRIORITY_META[p].label}</option>)}
        </select>
      </div>
      {placeholderHint('Created as the person whose change fired the rule, so it follows their access. A task a rule creates never triggers other rules.')}
    </div>
  );
}

function MoveEditor({ value, onChange, ctx }) {
  const v = value && typeof value === 'object' ? value : {};
  // The store's sections are as of when Tasks loaded; a project picked here
  // may have sections made since. Re-read them (the existing sections API)
  // whenever the destination changes; the store's copy shows meanwhile.
  const [fetched, setFetched] = useState(null);
  useEffect(() => {
    if (!v.projectId) return undefined;
    let alive = true;
    api.getTaskSections()
      .then((rows) => { if (alive && Array.isArray(rows)) setFetched(rows); })
      .catch(() => {});
    return () => { alive = false; };
  }, [v.projectId]);
  const sections = (fetched || ctx.sections).filter((s) => s.projectId === v.projectId);
  return (
    <div style={editorBox}>
      <div style={editorRow}>
        <span style={miniLabel}>Project</span>
        <RuleValueInput kind="project" value={v.projectId || ''} ctx={ctx} onChange={(id) => onChange({ projectId: id, sectionId: '' })} />
      </div>
      {!!sections.length && (
        <div style={editorRow}>
          <span style={miniLabel}>Section</span>
          <select value={v.sectionId || ''} onChange={(e) => onChange({ ...v, sectionId: e.target.value })} style={{ ...selectStyle, flex: 1, minWidth: 140 }}>
            <option value="">No Section</option>
            {sections.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
      )}
      <div style={{ fontSize: 12, color: NX.faint }}>Subtasks move with the task. A move made by a rule does not trigger other rules.</div>
    </div>
  );
}

function EmailEditor({ value, onChange, ctx }) {
  const v = value && typeof value === 'object' ? value : {};
  const set = (patch) => onChange({ ...v, ...patch });
  const preset = EMAIL_TO.some((x) => x.value === v.to && x.value !== 'person');
  const [person, setPerson] = useState(() => !preset && !!v.to);
  const choice = preset ? v.to : (person || v.to ? 'person' : 'assignees');
  return (
    <div style={editorBox}>
      <div style={editorRow}>
        <span style={miniLabel}>To</span>
        <select value={choice} onChange={(e) => { const to = e.target.value; setPerson(to === 'person'); set({ to: to === 'person' ? '' : to }); }}
          style={{ ...selectStyle, width: 190, flexShrink: 0 }}>
          {EMAIL_TO.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
        </select>
        {choice === 'person' && (
          <div style={{ flex: 1, minWidth: 140 }}>
            <PersonSelect value={v.to || ''} onChange={(email) => set({ to: email || '' })} people={ctx.people}
              placeholder="Choose a person" />
          </div>
        )}
      </div>
      <div style={editorRow}>
        <span style={miniLabel}>Subject</span>
        <input value={v.subject ?? ''} maxLength={MAX_SUBJECT} onChange={(e) => set({ subject: e.target.value })}
          placeholder="e.g. {title} is over budget" style={{ ...inputStyle, flex: 1, minWidth: 160 }} />
      </div>
      <div style={{ ...editorRow, alignItems: 'flex-start' }}>
        <span style={{ ...miniLabel, paddingTop: 8 }}>Message</span>
        <textarea value={v.body ?? ''} maxLength={MAX_BODY} rows={4} onChange={(e) => set({ body: e.target.value })}
          placeholder="e.g. {assignee}, {title} in {project} needs a look before {due}."
          style={{ ...inputStyle, flex: 1, minWidth: 160, height: 'auto', resize: 'vertical', fontFamily: FONT }} />
      </div>
      {placeholderHint('Sent with the regular task emails (batched, and respecting mutes), only to Nexus people who can see the task.')}
    </div>
  );
}

function FieldSetEditor({ value, onChange, ctx }) {
  const v = value && typeof value === 'object' ? value : {};
  const field = ctx.customFields.find((f) => f.id === v.fieldId);
  return (
    <div style={editorBox}>
      <div style={editorRow}>
        <span style={miniLabel}>Field</span>
        <CustomFieldPicker value={v.fieldId} ctx={ctx} writable onChange={(id) => onChange({ fieldId: id, value: '' })} />
      </div>
      {field && (
        <div style={editorRow}>
          <span style={miniLabel}>Value</span>
          <CustomFieldValueInput field={field} value={v.value} ctx={ctx} onChange={(val) => onChange({ ...v, value: val })}
            anyLabel="Clear the Field" />
        </div>
      )}
    </div>
  );
}

const OBJECT_EDITORS = { create_task: CreateTaskEditor, move: MoveEditor, email: EmailEditor, field_set: FieldSetEditor };

export function RuleModal({ rule, ctx, onClose, onSave }) {
  const [draft, setDraft] = useState(() => ruleDraft(rule));
  const initial = useMemo(() => JSON.stringify(ruleDraft(rule)), [rule]);
  const dirty = JSON.stringify(draft) !== initial;
  const problem = ruleProblem(draft);
  const triggerDef = TRIGGER_TYPES.find((t) => t.value === draft.trigger.type) || TRIGGER_TYPES[0];
  const [tried, setTried] = useState(false);
  const { error, busy, run } = useSheetSave(onSave);

  const set = (patch) => setDraft((d) => ({ ...d, ...patch }));
  const setTrigger = (type) => set({ trigger: { type, value: defaultTriggerValue(type) } });
  const setCond = (i, patch) => set({ conditions: draft.conditions.map((c, idx) => (idx === i ? { ...c, ...patch } : c)) });
  const setAction = (i, patch) => set({ actions: draft.actions.map((a, idx) => (idx === i ? { ...a, ...patch } : a)) });

  const save = () => {
    setTried(true);
    if (problem) return undefined;
    return run(rulePayload(draft));
  };

  const rowStyle = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' };
  const anyLabel = {
    status: 'Any status', priority: 'Any priority', person: 'Anyone', project: 'Any project',
  }[triggerDef.valueKind];

  return (
    <Modal title={rule ? 'Edit Rule' : 'New Rule'} onClose={onClose} isDirty={dirty} onSave={save} footer={
      <>
        <SaveError>{(tried && problem) || error}</SaveError>
        <button style={btn('ghost')} onClick={onClose}>Cancel</button>
        <button style={btn('primary')} disabled={busy} onClick={save}>{rule ? 'Save Rule' : 'Add Rule'}</button>
      </>
    }>
      <Field label="Rule name">
        <input value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Escalate anything two days from due" style={inputStyle} />
      </Field>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
        <Toggle on={draft.enabled} onChange={() => set({ enabled: !draft.enabled })} />
        <span style={{ fontSize: 13, color: NX.dim }}>{draft.enabled ? 'Enabled' : 'Disabled'}</span>
      </div>

      <label style={fieldLabel}>When</label>
      <div style={{ ...rowStyle, marginBottom: 4 }}>
        <select value={draft.trigger.type} onChange={(e) => setTrigger(e.target.value)} style={{ ...selectStyle, flex: 1, minWidth: 200 }}>
          {TRIGGER_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
        {triggerDef.valueKind === 'days' ? (
          <DaysOffsetInput value={draft.trigger.value} onChange={(v) => set({ trigger: { ...draft.trigger, value: v } })} />
        ) : triggerDef.valueKind === 'field_change' ? (
          <FieldChangeInput value={draft.trigger.value} ctx={ctx} onChange={(v) => set({ trigger: { ...draft.trigger, value: v } })} />
        ) : (
          <RuleValueInput kind={triggerDef.valueKind} value={draft.trigger.value} ctx={ctx} anyLabel={anyLabel}
            onChange={(v) => set({ trigger: { ...draft.trigger, value: v } })} />
        )}
      </div>
      <div style={{ fontSize: 12, color: NX.faint, marginBottom: 14 }}>
        {draft.trigger.type === 'due_date_arrives'
          ? 'Checked hourly. Each open task is acted on once per date; a task whose date moves is checked again on its new date.'
          : draft.trigger.type === 'custom_field_changed'
            ? 'Runs when a person changes the field, including through a bulk edit. For a multi-select field, "changes to" means the option was added.'
            : 'Runs when a person makes this change, including through a bulk edit. Changes made by other rules do not count.'}
      </div>

      <label style={fieldLabel}>Only if</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {draft.conditions.length === 0 && <div style={{ fontSize: 13, color: NX.faint }}>Every task that matches the trigger. Add a condition to narrow it.</div>}
        {draft.conditions.map((c, i) => {
          const f = CONDITION_FIELDS.find((x) => x.value === c.field) || CONDITION_FIELDS[0];
          return (
            <div key={i} style={rowStyle}>
              <select value={c.field} onChange={(e) => setCond(i, { field: e.target.value, value: firstConditionValue(e.target.value, ctx), fieldId: '' })} style={{ ...selectStyle, width: 130, flexShrink: 0 }}>
                {CONDITION_FIELDS.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
              </select>
              {f.valueKind === 'field_value' && (
                <CustomFieldPicker value={c.fieldId} ctx={ctx} onChange={(id) => setCond(i, { fieldId: id, value: '' })} />
              )}
              <select value={c.op} onChange={(e) => setCond(i, { op: e.target.value })} style={{ ...selectStyle, width: 90, flexShrink: 0 }}>
                {CONDITION_OPS.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
              </select>
              {f.valueKind === 'field_value' ? (
                <CustomFieldValueInput field={ctx.customFields.find((x) => x.id === c.fieldId)} value={c.value} ctx={ctx}
                  onChange={(v) => setCond(i, { value: v })} />
              ) : (
                <RuleValueInput kind={f.valueKind} value={c.value} ctx={ctx} onChange={(v) => setCond(i, { value: v })} />
              )}
              <IconButton icon={X} title="Remove Condition" onClick={() => set({ conditions: draft.conditions.filter((_, idx) => idx !== i) })} />
            </div>
          );
        })}
      </div>
      {draft.conditions.length < MAX_CONDITIONS && (
        <button style={{ ...btn('outline'), marginTop: 8, marginBottom: 14 }}
          onClick={() => set({ conditions: [...draft.conditions, { field: 'project', op: 'is', value: '' }] })}>
          <Plus size={14} />Add Condition
        </button>
      )}

      <label style={fieldLabel}>Then</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {draft.actions.map((a, i) => {
          const def = ACTION_TYPES.find((x) => x.value === a.type) || ACTION_TYPES[0];
          const Editor = OBJECT_EDITORS[def.valueKind];
          return (
            <div key={a.key || i} style={{ ...rowStyle, alignItems: def.valueKind === 'comment' ? 'flex-start' : 'center' }}>
              <select value={a.type} onChange={(e) => setAction(i, { type: e.target.value, value: defaultActionValue(e.target.value) })} style={{ ...selectStyle, width: 220, flexShrink: 0 }}>
                {ACTION_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
              {Editor ? <div style={{ flex: 1 }} /> : (
                <RuleValueInput kind={def.valueKind} value={a.value} ctx={ctx} onChange={(v) => setAction(i, { value: v })} />
              )}
              <IconButton icon={X} title="Remove Action" onClick={() => set({ actions: draft.actions.filter((_, idx) => idx !== i) })} />
              {/* Keyed by the row's own id (and type, so a new type starts fresh) -
                  never the index: removing a row must not hand the next row this
                  editor's local state. */}
              {Editor && <Editor key={`${a.key || i}:${a.type}`} value={a.value} ctx={ctx} onChange={(v) => setAction(i, { value: v })} />}
              {def.valueKind === 'comment' && (
                <div style={{ flexBasis: '100%', fontSize: 12, color: NX.faint, marginTop: -4 }}>
                  Fill-ins: {COMMENT_PLACEHOLDERS.join(' ')}. Posted by "Automation" and emailed like any comment.
                </div>
              )}
            </div>
          );
        })}
      </div>
      {draft.actions.length < MAX_ACTIONS && (
        <button style={{ ...btn('outline'), marginTop: 8 }} onClick={() => set({ actions: [...draft.actions, { type: 'set_priority', value: 'high', key: newActionKey() }] })}>
          <Plus size={14} />Add Action
        </button>
      )}
    </Modal>
  );
}

/** "2 days [before|after] the due date" as a number plus a direction. */
function DaysOffsetInput({ value, onChange }) {
  const n = Number(value || 0);
  const dir = n < 0 ? 'before' : n > 0 ? 'after' : 'on';
  const abs = Math.abs(n);
  const setDir = (d) => onChange(d === 'on' ? 0 : d === 'before' ? -(abs || 1) : (abs || 1));
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
      {dir !== 'on' && (
        <input type="number" min={1} step={1} value={abs} onChange={(e) => { const v = Math.max(1, Math.floor(Number(e.target.value) || 1)); onChange(dir === 'before' ? -v : v); }}
          style={{ ...inputStyle, width: 72 }} />
      )}
      <select value={dir} onChange={(e) => setDir(e.target.value)} style={{ ...selectStyle, width: 190 }}>
        <option value="before">{dir === 'before' ? 'day(s) before the due date' : 'Before the due date'}</option>
        <option value="on">On the due date</option>
        <option value="after">{dir === 'after' ? 'day(s) after the due date' : 'After the due date'}</option>
      </select>
    </div>
  );
}

function RuleRunsModal({ ruleId, rules, onClose }) {
  const [rows, setRows] = useState(null);
  const [filter, setFilter] = useState(ruleId || '');
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    // Stale rows stay on screen while the next filter loads - no flash to empty.
    let alive = true;
    api.getTaskAutomationRuns(filter, 100)
      .then((r) => { if (alive) { setRows(r || []); setFailed(false); } })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [filter, again]);
  const openTask = (id) => { if (id) window.dispatchEvent(new CustomEvent('nexus:open-task', { detail: { taskId: id } })); };
  return (
    <Modal title="Automation Runs" onClose={onClose} footer={<button style={btn('ghost')} onClick={onClose}>Close</button>}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <select value={filter} onChange={(e) => setFilter(e.target.value)} style={{ ...selectStyle, maxWidth: 320 }}>
          <option value="">All rules</option>
          {rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <span style={{ fontSize: 12, color: NX.faint }}>Newest first, last 100.</span>
      </div>
      <AsyncSection error={failed} loading={rows === null} skeleton={<LoadingState />} isEmpty={!rows?.length}
        errorMessage="The runs could not be loaded." retryLabel="Try Again" onRetry={() => { setFailed(false); setRows(null); setAgain((n) => n + 1); }}
        emptyContent={<EmptyState icon={Zap} title="No Runs Yet" hint="A line appears here each time a rule fires on a task." />}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {(rows || []).map((x) => (
            <div key={x.id} style={{ ...card, padding: '8px 12px', display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13 }}>
              <span style={{ ...iconBadge, width: 26, height: 26, color: x.status === 'error' ? NX.redInk : NX.amber }}>
                {x.status === 'error' || x.status === 'partial' ? <AlertTriangle size={14} /> : <Zap size={14} />}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div>
                  <span style={{ fontWeight: 700 }}>{x.ruleName}</span>
                  <span style={{ color: NX.dim }}> on </span>
                  <button type="button" onClick={() => openTask(x.taskId)} style={{ ...btn('ghost'), padding: 0, height: 'auto', fontWeight: 600, color: NX.blueInk }}>{x.taskTitle || 'a task'}</button>
                </div>
                <div style={{ color: x.status === 'error' ? NX.redInk : NX.dim, marginTop: 1 }}>
                  {x.status === 'error' ? `Failed: ${x.detail}` : (x.actions || []).map((ln, n) => (
                    // A partial run: the lines that could not run read in red (task_automation._record).
                    <span key={n} style={{ color: String(ln).startsWith('could not ') ? NX.redInk : undefined }}>
                      {n ? '; ' : ''}{ln}
                    </span>
                  ))}
                </div>
              </div>
              <div style={{ color: NX.faint, whiteSpace: 'nowrap', fontSize: 12 }}>{fmtDateTime(x.at)}<br />{x.event}</div>
            </div>
          ))}
        </div>
      </AsyncSection>
    </Modal>
  );
}

// ── 2. Custom fields ──────────────────────────────────────────────────────────
const FIELD_TYPES = [
  { value: 'text', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'date', label: 'Date' },
  { value: 'select', label: 'Select' },
  { value: 'multiselect', label: 'Multi-Select' },
  { value: 'people', label: 'People' },
  { value: 'checkbox', label: 'Checkbox' },
  // Worked out from other fields, never stored per task (Oct 22 2026).
  { value: 'formula', label: 'Formula' },
];
// The two kinds whose value is chosen from a fixed option list.
const OPTION_TYPES = ['select', 'multiselect'];

function FieldsTab({ store }) {
  const { customFields, createCustomField, updateCustomField, deleteCustomField, projects = [] } = store;
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);
  const projectName = (id) => projects.find((p) => p.id === id)?.name || '';
  // Formula columns that name the field would show #Error once it is gone
  // (Oct 22 2026), so the question lists them. The server asks too (409 with
  // the ones this screen did not know about) - answered the same way.
  const deleteFieldAsking = async (f) => {
    const uses = formulasUsing(customFields, f);
    const ask = (names) => dialog.confirm(names.length
      ? `Delete field "${f.name}"?\n\nThese formula columns use it and will show #Error: ${names.join(', ')}.`
      : `Delete field "${f.name}"?`, { title: 'Delete Field', confirmText: 'Delete', danger: true });
    if (!(await ask(uses.map((g) => g.name)))) return;
    try {
      await deleteCustomField(f.id, { force: uses.length > 0 });
    } catch (e) {
      if (e?.status !== 409) { dialog.alert(e?.message || 'The field could not be deleted.'); return; }
      if (await ask(e.detail?.formulas || [])) await deleteCustomField(f.id, { force: true }).catch((err) => dialog.alert(err?.message || 'The field could not be deleted.'));
    }
  };

  return (
    <div>
      <SectionHead
        title="Custom Fields"
        hint="Extra fields on tasks or projects (text, number, date, checkbox or a select list). Scope a task field to specific projects so it is not a column in every one."
        action={<button style={btn('primary')} onClick={() => setAdding(true)}><Plus size={15} />New Custom Field</button>}
      />
      {customFields.length === 0 ? (
        <EmptyState icon={ListChecks} title="No Custom Fields" hint="Add a field to capture extra data on tasks or projects." />
      ) : customFields.map((f) => (
        <RowCard key={f.id}>
          <span style={{ ...iconBadge, color: NX.blueInk }}><ListChecks size={16} /></span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>{f.name}</div>
            {f.description && <div style={{ fontSize: 12, color: NX.dim, marginTop: 1 }}>{f.description}</div>}
            {f.type === 'formula' && f.formula && (
              <code style={{ display: 'block', fontSize: 12, color: NX.dim, marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>= {f.formula}</code>
            )}
            {OPTION_TYPES.includes(f.type) && !!(f.options || []).length && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 3 }}>
                {(f.options || []).slice(0, LIST_CAP).map((o) => {
                  const opt = typeof o === 'string' ? { id: o, label: o, color: NX.dim } : o;
                  return <span key={opt.id} style={chip(opt.color || NX.dim, `${opt.color || NX.dim}1a`)}>{opt.label}</span>;
                })}
                {(f.options || []).length > LIST_CAP && (
                  <span style={chip(NX.dim, NX.border2)}>+{(f.options || []).length - LIST_CAP} more</span>
                )}
              </div>
            )}
            {(f.appliesTo || []).includes('task') && (
              <div style={{ fontSize: 12, color: NX.faint, marginTop: 3 }}>
                {(f.projectIds || []).length
                  ? capList((f.projectIds || []).map(projectName).filter(Boolean))
                  : 'Every project'}
              </div>
            )}
          </div>
          {(f.appliesTo || []).includes('task') && <span style={chip(NX.purple, 'rgba(124,58,237,0.12)')}>Task field</span>}
          {(f.appliesTo || []).includes('project') && <span style={chip(NX.purple, 'rgba(124,58,237,0.12)')}>Project field</span>}
          {f.required
            ? <span style={chip(NX.red, 'rgba(220,38,38,0.12)')}>Required</span>
            : (f.requiredProjectIds || []).length > 0 && (
              <span title={`Required in ${(f.requiredProjectIds || []).map(projectName).filter(Boolean).join(', ')}`}
                style={chip(NX.red, 'rgba(220,38,38,0.12)')}>
                Required in {(f.requiredProjectIds || []).length} {(f.requiredProjectIds || []).length === 1 ? 'Project' : 'Projects'}
              </span>
            )}
          {f.readOnly && f.type !== 'formula' && <span title="Calculated in Asana - imported but never pushed back" style={chip(NX.dim, NX.border2)}>Read-only</span>}
          <span style={chip(NX.dim, NX.border2)}>{FIELD_TYPES.find((t) => t.value === f.type)?.label || f.type}</span>
          <IconButton icon={Pencil} title="Edit Field" onClick={() => setEditing(f)} />
          <IconButton icon={Trash2} title="Delete Field" danger onClick={() => deleteFieldAsking(f)} />
        </RowCard>
      ))}
      {adding && <FieldModal projects={projects} store={store} onClose={() => setAdding(false)} onSave={async (d) => { await createCustomField(d); setAdding(false); }} />}
      {editing && <FieldModal projects={projects} store={store} field={editing} onClose={() => setEditing(null)}
        onSave={async (d) => {
          // The lists the form opened on, so a project added elsewhere since stays.
          await updateCustomField(editing.id, { ...d, base_project_ids: editing.projectIds || [], base_required_project_ids: editing.requiredProjectIds || [] });
          setEditing(null);
        }} />}
    </div>
  );
}

const FIELD_OPTION_COLORS = ['#2563eb', '#0d9488', '#16a34a', '#7c3aed', '#d97706',
  '#dc2626', '#db2777', '#0891b2', '#4f46e5', '#475569'];

// `field` set = editing that field; absent = creating a new one. The TYPE is
// not editable on an existing field: values already stored are in that type's
// shape, and switching, say, select to number would leave every captured value
// unreadable. Renaming and rescoping - the reasons anyone opens this - are safe
// because a task's values are keyed by field id, not by name.
// An option as an editable row. It carries its id: tasks store the id, so a
// renamed option keeps every value already picked.
const optionRows = (field) => {
  const rows = (field?.options || []).map((o) => (typeof o === 'string'
    ? { id: o, label: o, color: FIELD_OPTION_COLORS[0] }
    : { id: o.id || o.label || '', label: o.label || o.id || '', color: o.color || FIELD_OPTION_COLORS[0], code: o.code || '' }));
  return rows.length ? rows : [{ label: '', color: FIELD_OPTION_COLORS[0] }];
};

// The rows as the options to save. A new option's id is its name, unless that
// name is the id an earlier option was made with (renamed or removed since) -
// tasks still hold that one, and it must not come to mean this option.
const optionsToSave = (rows, before) => {
  const kept = rows.filter((o) => o.label.trim());
  const taken = new Set(kept.map((o) => o.id).filter(Boolean));
  const makeId = (label) => {
    const other = (id) => taken.has(id) || before.some((o) => o.id === id && o.label !== label);
    let id = label;
    for (let n = 2; other(id); n += 1) id = `${label} (${n})`;
    taken.add(id);
    return id;
  };
  return kept.map((o) => {
    const label = o.label.trim();
    return { id: o.id || makeId(label), label, color: o.color, ...(cleanCode(o.code) ? { code: cleanCode(o.code) } : {}) };
  });
};

const APPLIES_TO_OPTS = [
  { value: 'task', label: 'Tasks' },
  { value: 'project', label: 'Projects' },
];

export function FieldModal({ projects = [], field = null, onClose, onSave, store = null }) {
  const [name, setName] = useState(field?.name || '');
  const [description, setDescription] = useState(field?.description || '');
  const [type, setType] = useState(field?.type || 'text');
  // Formula columns (Oct 22 2026): the expression and how its result reads.
  const [formula, setFormula] = useState(field?.formula || '');
  const [formulaFormat, setFormulaFormat] = useState(normalizeFormat(field?.formulaFormat));
  const isFormula = type === 'formula';
  const fctx = useMemo(() => formulaContext(store?.customFields || [], field?.id || '__draft'), [store?.customFields, field?.id]);
  const formulaProblem = isFormula ? checkFormula(formula, { selfName: name.trim(), ...fctx }) : '';
  // Only a NEW name is held to it - an older field keeps whatever it is
  // called - except that a formula column never takes a built-in's name
  // (checked again when a field becomes one). An ordinary field may; it
  // only gets a hint.
  const nameChanged = name !== (field?.name || '');
  const nameProblem = isFormula && (nameChanged || type !== (field?.type || 'text'))
    ? formulaNameProblem(name) : nameChanged ? fieldNameProblem(name) : '';
  const nameHint = !isFormula && !nameProblem ? builtinNameHint(name) : '';
  const blocked = formulaProblem || nameProblem;
  // A field can apply to tasks, projects, or both at once.
  const [appliesTo, setAppliesTo] = useState(field?.appliesTo?.length ? field.appliesTo : ['task']);
  const [options, setOptions] = useState(() => optionRows(field));
  const { error, busy, run } = useSheetSave(onSave);
  // Empty = the field applies to every project, which is how every field
  // behaved before scoping existed. Meaningless when the field doesn't apply
  // to tasks at all (there is no per-task column to scope).
  const [projectIds, setProjectIds] = useState(field?.projectIds || []);
  // Required per project (Neil, Oct 13 2026). With projects picked, each one
  // has its own Required tick (requiredProjectIds); with none picked (every
  // project), `required` means every project, or requiredProjectIds names
  // the few it is required in. A field that was "required" while scoped
  // opens with all of its projects ticked - the same thing, said per project.
  const initialReq = useMemo(() => {
    const scoped = (field?.projectIds || []).length > 0;
    return {
      required: !!field?.required && !scoped,
      requiredProjectIds: field?.required && scoped ? [...field.projectIds] : (field?.requiredProjectIds || []),
    };
  }, [field]);
  const [required, setRequired] = useState(initialReq.required);
  const [requiredProjectIds, setRequiredProjectIds] = useState(initialReq.requiredProjectIds);
  const toggleRequiredIn = (pid) => setRequiredProjectIds((cur) => (cur.includes(pid) ? cur.filter((x) => x !== pid) : [...cur, pid]));
  const initial = useMemo(() => ({
    name: field?.name || '', description: field?.description || '', type: field?.type || 'text',
    appliesTo: field?.appliesTo?.length ? field.appliesTo : ['task'],
    options: optionRows(field),
    projectIds: field?.projectIds || [], required: initialReq.required,
    requiredProjectIds: initialReq.requiredProjectIds,
  }), [field, initialReq]);
  const dirty = name !== initial.name || description !== initial.description || type !== initial.type
    || required !== initial.required
    || JSON.stringify(requiredProjectIds) !== JSON.stringify(initial.requiredProjectIds)
    || JSON.stringify(appliesTo) !== JSON.stringify(initial.appliesTo)
    || JSON.stringify(options) !== JSON.stringify(initial.options)
    || JSON.stringify(projectIds) !== JSON.stringify(initial.projectIds)
    || formula !== (field?.formula || '')
    || JSON.stringify(formulaFormat) !== JSON.stringify(normalizeFormat(field?.formulaFormat));

  const setOpt = (i, patch) => setOptions((prev) => prev.map((o, idx) => (idx === i ? { ...o, ...patch } : o)));
  // Intacct entity numbers on the options (Neil, 12/17/2026): typed by hand,
  // or offered by Match to Intacct (names Intacct has exactly once; a number
  // already typed is never replaced). Nothing saves until Save Field.
  const [codesOn, setCodesOn] = useState(() => (field?.options || []).some((o) => o && o.code));
  const [matchNote, setMatchNote] = useState(null);
  const [matching, setMatching] = useState(false);
  // Intacct's entities, read once (Match, or the first number typed on a
  // row with no name). null = not read yet; [] = could not be read.
  const entitiesRef = useRef(null);
  const loadEntities = async () => {
    if (entitiesRef.current) return entitiesRef.current;
    const r = await api.getAccountingLocations();
    entitiesRef.current = r?.entities || [];
    return entitiesRef.current;
  };
  // A number typed on a row whose name is still blank fills the name from
  // Intacct (Neil, 12/17/2026: "Make it easy so that we can type it in") -
  // a typed name is never replaced.
  const typeCode = (i, raw) => {
    const code = raw.replace(/[^\d-]/g, '');
    setOpt(i, { code });
    if (!cleanCode(code) || options[i]?.label.trim()) return;
    loadEntities().then((list) => {
      const hit = entityByCode(list, code);
      if (!hit) return;
      setOptions((prev) => prev.map((o, idx) => (idx === i && o.code === code && !o.label.trim() ? { ...o, label: hit.name } : o)));
    }).catch(() => { entitiesRef.current = []; });
  };
  const addByNumber = () => {
    setCodesOn(true);
    setOptions((prev) => [...prev, { label: '', code: '', color: FIELD_OPTION_COLORS[prev.length % FIELD_OPTION_COLORS.length] }]);
  };
  const matchIntacct = async () => {
    setMatching(true);
    try {
      const found = matchEntityCodes(options.map((o) => ({ id: o.label, label: o.label })), await loadEntities());
      const named = options.filter((o) => o.label.trim());
      const filled = named.filter((o) => !o.code && found[o.label]).length;
      const none = named.filter((o) => !o.code && !found[o.label]).map((o) => o.label.trim());
      setOptions((prev) => prev.map((o) => (o.code || !found[o.label] ? o : { ...o, code: found[o.label].code })));
      setCodesOn(true);
      setMatchNote({ text: `Filled in ${filled} entity number${filled === 1 ? '' : 's'} from Intacct.`
        + (none.length ? ` No Intacct entity has the name of ${none.join(', ')} - type the number if it has one.` : '') });
    } catch {
      entitiesRef.current = null;
      setMatchNote({ text: "Couldn't read Intacct's entities - this needs Accounting access. You can still type the numbers.", warn: true });
      setCodesOn(true);
    } finally {
      setMatching(false);
    }
  };
  // At least one kind must stay checked - a field that applies to nothing
  // can't show up anywhere to be edited again.
  const toggleAppliesTo = (kind) => setAppliesTo((prev) => (prev.includes(kind)
    ? (prev.length > 1 ? prev.filter((k) => k !== kind) : prev)
    : [...prev, kind]));
  const save = () => {
    if (!name.trim() || nameProblem) return undefined;
    if (isFormula) {
      if (formulaProblem) return undefined;
      // Task-side, never required, no options - the server holds it to that too.
      return run({ name: name.trim(), description: description.trim(), type, options: [],
               project_ids: projectIds, required: false, required_project_ids: [], applies_to: ['task'],
               formula: formula.trim(), formula_format: formulaFormat });
    }
    const opts = OPTION_TYPES.includes(type) ? optionsToSave(options, optionRows(field)) : [];
    const taskSide = appliesTo.includes('task');
    const scoped = taskSide && projectIds.length > 0;
    return run({ name: name.trim(), description: description.trim(), type, options: opts,
             project_ids: taskSide ? projectIds : [],
             // Scoped: only the per-project ticks, and only for projects
             // still on the field. Every project: the switch, or the list.
             required: scoped ? false : required,
             required_project_ids: !taskSide ? []
               : scoped ? requiredProjectIds.filter((pid) => projectIds.includes(pid))
               : required ? [] : requiredProjectIds,
             applies_to: appliesTo });
  };

  return (
    <Modal title={field ? 'Edit Custom Field' : 'New Custom Field'} onClose={onClose} isDirty={dirty} onSave={name.trim() && !blocked ? save : undefined} footer={
      <>
        <SaveError>{error}</SaveError>
        <button style={btn('ghost')} onClick={onClose}>Cancel</button>
        <button style={{ ...btn('primary'), opacity: blocked ? 0.5 : 1 }} disabled={!!blocked || busy} onClick={save}>{field ? 'Save Field' : 'Add Field'}</button>
      </>
    }>
      <Field label="Name">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Story points, Location" style={inputStyle} aria-invalid={!!nameProblem || undefined} />
        {nameProblem && <div role="alert" style={{ fontSize: 12, color: NX.redInk, marginTop: 4 }}>{nameProblem}</div>}
        {nameHint && <div style={{ fontSize: 12, color: NX.faint, marginTop: 4 }}>{nameHint}</div>}
      </Field>
      <Field label="Description"><input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" style={inputStyle} /></Field>
      {!isFormula && <Field label="Applies To">
        <div style={{ display: 'flex', gap: 16 }}>
          {APPLIES_TO_OPTS.map((o) => (
            <label key={o.value} style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, cursor: 'pointer' }}>
              <input type="checkbox" className="nx-check" checked={appliesTo.includes(o.value)} onChange={() => toggleAppliesTo(o.value)} style={{ width: 15, height: 15, cursor: 'pointer' }} />
              {o.label}
            </label>
          ))}
        </div>
        {field && <div style={{ fontSize: 12, color: NX.faint, marginTop: 6 }}>Unchecking a kind moves the field off it - any values already saved under that kind stay stored but stop showing anywhere.</div>}
      </Field>}
      <Field label="Type">
        <select value={type} onChange={(e) => setType(e.target.value)} style={selectStyle}>
          {FIELD_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
        {field && <div style={{ fontSize: 12, color: NX.faint, marginTop: 4 }}>Switching this can leave existing values in the old kind's shape (e.g. a Select's saved option won't match a Text field) - check them after saving.</div>}
      </Field>
      {isFormula && (
        <div style={{ marginBottom: 14, display: 'flex', flexDirection: 'column' }}>
          <FormulaEditor formula={formula} onFormula={setFormula} format={formulaFormat} onFormat={setFormulaFormat}
            fieldNames={fctx.fieldNames} formulaFields={fctx.formulaFields} selfName={name.trim()}
            preview={formula.trim() && !formulaProblem && store
              ? previewRows({ draft: { id: field?.id || '__draft', name: name.trim(), type: 'formula', formula, formulaFormat, projectIds }, store, tasks: [], projectIds })
              : null} />
        </div>
      )}
      {OPTION_TYPES.includes(type) && (
        <div>
          <label style={fieldLabel}>Options</label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {options.map((o, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {codesOn && (
                  <input value={o.code || ''} onChange={(e) => typeCode(i, e.target.value)} inputMode="numeric"
                    placeholder="Entity #" aria-label={`Intacct entity number for ${o.label || `option ${i + 1}`}`}
                    style={{ ...inputStyle, width: 88, flex: 'none', fontVariantNumeric: 'tabular-nums' }} />
                )}
                <input value={o.label} onChange={(e) => setOpt(i, { label: e.target.value })} placeholder={`Option ${i + 1}`} style={{ ...inputStyle, flex: 1 }} />
                {/* Colors are what make a select readable at a glance in the list
                    view - the same reason Asana colors its option chips. */}
                <div style={{ display: 'flex', gap: 3 }}>
                  {FIELD_OPTION_COLORS.slice(0, 6).map((c) => (
                    <button key={c} type="button" title={c} onClick={() => setOpt(i, { color: c })}
                      style={{ width: 18, height: 18, borderRadius: 5, background: c, cursor: 'pointer',
                               border: o.color === c ? `2px solid ${NX.ink}` : '2px solid transparent' }} />
                  ))}
                </div>
                <IconButton icon={X} title="Remove Option" onClick={() => setOptions((prev) => prev.filter((_, idx) => idx !== i))} />
              </div>
            ))}
          </div>
          <button style={{ ...btn('outline'), marginTop: 8 }}
            onClick={() => setOptions((prev) => [...prev, { label: '', color: FIELD_OPTION_COLORS[prev.length % FIELD_OPTION_COLORS.length] }])}>
            <Plus size={14} />Add Option
          </button>
          {type === 'select' && (
            <>
              <button type="button" style={{ ...btn('ghost'), marginTop: 8, marginLeft: 6 }} onClick={addByNumber}>
                <Plus size={14} />Add by Entity Number
              </button>
              <button type="button" style={{ ...btn('ghost'), marginTop: 8, marginLeft: 6 }} disabled={matching} onClick={matchIntacct}>
                {matching ? 'Reading Intacct...' : 'Match to Intacct Entities'}
              </button>
            </>
          )}
          {type === 'select' && codesOn && !matchNote && (
            <div style={{ fontSize: 12, marginTop: 6, color: NX.dim }}>Type an entity number on a row with no name and the name fills in from Intacct.</div>
          )}
          {matchNote && <div role="status" style={{ fontSize: 12, marginTop: 6, color: matchNote.warn ? NX.redInk : NX.dim }}>{matchNote.text}</div>}
        </div>
      )}
      {(isFormula || appliesTo.includes('task')) && (
        <div style={{ marginTop: 16 }}>
          <label style={fieldLabel}>Projects</label>
          <div style={{ fontSize: 12, color: NX.faint, marginBottom: 6 }}>
            Pick none to use this field in every project.
          </div>
          <ChipMultiSelect value={projectIds} onChange={setProjectIds} options={projectPickerOptions(projects)}
            placeholder="Every project" searchPlaceholder="Search projects…" emptyText="No projects yet." />
          {/* A formula is worked out, so it is never required. */}
          {isFormula ? null : projectIds.length > 0 ? (
            <RequiredPerProject projectIds={projectIds} projects={projects}
              requiredIds={requiredProjectIds} onToggle={toggleRequiredIn}
              onAll={(on) => setRequiredProjectIds(on ? [...projectIds] : [])} />
          ) : (
            <div style={{ marginTop: 12 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, cursor: 'pointer' }}>
                <input type="checkbox" className="nx-check" checked={required} onChange={(e) => setRequired(e.target.checked)} style={{ width: 16, height: 16 }} />
                Required in every project
              </label>
              {!required && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 12, color: NX.faint, marginBottom: 6 }}>Or required only in these projects:</div>
                  <ChipMultiSelect value={requiredProjectIds} onChange={setRequiredProjectIds} options={projectPickerOptions(projects)}
                    placeholder="Not required" searchPlaceholder="Search projects…" emptyText="No projects yet." />
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {/* A field only on projects keeps its single switch. */}
      {!isFormula && !appliesTo.includes('task') && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14, fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" className="nx-check" checked={required} onChange={(e) => setRequired(e.target.checked)} style={{ width: 16, height: 16 }} />
          Required when creating a project
        </label>
      )}
    </Modal>
  );
}

// The picked projects as a table with a Required tick each (Neil, Oct 13
// 2026): ticked = no task can be created in that project without this field.
function RequiredPerProject({ projectIds, projects, requiredIds, onToggle, onAll }) {
  const nameOf = (id) => projects.find((p) => p.id === id)?.name || id;
  const rows = [...projectIds].sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'en', { sensitivity: 'base', numeric: true }));
  const allOn = rows.every((id) => requiredIds.includes(id));
  const cell = { padding: '8px 12px', fontSize: 13, borderTop: `1px solid ${NX.border2}` };
  return (
    <div style={{ marginTop: 12, border: `1px solid ${NX.border}`, borderRadius: 10, overflow: 'hidden' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr style={{ background: NX.surface2 }}>
            <th style={{ ...cell, borderTop: 'none', textAlign: 'left', fontSize: 12, fontWeight: 700, color: NX.dim }}>Project</th>
            <th style={{ ...cell, borderTop: 'none', width: 110, textAlign: 'center', fontSize: 12, fontWeight: 700, color: NX.dim }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }} title={allOn ? 'Not required in any' : 'Required in all'}>
                <input type="checkbox" className="nx-check" checked={allOn} onChange={(e) => onAll(e.target.checked)} aria-label="Required in every project listed" style={{ width: 15, height: 15 }} />
                Required
              </label>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((id) => (
            <tr key={id}>
              <td style={cell}>{nameOf(id)}</td>
              <td style={{ ...cell, textAlign: 'center' }}>
                <input type="checkbox" className="nx-check" checked={requiredIds.includes(id)} onChange={() => onToggle(id)}
                  aria-label={`Required in ${nameOf(id)}`} style={{ width: 16, height: 16, cursor: 'pointer' }} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ padding: '7px 12px', fontSize: 12, color: NX.faint, borderTop: `1px solid ${NX.border2}` }}>
        A task cannot be created in a ticked project until this field is filled in.
      </div>
    </div>
  );
}

// Every "which projects does this apply to?" control reads from here:
// alphabetical, archived left out (a rule that no longer applies to live work
// does not need scoping to a dead board).
function projectPickerOptions(projects) {
  return (projects || []).filter((p) => !p.archived).slice()
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }))
    .map((p) => ({ id: p.id, label: p.name }));
}

// ── 3. Custom statuses ────────────────────────────────────────────────────────
function StatusesTab({ store }) {
  const { customStatuses, createCustomStatus, updateCustomStatus, deleteCustomStatus, dedupeCustomStatuses, projects = [] } = store;
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);
  const [merging, setMerging] = useState(false);
  const [mergeNote, setMergeNote] = useState('');
  const projectName = (id) => projects.find((p) => p.id === id)?.name || '';

  // Same label on more than one row is the symptom the merge fixes. Computed so
  // the button only appears when there is something to do - an always-visible
  // maintenance action invites a click that rewrites task statuses for nothing.
  const dupeCount = (() => {
    const seen = new Map();
    for (const s of customStatuses) {
      const k = (s.label || '').trim().toLowerCase();
      seen.set(k, (seen.get(k) || 0) + 1);
    }
    return [...seen.values()].filter((n) => n > 1).reduce((a, n) => a + n - 1, 0);
  })();

  const merge = async () => {
    setMerging(true); setMergeNote('');
    try {
      const r = await dedupeCustomStatuses();
      setMergeNote(r.merged
        ? `Merged ${r.merged} duplicate status${r.merged === 1 ? '' : 'es'}`
          + (r.tasksRemapped ? `, moved ${r.tasksRemapped} task${r.tasksRemapped === 1 ? '' : 's'} onto the kept status.` : '.')
        : 'Nothing to merge.');
    } catch (e) {
      setMergeNote(e.message || 'Could not merge statuses.');
    } finally { setMerging(false); }
  };

  return (
    <div>
      <SectionHead
        title="Custom Statuses"
        hint="Additional workflow statuses beyond the four built-in ones. Scope a status to specific projects so it is not a board column in every one."
        action={(
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {dupeCount > 0 && (
              <button style={btn('outline')} onClick={merge} disabled={merging}
                title="Asana's Task Progress is usually a per-project field, so the same stage arrives once per project. This collapses them onto one status scoped to every project that used it.">
                {merging ? 'Merging…' : `Merge ${dupeCount} duplicate${dupeCount === 1 ? '' : 's'}`}
              </button>
            )}
            <button style={btn('primary')} onClick={() => setAdding(true)}><Plus size={15} />New Status</button>
          </div>
        )}
      />
      {mergeNote && (
        <div style={{ marginBottom: 12, fontSize: 13, color: NX.dim }}>{mergeNote}</div>
      )}
      {customStatuses.length === 0 ? (
        <EmptyState icon={Palette} title="No Custom Statuses" hint="Add a status to model your own workflow stages." />
      ) : customStatuses.map((s) => (
        <RowCard key={s.id}>
          <span style={{ width: 14, height: 14, borderRadius: '50%', background: s.color || NX.dim, flexShrink: 0, marginLeft: 6 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>{s.label}</div>
            <div style={{ fontSize: 12, color: NX.faint, marginTop: 3 }}>
              {(s.projectIds || []).length
                ? capList((s.projectIds || []).map(projectName).filter(Boolean))
                : 'Every project'}
            </div>
          </div>
          <IconButton icon={Pencil} title="Edit Status" onClick={() => setEditing(s)} />
          <IconButton icon={Trash2} title="Delete Status" danger onClick={() => dialog.confirm(`Delete status "${s.label}"?`, { title: 'Delete Status?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Delete', doneText: 'Deleted', onConfirm: () => deleteCustomStatus(s.id) })} />
        </RowCard>
      ))}
      {adding && <StatusModal projects={projects} onClose={() => setAdding(false)} onSave={async (d) => { await createCustomStatus(d); setAdding(false); }} />}
      {editing && <StatusModal projects={projects} status={editing} onClose={() => setEditing(null)}
        onSave={async (d) => { await updateCustomStatus(editing.id, d); setEditing(null); }} />}
    </div>
  );
}

function StatusModal({ projects = [], status = null, onClose, onSave }) {
  const [label, setLabel] = useState(status?.label || '');
  const [color, setColor] = useState(status?.color || SWATCHES[0]);
  const [projectIds, setProjectIds] = useState(status?.projectIds || []);
  const initial = useMemo(() => ({
    label: status?.label || '', color: status?.color || SWATCHES[0], projectIds: status?.projectIds || [],
  }), [status]);
  const dirty = label !== initial.label || color !== initial.color
    || JSON.stringify(projectIds) !== JSON.stringify(initial.projectIds);
  const { error, busy, run } = useSheetSave(onSave);
  const save = () => (label.trim() ? run({ label: label.trim(), color, project_ids: projectIds }) : undefined);

  return (
    <Modal title={status ? 'Edit Status' : 'New Status'} width={440} onClose={onClose} isDirty={dirty} onSave={label.trim() ? save : undefined} footer={
      <>
        <SaveError>{error}</SaveError>
        <button style={btn('ghost')} onClick={onClose}>Cancel</button>
        <button style={btn('primary')} disabled={busy} onClick={save}>{status ? 'Save Status' : 'Add Status'}</button>
      </>
    }>
      <Field label="Label"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Blocked" style={inputStyle} /></Field>
      <label style={fieldLabel}>Color</label>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {SWATCHES.map((c) => (
          <button key={c} type="button" onClick={() => setColor(c)} title={c} style={{
            width: 30, height: 30, borderRadius: '50%', background: c, cursor: 'pointer',
            border: color === c ? `3px solid ${NX.ink}` : `2px solid ${NX.border}`,
          }} />
        ))}
      </div>
      <div style={{ marginTop: 14 }}>
        <label style={fieldLabel}>Projects</label>
        <div style={{ fontSize: 12, color: NX.dim, marginBottom: 6 }}>
          Leave all unchecked to show this status on every board.
        </div>
        <ChipMultiSelect value={projectIds} onChange={setProjectIds} options={projectPickerOptions(projects)}
          placeholder="Every board" searchPlaceholder="Search projects…" emptyText="No projects yet." />
      </div>
    </Modal>
  );
}

// ── 4. Templates ──────────────────────────────────────────────────────────────
function TemplatesTab({ store }) {
  const { templates, createTemplate, deleteTemplate } = store;
  const [adding, setAdding] = useState(false);

  return (
    <div>
      <SectionHead
        title="Templates"
        hint="Reusable task blueprints - default fields plus a pre-built subtask list."
        action={<button style={btn('primary')} onClick={() => setAdding(true)}><Plus size={15} />New Template</button>}
      />
      {templates.length === 0 ? (
        <EmptyState icon={FileText} title="No Templates" hint="Create a template to spin up recurring work fast." />
      ) : templates.map((t) => (
        <RowCard key={t.id}>
          <span style={{ ...iconBadge, color: NX.purpleInk }}><FileText size={16} /></span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>{t.name}</div>
            {t.description && <div style={{ fontSize: 12, color: NX.dim, marginTop: 1 }}>{t.description}</div>}
          </div>
          <span style={chip(NX.dim, NX.border2)}>{(t.subtaskTitles || []).length} subtasks</span>
          <IconButton icon={Trash2} title="Delete Template" danger onClick={() => dialog.confirm(`Delete template "${t.name}"?`, { title: 'Delete Template?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Delete', doneText: 'Deleted', onConfirm: () => deleteTemplate(t.id) })} />
        </RowCard>
      ))}
      {adding && <TemplateModal onClose={() => setAdding(false)} onSave={async (d) => { await createTemplate(d); setAdding(false); }} />}
    </div>
  );
}

function TemplateModal({ onClose, onSave }) {
  const { statusOrder, statusMeta } = useTasks();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState('');
  const [status, setStatus] = useState('');
  const [subtasks, setSubtasks] = useState(['']);
  const { error, busy, run } = useSheetSave(onSave);

  const setSub = (i, v) => setSubtasks((prev) => prev.map((s, idx) => (idx === i ? v : s)));
  const save = () => {
    if (!name.trim()) return;
    const patch = {};
    if (priority) patch.priority = priority;
    if (status) patch.status = status;
    run({
      name: name.trim(),
      description: description.trim(),
      patch,
      subtaskTitles: subtasks.map((s) => s.trim()).filter(Boolean),
    });
  };

  return (
    <Modal title="New Template" onClose={onClose} footer={
      <>
        <SaveError>{error}</SaveError>
        <button style={btn('ghost')} onClick={onClose}>Cancel</button>
        <button style={btn('primary')} disabled={busy} onClick={save}>Add Template</button>
      </>
    }>
      <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. New hire onboarding" style={inputStyle} /></Field>
      <Field label="Description"><input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" style={inputStyle} /></Field>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Default priority">
          <select value={priority} onChange={(e) => setPriority(e.target.value)} style={selectStyle}>
            <option value="">No default</option>
            {PRIORITY_KEYS.map((p) => <option key={p} value={p}>{PRIORITY_META[p].label}</option>)}
          </select>
        </Field>
        <Field label="Default status">
          <select value={status} onChange={(e) => setStatus(e.target.value)} style={selectStyle}>
            <option value="">No default</option>
            {statusOrder.map((s) => <option key={s} value={s}>{statusMeta[s]?.label || s}</option>)}
          </select>
        </Field>
      </div>
      <label style={fieldLabel}>Subtasks</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {subtasks.map((s, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input value={s} onChange={(e) => setSub(i, e.target.value)} placeholder={`Subtask ${i + 1}`} style={{ ...inputStyle, flex: 1 }} />
            <IconButton icon={X} title="Remove Subtask" onClick={() => setSubtasks((prev) => prev.filter((_, idx) => idx !== i))} />
          </div>
        ))}
      </div>
      <button style={{ ...btn('outline'), marginTop: 8 }} onClick={() => setSubtasks((prev) => [...prev, ''])}><Plus size={14} />Add Subtask</button>
    </Modal>
  );
}

// ── 5. Intake forms ───────────────────────────────────────────────────────────
// Parked, not deleted - same treatment as AsanaImportTab above, and for the same
// reason: the tab came off the strip, the feature did not. Store actions and
// backend endpoints are untouched, so restoring it is uncommenting one line in
// SUBTABS.
const INTAKE_FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select'];

// eslint-disable-next-line no-unused-vars
function IntakeTab({ store }) {
  const { intakeForms, projects, projectName, createIntakeForm, deleteIntakeForm } = store;
  const [adding, setAdding] = useState(false);

  return (
    <div>
      <SectionHead
        title="Intake Forms"
        hint="Public request forms that funnel new work into a target project."
        action={<button style={btn('primary')} onClick={() => setAdding(true)}><Plus size={15} />New Form</button>}
      />
      {intakeForms.length === 0 ? (
        <EmptyState icon={Inbox} title="No Intake Forms" hint="Create a form to collect structured requests." />
      ) : intakeForms.map((f) => (
        <RowCard key={f.id}>
          <span style={{ ...iconBadge, color: NX.teal }}><Inbox size={16} /></span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>{f.title}</div>
            <div style={{ fontSize: 12, color: NX.dim, marginTop: 1 }}>
              {(f.fields || []).length} fields
              {f.targetProjectId ? ` → ${projectName(f.targetProjectId) || 'project'}` : ' · no target project'}
            </div>
          </div>
          <IconButton icon={Trash2} title="Delete Form" danger onClick={() => dialog.confirm(`Delete form "${f.title}"?`, { title: 'Delete Form?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Delete', doneText: 'Deleted', onConfirm: () => deleteIntakeForm(f.id) })} />
        </RowCard>
      ))}
      {adding && <IntakeModal projects={projects} onClose={() => setAdding(false)} onSave={async (d) => { await createIntakeForm(d); setAdding(false); }} />}
    </div>
  );
}

function IntakeModal({ projects, onClose, onSave }) {
  const [title, setTitle] = useState('');
  const [targetProjectId, setTargetProjectId] = useState('');
  const [fields, setFields] = useState([{ label: '', type: 'text' }]);

  const setField = (i, patch) => setFields((prev) => prev.map((f, idx) => (idx === i ? { ...f, ...patch } : f)));
  const save = () => {
    if (!title.trim()) return;
    onSave({
      title: title.trim(),
      targetProjectId,
      fields: fields.map((f) => ({ label: f.label.trim(), type: f.type })).filter((f) => f.label),
    });
  };

  return (
    <Modal title="New Intake Form" onClose={onClose} footer={
      <>
        <button style={btn('ghost')} onClick={onClose}>Cancel</button>
        <button style={btn('primary')} onClick={save}>Add Form</button>
      </>
    }>
      <Field label="Title"><input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. IT support request" style={inputStyle} /></Field>
      <Field label="Target project">
        {/* Intake forms file NEW tasks, so archived projects are not offered. */}
        <SearchSelect value={targetProjectId} placeholder="No target project" searchPlaceholder="Search projects…"
          emptyText="No projects yet." onPick={setTargetProjectId}
          buttonStyle={{ ...selectStyle, cursor: 'pointer', justifyContent: 'space-between' }}
          options={[{ id: '', label: 'No target project' },
                    ...(projects || []).filter((p) => !p.archived).slice()
                      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }))
                      .map((p) => ({ id: p.id, label: p.name }))]} />
      </Field>
      <label style={fieldLabel}>Fields</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {fields.map((f, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input value={f.label} onChange={(e) => setField(i, { label: e.target.value })} placeholder={`Field ${i + 1}`} style={{ ...inputStyle, flex: 1 }} />
            <select value={f.type} onChange={(e) => setField(i, { type: e.target.value })} style={{ ...selectStyle, width: 130 }}>
              {INTAKE_FIELD_TYPES.map((t) => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1)}</option>)}
            </select>
            <IconButton icon={X} title="Remove Field" onClick={() => setFields((prev) => prev.filter((_, idx) => idx !== i))} />
          </div>
        ))}
      </div>
      <button style={{ ...btn('outline'), marginTop: 8 }} onClick={() => setFields((prev) => [...prev, { label: '', type: 'text' }])}><Plus size={14} />Add Field</button>
    </Modal>
  );
}

// ── 5.5 Deleted Tasks (Trash, Aug 27) ────────────────────────────────────────
// What the bin can hold. Tasks were soft-deletable already; projects,
// portfolios and teams joined them in Sept 2026 so that deleting a container
// stops being irreversible.
const KIND_LABEL = { task: 'Task', project: 'Project', portfolio: 'Portfolio', team: 'Team',
  template: 'Template', task_template: 'Task Template' };
const KIND_ICON = { task: CheckCircle2, project: FolderKanban, portfolio: Briefcase, team: Users,
  template: LayoutTemplate, task_template: FileText };
const KIND_COLOR = { task: NX.blue, project: NX.green, portfolio: NX.purple, team: NX.amber,
  template: NX.teal, task_template: NX.teal };

// Trash. Exported because it is now TWO surfaces, not one: Manage shows the
// whole workspace's, and My Tasks > Deleted shows a person their own. The
// difference is enforced SERVER-side (GET /tasks/deleted scopes a non-manager
// to their own deletions), so this component does not branch on role at all -
// it renders whatever it is handed, and `scope` only changes the wording.
export function DeletedTasksTab({ store, scope = 'all' }) {
  const { nameOf } = store;
  const [rows, setRows] = useState(null);   // null = loading
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [err, setErr] = useState('');
  const [picked, setPicked] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  const load = () => {
    setFailed(false);
    api.getRecycleBin(scope === 'mine' ? 'mine' : undefined)
      .then((r) => setRows(Array.isArray(r) ? r : []))
      .catch(() => setFailed(true));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [scope]);

  // Whole days left before trash_purge_loop removes it for good - floors to 0
  // rather than going negative once the sweep is running a little behind.
  const daysLeft = (purgeAt) => {
    if (!purgeAt) return null;
    return Math.max(0, Math.ceil((new Date(purgeAt).getTime() - Date.now()) / 86400000));
  };

  const drop = (ids) => {
    const gone = new Set(ids);
    setRows((rs) => rs.filter((r) => !gone.has(r.id)));
    setPicked((prev) => { const n = new Set(prev); ids.forEach((i) => n.delete(i)); return n; });
  };

  const restore = async (t) => {
    setBusyId(t.id); setErr('');
    try {
      await api.restoreRecycleItem(t.kind, t.id);
      drop([t.id]);
      // A restored project brings its tasks back with it, and a restored
      // portfolio changes what every rollup counts - reload the module rather
      // than patch one row out of a list.
      store.refresh?.();
    } catch (e) {
      setErr(e.message || `Could not restore that ${t.kind || 'item'}.`);
    } finally {
      setBusyId('');
    }
  };

  // Delete Forever is a hold (Neil, Oct 30 2026). One item holds on its own
  // row; a project that took tasks into the bin with it is many records, so
  // it asks in a dialog that names them and holds there, longer. Either way
  // a refusal throws and the button rewinds with the reason.
  const majorPurge = (t) => t.kind === 'project' && !!t.detail;
  const purgeNow = async (t) => {
    setBusyId(t.id); setErr('');
    try {
      await api.purgeRecycleItem(t.kind, t.id);
    } catch (e) {
      throw new Error(e.message || `Could not delete that ${t.kind || 'item'}.`, { cause: e });
    } finally {
      setBusyId('');
    }
  };
  // Naming what else goes with it: purging a project takes its tasks, and
  // that is not recoverable.
  const purgeProject = (t) => dialog.confirm(
    `The project "${t.name}" is deleted for good, and its ${t.detail} go too.\n\nThis cannot be undone.`,
    { title: 'Delete Project Forever?', hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Delete Forever', doneText: 'Deleted',
      onConfirm: async () => { await purgeNow(t); drop([t.id]); } });

  // Batch. Sequential, not Promise.all: a purge cascades subtasks server-side,
  // and firing forty of those at once at rows that reference each other is how
  // half of them end up failing on a race. A trash list is short enough that
  // the wait costs nothing. Whatever succeeded before an error still leaves the
  // list, so a partial run does not lie about what is left.
  const runBatch = async (action) => {
    const ids = [...picked];
    if (!ids.length) return;
    const done = [];
    const run = async () => {
      setBulkBusy(true); setErr('');
      const now = [];
      try {
        for (const id of ids) {
          if (done.includes(id)) continue;     // a second hold after a refusal skips what already went
          const row = rows.find((r) => r.id === id);
          if (!row) continue;
          if (action === 'purge') await api.purgeRecycleItem(row.kind, id);
          else await api.restoreRecycleItem(row.kind, id);
          done.push(id); now.push(id);
        }
        if (action !== 'purge') store.refresh?.();
      } catch (e) {
        const msg = e.message || 'Some of those could not be updated.';
        if (action === 'purge') throw new Error(msg, { cause: e });
        setErr(msg);
      } finally {
        drop(now);
        setBulkBusy(false);
      }
    };
    if (action !== 'purge') { await run(); return; }
    // Bulk Delete Forever is a major action (Neil, Oct 30 2026): the dialog
    // says what goes, and its confirm is a hold that waits for the whole run.
    const n = ids.length;
    const projects = rows.filter((r) => ids.includes(r.id) && majorPurge(r));
    const tasksToo = !projects.length ? ''
      : projects.length === 1 ? ` The project "${projects[0].name}" is one of them - its ${projects[0].detail} go too.`
        : ` ${projects.length} of them are projects and take the tasks binned with them.`;
    await dialog.confirm(
      `${n} item${n === 1 ? '' : 's'} in the Recycle Bin ${n === 1 ? 'is' : 'are'} deleted for good.${tasksToo}\n\nThis cannot be undone.`,
      { title: `Delete ${n} Item${n === 1 ? '' : 's'} Forever?`, hold: true, holdMs: HOLD_MAJOR_MS,
        confirmText: 'Delete Forever', doneText: 'Deleted', onConfirm: run });
  };

  const toggle = (id) => setPicked((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allPicked = !!rows?.length && rows.every((r) => picked.has(r.id));
  const somePicked = !allPicked && !!rows?.some((r) => picked.has(r.id));
  const mine = scope === 'mine';

  return (
    <div>
      <SectionHead title="Recycle Bin"
        hint={mine
          ? 'Tasks you deleted, and tasks you were assigned that someone else deleted. They stay here for 90 days - restore one, or remove it for good.'
          : 'Everything deleted across the workspace. Items stay here for 90 days and can be restored - after that they are removed for good.'} />
      {err && <div style={{ marginBottom: 12, fontSize: 13, color: NX.redInk }}>{err}</div>}
      {failed || !rows?.length ? (
        <AsyncSection error={failed} loading={rows === null} skeleton={<LoadingState />} isEmpty
          errorMessage="The Recycle Bin could not be loaded." retryLabel="Try Again" onRetry={() => { setRows(null); load(); }}
          emptyContent={<EmptyState icon={Trash2} title="Recycle Bin Is Empty"
            hint={mine
              ? 'Tasks you delete - and tasks assigned to you that someone else deletes - show up here for 90 days before they are gone for good.'
              : 'Tasks people delete show up here for 90 days before they are gone for good.'} />} />
      ) : (
        <div style={{ ...card, padding: 6 }}>
          {/* Select-all and the batch actions, in one row above the list. The
              actions appear only with a selection - a permanently-visible
              "Delete Forever" above a trash list is an accident waiting. */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 11, padding: '7px 10px', borderBottom: `1px solid ${NX.border2}` }}>
            <input type="checkbox" className="nx-check" checked={allPicked}
              ref={(el) => { if (el) el.indeterminate = somePicked; }}
              onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map((r) => r.id)))}
              title="Select all" style={{ cursor: 'pointer' }} />
            <span style={{ fontSize: 13, color: NX.dim, flex: 1 }}>
              {picked.size ? `${picked.size} selected` : `${rows.length} item${rows.length === 1 ? '' : 's'} in the Recycle Bin`}
            </span>
            {picked.size > 0 && (
              <>
                <button disabled={bulkBusy} onClick={() => runBatch('restore')} style={{ ...btn('outline'), padding: '4px 10px', fontSize: 12 }}>
                  <RotateCcw size={13} />Restore
                </button>
                <button disabled={bulkBusy} onClick={() => runBatch('purge')} style={{ ...btn('outline'), padding: '4px 10px', fontSize: 12, color: NX.redInk, borderColor: NX.red }}>
                  <Trash2 size={13} />Delete Forever
                </button>
              </>
            )}
          </div>
          {rows.map((t, i) => {
            const left = daysLeft(t.purgeAt);
            const busy = busyId === t.id || bulkBusy;
            const on = picked.has(t.id);
            return (
              <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 11, padding: '9px 10px', borderRadius: 8, opacity: busy ? 0.6 : 1, background: on ? `${NX.primary}12` : i % 2 === 1 ? NX.zebra : 'transparent' }}>
                <input type="checkbox" className="nx-check" checked={on} onChange={() => toggle(t.id)} style={{ cursor: 'pointer', flexShrink: 0 }} />
                {/* The icon says WHAT it is, not that it is deleted - everything
                    in this list is deleted, so a row of identical bins tells
                    you nothing. */}
                <span style={{ ...iconBadge, color: KIND_COLOR[t.kind] || NX.dim }} title={KIND_LABEL[t.kind] || 'Item'}>
                  {(() => { const I = KIND_ICON[t.kind] || Trash2; return <I size={14} />; })()}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.name}
                    <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, letterSpacing: '.04em', textTransform: 'uppercase', color: KIND_COLOR[t.kind] || NX.faint }}>
                      {KIND_LABEL[t.kind] || ''}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: NX.faint, marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.detail ? `${t.detail} - ` : ''}
                    Deleted by {t.deletedBy ? nameOf(t.deletedBy) : 'someone'} - {fmtDateTime(t.deletedAt)}
                  </div>
                </div>
                <span style={{ fontSize: 12, fontWeight: 600, color: left !== null && left <= 7 ? NX.redInk : NX.faint, whiteSpace: 'nowrap', flexShrink: 0 }}>
                  {left === null ? '' : left === 0 ? 'Purges today' : `${left}d left`}
                </span>
                <IconButton icon={RotateCcw} title="Restore" onClick={() => restore(t)} />
                {majorPurge(t)
                  ? <IconButton icon={Trash2} title="Delete Forever" danger onClick={() => purgeProject(t)} />
                  : <HoldButton size="sm" label="Delete Forever" doneLabel="Deleted" disabled={bulkBusy} ariaLabel={`Delete ${t.name} forever`}
                      fallbackMessage={`Permanently delete the ${KIND_LABEL[t.kind] || 'item'} "${t.name}"? This cannot be undone.`}
                      onConfirm={() => purgeNow(t)} onDone={() => drop([t.id])} />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── 6. Activity log ───────────────────────────────────────────────────────────
const ACTIVITY_ICON = {
  created: Plus, updated: Pencil, completed: CheckCircle2, deleted: Trash2,
  restored: RotateCcw, purged: Trash2,
  status_changed: ArrowRightLeft, priority_changed: Flag, assignee_changed: User,
  due: Calendar, commented: MessageSquare, automation: Zap, field_changed: Pencil, bulk_changed: Pencil,
};

function ActivityTab({ store }) {
  const { nameOf } = store;
  const [rows, setRows] = useState(null); // null = loading
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let alive = true;
    api.getGlobalTaskActivity()
      .then((r) => { if (alive) setRows(Array.isArray(r) ? r : []); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [again]);

  // A save's per-field history rows (Oct 22 2026) read as one line here, and
  // one person's bulk edit across many tasks as one expandable line.
  const sorted = useMemo(() => {
    const fields = store.customFields || [];
    const byTime = [...(rows || [])].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return foldBulkChanges(groupFieldChanges(byTime, fields), fields);
  }, [rows, store.customFields]);
  const [openBulk, setOpenBulk] = useState(() => new Set());
  const toggleBulk = (id) => setOpenBulk((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return (
    <div>
      <SectionHead title="Activity Log" hint="A running history of everything that happened across tasks and projects." />
      {!sorted.length ? (
        <AsyncSection error={failed} loading={rows === null} skeleton={<LoadingState label="Loading activity…" />} isEmpty
          errorMessage="The activity log could not be loaded." retryLabel="Try Again" onRetry={() => { setFailed(false); setAgain((n) => n + 1); }}
          emptyContent={<EmptyState icon={ActivityIcon} title="No Activity Yet" hint="Actions across the workspace will show up here." />} />
      ) : (
        <div style={{ ...card, padding: 6 }}>
          {sorted.map((e) => {
            const Icon = e.entityKind === 'project' ? FileText : (ACTIVITY_ICON[e.type] || Circle);
            const actor = e.actorId ? nameOf(e.actorId) : 'Someone';
            const when = fmtDateTime(e.at);
            return (
              <div key={e.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 11, padding: '9px 10px', borderRadius: 8 }}>
                {e.actorId
                  ? <Avatar email={e.actorId} name={actor} size={28} />
                  : <span style={{ ...iconBadge, width: 28, height: 28, color: NX.dim }}><Icon size={14} /></span>}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, color: NX.ink }}>
                    {/* entityCode is still recorded on the row, just not shown -
                        task numbers are hidden everywhere in this module now.
                        The line below carries entityTitle, which identifies the
                        task to a human better than a code did anyway. */}
                    <span style={{ fontWeight: 700 }}>{actor}</span> {e.detail || humanize(e.type)}
                  </div>
                  {e.entityTitle && <div style={{ fontSize: 12, color: NX.faint, marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.entityTitle}</div>}
                  {e.type === 'bulk_changed' && (
                    <>
                      <button type="button" onClick={() => toggleBulk(e.id)} aria-expanded={openBulk.has(e.id)}
                        style={{ ...btn('ghost'), padding: '2px 0', fontSize: 12, marginTop: 2 }}>
                        {openBulk.has(e.id) ? 'Hide Tasks' : 'Show Tasks'}
                      </button>
                      {openBulk.has(e.id) && (
                        <ul style={{ margin: '4px 0 0', padding: '0 0 0 16px', maxHeight: 200, overflowY: 'auto', fontSize: 12, color: NX.dim }}>
                          {e.tasks.map((x) => <li key={x.entityId}>{x.entityTitle || 'Untitled task'}</li>)}
                        </ul>
                      )}
                    </>
                  )}
                </div>
                <span style={{ fontSize: 12, color: NX.faint, whiteSpace: 'nowrap' }}>{when}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── 7. Reporting ──────────────────────────────────────────────────────────────
function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function downloadCSV(filename, headers, rows) {
  const lines = [headers, ...rows].map((r) => r.map(csvEscape).join(','));
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Five rows tall, then it scrolls (Neil, Sept 8). "Tasks by Project" is one row
// per project - ~90 of them in the real workspace - so the card grew to the
// height of the longest chart and the two beside it sat in a column of empty
// space, with the KPI tiles pushed off the top of the screen. Capped, all three
// cards are the same height whatever they contain.
//
// The cap is computed, not a magic pixel number: row height and gap are the same
// constants the rows are laid out with, so restyling a row cannot silently make
// this show four and a half of them.
// Rows are given this height EXPLICITLY rather than left to their content, so
// "five visible" is arithmetic rather than a guess about the label's line box -
// otherwise a font change quietly turns it into four and a half.
const BAR_ROW_H = 18;
const BAR_ROW_GAP = 9;
const BAR_VISIBLE = 5;
const barsMaxHeight = BAR_VISIBLE * BAR_ROW_H + (BAR_VISIBLE - 1) * BAR_ROW_GAP;

function BarRows({ data }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  if (!data.some((d) => d.value > 0)) return <div style={{ fontSize: 13, color: NX.faint, padding: '6px 0' }}>No matching tasks.</div>;
  const rows = data.filter((d) => d.value > 0);
  const scrolls = rows.length > BAR_VISIBLE;
  return (
    <div className={scrolls ? 'nx-scroll' : undefined}
      style={{
        display: 'flex', flexDirection: 'column', gap: BAR_ROW_GAP,
        // Only constrained when it needs to be - a 3-row chart with a fixed
        // 5-row box would carry two rows of dead space under it.
        ...(scrolls ? { maxHeight: barsMaxHeight, overflowY: 'auto', paddingRight: 6 } : {}),
      }}>
      {rows.map((d) => (
        <div key={d.label} style={{ display: 'flex', alignItems: 'center', gap: 10, height: BAR_ROW_H, flexShrink: 0 }}>
          <span style={{ width: 120, fontSize: 13, color: NX.dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 0 }}>{d.label}</span>
          <span style={{ flex: 1, height: 10, borderRadius: 999, background: NX.border2, overflow: 'hidden' }}>
            <span style={{ display: 'block', height: '100%', width: `${(d.value / max) * 100}%`, background: d.color || NX.blue, borderRadius: 999 }} />
          </span>
          <span style={{ width: 34, textAlign: 'right', fontSize: 13, fontWeight: 700, color: NX.ink, flexShrink: 0 }}>{d.value}</span>
        </div>
      ))}
    </div>
  );
}

function ReportCard({ title, children }) {
  return (
    <div style={{ ...card, padding: 16 }}>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 12 }}>{title}</div>
      {children}
    </div>
  );
}

// Excel export lives here rather than in the list toolbar: it exports the whole
// workspace (scoped server-side to what the caller can already see), and the
// filters below narrow that set - they never widen it. The sheet is one row per
// task, with collaborators (followers) collapsed into a single cell so it still
// pivots cleanly in Excel.

// Every filter is a multi-select that stays COLLAPSED until opened: four
// always-expanded checkbox lists turned this modal into a column of nested
// scrollbars. The panel is portaled (AnchoredMenu) so the modal's scrolling
// body can't clip it - picks keep the menu open, since choosing several is
// the whole point.
function MultiSelectDropdown({ label, options, value, onChange, placeholder, searchable = false, emptyHint }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  const [panelW, setPanelW] = useState(0);

  const toggle = (key) => onChange(value.includes(key) ? value.filter((v) => v !== key) : [...value, key]);
  const filtered = q ? options.filter((o) => o.label.toLowerCase().includes(q.toLowerCase())) : options;
  // Name the first two picks, then count the rest - a filter is read at a
  // glance, and spelling out eight project names is not a glance.
  const chosen = options.filter((o) => value.includes(o.key));
  const summary = chosen.length === 0
    ? placeholder
    : chosen.slice(0, 2).map((o) => o.label).join(', ') + (chosen.length > 2 ? ` +${chosen.length - 2}` : '');

  return (
    <div style={{ marginBottom: 14 }}>
      <label style={fieldLabel}>{label}</label>
      <div>
        <button ref={ref} type="button" onClick={() => { setPanelW(ref.current?.offsetWidth || 0); setOpen((o) => !o); }}
          style={{ ...btn('outline'), width: '100%', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: chosen.length ? NX.ink : NX.faint }}>
            {summary}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            {chosen.length > 0 && (
              <span role="button" tabIndex={0} title="Clear"
                onClick={(e) => { e.stopPropagation(); onChange([]); }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); onChange([]); } }}
                style={{ display: 'inline-flex', cursor: 'pointer', color: NX.faint }}>
                <X size={13} />
              </span>
            )}
            <ChevronDown size={15} style={{ color: NX.faint }} />
          </span>
        </button>
        <AnchoredMenu anchorRef={ref} open={open} onClose={() => setOpen(false)} role="listbox" aria-multiselectable="true" style={{
          width: panelW || undefined, background: NX.surface,
          border: `1px solid ${NX.border}`, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)',
        }}>
          <div className="nx-scroll" style={{ maxHeight: 260, overflowY: 'auto' }}>
            {searchable && (
              <input className="nx-inline-edit" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${label.toLowerCase()}…`}
                style={{ width: '100%', border: 'none', borderBottom: `1px solid ${NX.border}`, padding: '9px 12px', fontSize: 13, fontFamily: FONT, boxSizing: 'border-box', color: NX.ink }} />
            )}
            {filtered.map((o) => {
              const on = value.includes(o.key);
              return (
                <div key={o.key} onClick={() => toggle(o.key)}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink, background: on ? NX.hover : 'transparent' }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.label}</span>
                  {on && <Check size={14} style={{ color: NX.blueInk, flexShrink: 0 }} />}
                </div>
              );
            })}
            {filtered.length === 0 && (
              <div style={{ padding: '10px 12px', fontSize: 13, color: NX.faint }}>
                {q ? `Nothing matches “${q}”.` : (emptyHint || 'Nothing to pick yet.')}
              </div>
            )}
          </div>
        </AnchoredMenu>
      </div>
    </div>
  );
}

function ExportExcelModal({ store, onClose }) {
  const { tasks, projects, nameOf, statusOrder, statusMeta } = store;
  const [projectIds, setProjectIds] = useState([]);
  const [statuses, setStatuses] = useState([]);
  const [priorities, setPriorities] = useState([]);
  const [assignees, setAssignees] = useState([]);
  const [dueFrom, setDueFrom] = useState('');
  const [dueTo, setDueTo] = useState('');
  const [includeCompleted, setIncludeCompleted] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const projectOptions = useMemo(
    () => [...(projects || [])].filter((p) => !p.archived)
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
      .map((p) => ({ key: p.id, label: p.name })),
    [projects],
  );
  const statusOptions = useMemo(
    () => (statusOrder || STATUS_KEYS).map((k) => ({ key: k, label: statusMeta?.[k]?.label || k })),
    [statusOrder, statusMeta],
  );
  const priorityOptions = useMemo(
    () => PRIORITY_KEYS.map((k) => ({ key: k, label: PRIORITY_META[k].label })),
    [],
  );
  // Assignees come from the tasks already in the store, so the picker only ever
  // offers people who actually hold a task in this workspace.
  const assigneeOptions = useMemo(() => {
    const seen = new Map();
    (tasks || []).forEach((t) => { if (t.assigneeId && !seen.has(t.assigneeId)) seen.set(t.assigneeId, nameOf(t.assigneeId) || t.assigneeId); });
    return [...seen.entries()]
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
      .map(([email, name]) => ({ key: email, label: name }));
  }, [tasks, nameOf]);

  const download = async () => {
    setBusy(true);
    setErr('');
    try {
      const { blob, filename } = await api.exportTasksExcel({
        project_id: projectIds.join(','),
        status: statuses.join(','),
        priority: priorities.join(','),
        assignee: assignees.join(','),
        due_from: dueFrom,
        due_to: dueTo,
        include_completed: includeCompleted,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || 'tasks.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onClose();
    } catch (e) {
      setErr(e?.message || 'Export failed - please try again.');
      setBusy(false);
    }
  };

  return (
    <Modal title="Export Tasks to Excel" width={560} onClose={onClose} footer={
      <>
        <button style={btn('ghost')} onClick={onClose}>Cancel</button>
        <button style={{ ...btn('primary'), opacity: busy ? 0.6 : 1, pointerEvents: busy ? 'none' : 'auto' }} onClick={download}>
          <Download size={15} />{busy ? 'Preparing…' : 'Download'}
        </button>
      </>
    }>
      <div style={{ fontSize: 13, color: NX.dim, marginBottom: 16, lineHeight: 1.5 }}>
        One row per task with project, assignee, collaborators, dates, priority and status.
        Pick none in a filter to include everything, or pick several to match any of them.
      </div>

      <MultiSelectDropdown label="Project" options={projectOptions} value={projectIds} onChange={setProjectIds}
        placeholder="All projects" searchable emptyHint="No projects yet." />

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <MultiSelectDropdown label="Status" options={statusOptions} value={statuses} onChange={setStatuses}
          placeholder="All statuses" />
        <MultiSelectDropdown label="Priority" options={priorityOptions} value={priorities} onChange={setPriorities}
          placeholder="All priorities" />
      </div>

      <MultiSelectDropdown label="Assignee" options={assigneeOptions} value={assignees} onChange={setAssignees}
        placeholder="Anyone" searchable emptyHint="Nobody is assigned a task yet." />

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Due From"><DateField value={dueFrom} onChange={(v) => setDueFrom(v || '')} placeholder="Any date" title="Due From" style={{ ...inputStyle, cursor: 'pointer' }} /></Field>
        <Field label="Due To"><DateField value={dueTo} onChange={(v) => setDueTo(v || '')} placeholder="Any date" title="Due To" style={{ ...inputStyle, cursor: 'pointer' }} /></Field>
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: NX.ink, cursor: 'pointer' }}>
        <input type="checkbox" className="nx-check" checked={includeCompleted} onChange={(e) => setIncludeCompleted(e.target.checked)} />
        Include completed tasks
      </label>

      {err && <div style={{ marginTop: 14, fontSize: 13, color: NX.redInk }}>{err}</div>}
    </Modal>
  );
}

export function ReportingTab({ store }) {
  const { tasks, projects, nameOf, projectName } = store;
  const [exporting, setExporting] = useState(false);
  const list = useMemo(() => topLevel(tasks), [tasks]);
  const stats = useMemo(() => taskStats(list), [list]);

  const byStatus = store.statusOrder.map((s) => ({ label: store.statusMeta[s]?.label || s, value: list.filter((t) => t.status === s).length, color: store.statusMeta[s]?.color })).filter((d) => d.value > 0);
  const byPriority = PRIORITY_KEYS.map((p) => ({ label: PRIORITY_META[p].label, value: list.filter((t) => t.priority === p).length, color: PRIORITY_META[p].color }));
  const byProject = (projects || []).map((p) => ({ label: p.name, value: list.filter((t) => t.projectId === p.id).length, color: colorForKey(p.id) }));

  const exportCsv = () => {
    const headers = ['Title', 'Status', 'Priority', 'Assignee', 'Project', 'Due'];
    const rows = list.map((t) => [
      t.title || '',
      store.statusMeta[t.status]?.label || t.status || '',
      PRIORITY_META[t.priority]?.label || t.priority || '',
      t.assigneeId ? nameOf(t.assigneeId) : 'Unassigned',
      t.projectId ? (projectName(t.projectId) || '-') : '-',
      t.dueOn ? fmtDate(t.dueOn) : '',
    ]);
    downloadCSV(`task-report-${todayISO()}.csv`, headers, rows);
  };

  const kpis = [
    { label: 'Completion Rate', value: `${stats.pct}%`, color: NX.green },
    { label: 'In Progress', value: stats.inProgress, color: NX.blue },
    { label: 'Overdue', value: stats.overdue, color: NX.red },
    { label: 'Total Tasks', value: stats.total, color: NX.primary },
  ];

  return (
    <div>
      <SectionHead
        title="Reporting"
        hint="Workspace-wide rollups across projects, teams and status."
        action={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button style={btn('ghost')} onClick={exportCsv}><Download size={15} />Export CSV</button>
            <button style={btn('primary')} onClick={() => setExporting(true)}><Download size={15} />Export Excel</button>
          </div>
        }
      />
      {exporting && <ExportExcelModal store={store} onClose={() => setExporting(false)} />}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 16 }}>
        {kpis.map((k) => (
          <div key={k.label} style={{ ...card, padding: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: NX.dim }}>{k.label}</div>
            <div style={{ fontSize: 32, fontWeight: 800, marginTop: 8, color: k.color, lineHeight: 1 }}>{k.value}</div>
          </div>
        ))}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(300px, 100%), 1fr))', gap: 12 }}>
        <ReportCard title="Tasks by Status"><BarRows data={byStatus} /></ReportCard>
        <ReportCard title="Tasks by Priority"><BarRows data={byPriority} /></ReportCard>
        <ReportCard title="Tasks by Project"><BarRows data={byProject} /></ReportCard>
      </div>
    </div>
  );
}
