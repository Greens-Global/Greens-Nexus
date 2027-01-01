// Goals, made simple (Neil, Oct 29 2026). A goal is a title, a target and a
// due date - measured BY one of the person's Nexus numbers (it updates by
// itself) or kept by hand. The status is worked out on the server from
// progress against the time gone (backend/performance.computed_status); an
// employee's own goal is Proposed until their manager approves it. At most
// five open goals each. The server decides who may see and change what.
import { useEffect, useMemo, useState } from 'react';
import { confirmDiscard, hasDirtyDialog } from '../lib/dialogGuard';
import { EditLine, RowButtons } from './EditLine';
import { Target, Plus, Archive, Award, Pencil, ArrowUpRight, Check, Sparkles } from 'lucide-react';
import { api } from '../api';
import { Modal, DateField, PersonSelect, PersonMultiSelect, usePeople } from '../tasks/components';
import { LoadingState, ErrorBanner } from '../components/AsyncState';
import { formatDate, formatDateTime, toDateInputValue } from '../lib/datetime';
import ProgressTrack, { clampProgress, dueTrackState } from '../ui/ProgressTrack';
import { goalTeams } from './teamTree';
import { KpiPicker, SitePick, sitesOf, useKpiOptions } from './Kpis';
import { GOAL_STATUS, LEVEL_LABEL, MEASURES, measureText, LBL, muted, TAP } from './lib';

// Performance's progress bar is the one progress track (live accent,
// 11/02/2026): orange while it moves, green once done, red when it is late.
// A goal's server status (backend/performance.computed_status - the same one
// its label shows) decides, so the bar and the label never disagree: Done is
// green, Behind / Off Track red, anything else orange. Only a bar with no
// status (a review cycle's acknowledgements) falls back to the counts, the
// `overdue` flag and the due date.
const GOAL_STATES = { done: 'done', behind: 'overdue', off_track: 'overdue', on_track: 'live', at_risk: 'live', no_data: 'live' };
export function goalTrackState({ value = 0, status, dueOn, overdue = false, today = toDateInputValue(new Date()) } = {}) {
  if (status && GOAL_STATES[status]) return GOAL_STATES[status];
  if (clampProgress((Number(value) || 0) / 100) >= 1) return 'done';
  if (overdue) return 'overdue';
  return dueTrackState(0, dueOn, today);
}

export function ProgressBar({ value = 0, label, status, dueOn, overdue = false }) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  return (
    <ProgressTrack value={v / 100} state={goalTrackState({ value: v, status, dueOn, overdue })}
      label={label || 'Progress'} valueText={`${Math.round(v)}%`} style={{ minWidth: 60 }} />
  );
}

// A goal's status is a word in its color - never a pill (Neil, 12/28/2026,
// round 3 of the People pass: "Okay" to words over hairlines here and in
// Workday). The color is mixed toward the ink so it reads on the page.
export function GoalStatus({ status, size = 'sm' }) {
  const m = GOAL_STATUS[status] || { label: status || '-', color: '#64748b' };
  return <span className="nx-perf-word" data-goal-status={status} style={{ '--c': m.color, fontSize: size === 'md' ? 14 : 13 }}>{m.label}</span>;
}

// One goal on one line (Oct 29 2026): what and whose on the left, the
// progress in a column of its own so the bars line up down the list, the
// status on the right. Rows sit in one hairline list (GoalList), not a box
// each; phones put the bar on a line of its own (style.css .nx-perf-goal).
export function GoalRow({ goal: g, onOpen, onApprove, showOwner = false }) {
  return (
    <div className="nx-perf-row" role="listitem" style={{ minWidth: 0 }}>
      <button type="button" className="nx-perf-goal" onClick={() => onOpen?.(g)}>
        <span style={{ minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.title}</span>
          <span style={{ display: 'block', ...muted, fontSize: 12, marginTop: 2 }}>
            {[g.level !== 'personal' ? (g.level === 'department' ? `${g.department} Department` : 'Company Goal') : '',
              showOwner || g.level !== 'personal' ? g.ownerName : '',
              g.dueOn ? `Due ${formatDate(g.dueOn)}` : ''].filter(Boolean).join(' · ')}
          </span>
          {g.measuredByNexus && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
              <Sparkles size={12} /> Measured by Nexus: {g.metricLabel}
            </span>
          )}
        </span>
        <span className="nx-perf-prog">
          <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
            overflow: 'hidden', textOverflow: 'ellipsis', marginBottom: 5 }}>{measureText(g)}</span>
          <ProgressBar value={g.progress} status={g.status} dueOn={g.dueOn} label={`${g.title} progress`} />
        </span>
        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap', justifyContent: 'flex-end', fontSize: 13 }}>
          {g.proposed && <span style={{ color: 'var(--muted)' }}>Proposed -</span>}
          <GoalStatus status={g.status} />
        </span>
      </button>
      {g.canApprove && onApprove && (
        <div style={{ padding: '0 6px 12px' }}>
          <button type="button" className="primary-btn" onClick={() => onApprove(g)} style={{ ...TAP, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Check size={14} /> Approve
          </button>
        </div>
      )}
    </div>
  );
}

export function GoalList({ goals, onOpen, onApprove, showOwner = false, empty = 'No goals yet.' }) {
  if (!goals?.length) return <div style={{ ...muted, padding: '6px 2px' }}>{empty}</div>;
  return (
    <div className="nx-perf-list" role="list">
      {goals.map(g => <GoalRow key={g.id} goal={g} onOpen={onOpen} onApprove={onApprove} showOwner={showOwner} />)}
    </div>
  );
}

const field = { display: 'grid', gap: 5, minWidth: 0 };
const BY_HAND = '';

// Which kinds of goal this person may set (the server checks the same:
// backend/performance.check_create).
function levelsFor(ctx) {
  const out = [{ key: 'personal', label: 'Personal' }];
  if (ctx?.isHr || ctx?.hasTeam) out.push({ key: 'department', label: 'Department' });
  if (ctx?.isHr) out.push({ key: 'company', label: 'Company' });
  return out;
}

// `defaults.owners` = [emails] preselects who it is for (a manager's team).
export function GoalFormModal({ ctx, goal = null, defaults = {}, parents = [], people: reach = null, onClose, onSaved, toastErr }) {
  const editing = !!goal;
  const [sites, setSites] = useState(goal?.kpiSite ? { [goal.ownerEmail]: goal.kpiSite } : {});
  const people = usePeople();
  // From My Team: who it is for comes first, one person or many, and only
  // people the viewer may set a goal for.
  const pick = !!reach && !editing;
  const teams = useMemo(() => (pick ? goalTeams(reach, ctx?.email) : null), [pick, reach, ctx]);
  const metrics = ctx?.metrics || [];
  const [f, setF] = useState(() => ({
    title: goal?.title || defaults.title || '', description: goal?.description || '',
    level: goal?.level || defaults.level || 'personal',
    owners: goal ? [goal.ownerEmail] : (defaults.owners || [defaults.ownerEmail || ctx?.email].filter(Boolean)),
    ownerEmail: goal?.ownerEmail || defaults.ownerEmail || ctx?.email || '',
    companyId: goal?.companyId || defaults.companyId || ctx?.hrCompanies?.[0]?.id || ctx?.company || '',
    department: goal?.department || defaults.department || ctx?.department || '',
    metricKey: goal ? (goal.metricKey || BY_HAND) : (defaults.metricKey ?? BY_HAND),
    measure: goal?.measure || 'percent', targetValue: goal?.targetValue ?? '',
    unit: goal?.unit || '', dueOn: goal?.dueOn || '', parentId: goal?.parentId || '',
  }));
  const [more, setMore] = useState(!!(goal?.parentId || goal?.description));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k) => (v) => setF(p => ({ ...p, [k]: v }));
  const levels = levelsFor(ctx);
  const personal = f.level === 'personal';
  // A Nexus number measures a PERSONAL goal only - a company or department
  // goal is read by everyone in it and would publish its owner's numbers.
  // The KPIs that can measure it for who it is for, with where they stand today
  // (Kpis.jsx); a server that does not answer leaves the plain list.
  const opts = useKpiOptions(f.owners.length ? f.owners : [ctx?.email].filter(Boolean), personal, Object.values(sites).length === 1 ? Object.values(sites)[0] : '');
  const kpis = personal && opts?.kpis?.length ? opts.kpis : null;
  const metric = personal ? (kpis || metrics).find(m => m.key === f.metricKey) : undefined;
  const siteKpi = String(f.metricKey || '').startsWith('site:');
  // Who it is for: yourself, or - for a manager - one or several direct reports.
  const forChoices = useMemo(() => {
    const me = { email: ctx?.email, name: `${ctx?.name || ctx?.email} (Me)` };
    return [me, ...(ctx?.reports || []).map(r => ({ email: r.email, name: r.name }))].filter(p => p.email);
  }, [ctx]);
  const ownerChoices = useMemo(() => (ctx?.isHr ? people : forChoices), [ctx, people, forChoices]);
  const parentChoices = parents.filter(p => p.id !== goal?.id && !p.archived);
  const needsTarget = !!metric || f.measure === 'number';
  // Anything changed since it opened - a KPI, a person or a date as much as words.
  const [opened] = useState(() => JSON.stringify([f, sites]));
  const dirty = JSON.stringify([f, sites]) !== opened;
  const forMe = !pick && (!f.owners.length || (f.owners.length === 1 && f.owners[0] === ctx?.email));

  async function save() {
    if (!f.title.trim()) { setErr('Give the goal a title.'); return; }
    if (needsTarget && (f.targetValue === '' || f.targetValue === null)) { setErr('Set the target.'); return; }
    if (personal && !editing && !f.owners.length) { setErr('Pick who it is for.'); return; }
    setBusy(true); setErr('');
    const body = {
      title: f.title.trim(), description: f.description, due_on: f.dueOn || '', parent_id: f.parentId || '',
      metric_key: personal ? (f.metricKey || '') : '',
      ...(siteKpi && kpis ? (editing ? { kpi_site: sitesOf(opts, sites)[goal.ownerEmail] || '' } : { kpi_sites: sitesOf(opts, sites) }) : {}),
      ...(metric ? { target_value: Number(f.targetValue) } : {
        measure: f.measure, unit: f.unit, target_value: f.measure === 'number' ? Number(f.targetValue) : undefined, start_value: 0,
      }),
    };
    try {
      let out;
      if (editing) out = await api.perfGoalUpdate(goal.id, body);
      else if (personal && f.owners.length > 1) out = await api.perfGoalCreate({ ...body, level: 'personal', owner_emails: f.owners });
      else out = await api.perfGoalCreate({ ...body, level: f.level, owner_email: personal ? f.owners[0] : f.ownerEmail, company_id: f.companyId, department: f.department });
      onSaved?.(out);
    } catch (e) {
      setErr(e?.message || 'Could not save the goal.');
      toastErr?.(e?.message || 'Could not save the goal.');
    } finally { setBusy(false); }
  }

  const toggleOwner = (email) => setF(p => ({ ...p, owners: p.owners.includes(email) ? p.owners.filter(x => x !== email) : [...p.owners, email] }));

  return (
    <Modal title={editing ? 'Edit Goal' : 'Add Goal'} onClose={onClose} isDirty={dirty && !busy} onSave={save} saveText={editing ? 'Save Changes' : 'Add Goal'}
      footer={<>
        <button type="button" className="secondary-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="primary-btn" onClick={save} disabled={busy}>{busy ? 'Saving…' : editing ? 'Save' : 'Add Goal'}</button>
      </>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: 1, minHeight: 0 }}>
        {err && <ErrorBanner message={err} />}
        {pick && personal && (
          <div style={field}>
            <span style={LBL}>For</span>
            <PersonMultiSelect value={f.owners} onChange={set('owners')} people={reach} teams={teams} placeholder="Pick one person, several, or a whole team" addTitle="Add someone" />
            {f.owners.length > 1 && <span style={{ ...muted, fontSize: 12 }}>{f.owners.length} people - each gets their own copy to track.</span>}
          </div>
        )}
        <label style={field}>
          <span style={LBL}>Goal</span>
          <input className="form-input" value={f.title} onChange={e => set('title')(e.target.value)} placeholder={forMe ? 'What do you want to achieve?' : 'What should they achieve?'}
            autoFocus={!pick || f.owners.length > 0} style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
        </label>
        {kpis && (
          <div style={field}>
            <span style={{ ...LBL, marginBottom: 4 }}>Measured By</span>
            <KpiPicker kpis={kpis} value={f.metricKey} onChange={set('metricKey')} lead={f.owners.length < 2} noneLabel="Not a KPI" noneHint={forMe ? 'You update the progress yourself' : 'They update the progress by hand'} />
            {siteKpi && <div style={{ marginTop: 10 }}><SitePick opts={opts} sites={sites} onChange={setSites} /></div>}
          </div>
        )}
        <div className="nx-kpi-target" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
          {!kpis && <label style={field}>
            <span style={LBL}>Measured By</span>
            <select className="form-input" value={personal ? f.metricKey : BY_HAND} onChange={e => set('metricKey')(e.target.value)} style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }}>
              <option value={BY_HAND}>{pick ? 'Updated by Hand' : "I'll Update It"}</option>
              {personal && (
                <optgroup label="Nexus Numbers (Update By Themselves)">
                  {metrics.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
                </optgroup>
              )}
            </select>
          </label>}
          {!metric && (
            <label style={field}>
              <span style={LBL}>Kept As</span>
              <select className="form-input" value={f.measure} onChange={e => set('measure')(e.target.value)} style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }}>
                {MEASURES.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
              </select>
            </label>
          )}
          {needsTarget && (
            <label style={field}>
              <span style={LBL}>{metric?.good === 'low' ? 'Target (At Most)' : 'Target'}{metric?.unit ? ` (${metric.unit})` : ''}</span>
              <input className="form-input" type="number" inputMode="decimal" value={f.targetValue} onChange={e => set('targetValue')(e.target.value)}
                placeholder={metric?.now ? `Now ${metric.now}` : metric?.unit === '%' ? '95' : '40'} style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
            </label>
          )}
          <div style={field}>
            <span style={LBL}>Due Date</span>
            <span className="form-input" style={{ display: 'flex', alignItems: 'center' }}>
              <DateField value={f.dueOn} onChange={set('dueOn')} placeholder="6 months from now" style={{ width: '100%' }} />
            </span>
          </div>
        </div>
        {metric && <div style={{ ...muted, fontSize: 12, marginTop: -6 }}>{metric.description ? `${metric.description}. ` : ''}Nexus keeps the number - no check-ins needed.</div>}
        {!editing && levels.length > 1 && (
          <label style={{ ...field, maxWidth: 260 }}>
            <span style={LBL}>Type</span>
            <select className="form-input" value={f.level} onChange={e => set('level')(e.target.value)} style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }}>
              {levels.map(l => <option key={l.key} value={l.key}>{l.label}</option>)}
            </select>
          </label>
        )}
        {!editing && !pick && personal && forChoices.length > 1 && !ctx?.isHr && (
          <div style={field}>
            <span style={LBL}>For</span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {forChoices.map(p => (
                <label key={p.email} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, padding: '6px 10px', minHeight: 36,
                  border: '1px solid var(--line)', borderRadius: 999, cursor: 'pointer', background: f.owners.includes(p.email) ? 'var(--wk-brand-tint)' : 'transparent' }}>
                  <input type="checkbox" checked={f.owners.includes(p.email)} onChange={() => toggleOwner(p.email)} /> {p.name}
                </label>
              ))}
            </div>
          </div>
        )}
        {!editing && !pick && (ctx?.isHr && personal) && (
          <div style={{ ...field, maxWidth: 320 }}>
            <span style={LBL}>For</span>
            <PersonSelect value={f.owners[0] || ''} onChange={v => set('owners')(v ? [v] : [])} people={ownerChoices} allowNone={false} ariaLabel="For" />
          </div>
        )}
        {f.level === 'company' && !editing && (ctx?.hrCompanies || []).length > 1 && (
          <label style={{ ...field, maxWidth: 320 }}>
            <span style={LBL}>Company</span>
            <select className="form-input" value={f.companyId} onChange={e => set('companyId')(e.target.value)}>
              {(ctx?.hrCompanies || []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
        {f.level === 'department' && !editing && (
          <label style={{ ...field, maxWidth: 320 }}>
            <span style={LBL}>Department</span>
            <input className="form-input" value={f.department} disabled={!ctx?.isHr} onChange={e => set('department')(e.target.value)} />
          </label>
        )}
        {!more ? (
          <button type="button" className="secondary-btn" onClick={() => setMore(true)} style={{ alignSelf: 'flex-start' }}>{parentChoices.length ? 'Say Why It Matters or Link It to a Bigger Goal' : 'Say Why It Matters'}</button>
        ) : (<>
          {parentChoices.length > 0 && (
            <label style={{ ...field, maxWidth: 420 }}>
              <span style={LBL}>Supports</span>
              <select className="form-input" value={f.parentId} onChange={e => set('parentId')(e.target.value)}>
                <option value="">Nothing - a goal of its own</option>
                {parentChoices.map(p => <option key={p.id} value={p.id}>{p.title} ({LEVEL_LABEL[p.level]})</option>)}
              </select>
            </label>
          )}
          <label style={{ ...field, flex: 1 }} className="nx-fill">
            <span style={LBL}>Why It Matters</span>
            <textarea className="form-input" value={f.description} onChange={e => set('description')(e.target.value)}
              placeholder={forMe ? 'What does done look like?' : 'They see this under the goal. What will it make better?'} style={{ fontFamily: 'inherit', fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
          </label>
        </>)}
      </div>
    </Modal>
  );
}

function CheckinForm({ goal, onSaved, toastErr }) {
  const [value, setValue] = useState(goal.measure === 'done' ? (Number(goal.currentValue) >= 1 ? 1 : 0) : goal.currentValue ?? 0);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const blank = value === '';          // a note alone: the goal stays where it stands, never at 0
  async function save() {
    setBusy(true);
    try {
      const out = await api.perfGoalCheckin(goal.id, { ...(blank ? {} : { value: Number(value) }), note });
      setNote('');
      onSaved?.(out);
    } catch (e) { toastErr?.(e?.message || 'Could not save the update.'); }
    finally { setBusy(false); }
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 14, border: '1px solid var(--line)', borderRadius: 12, flex: '1 0 auto' }}>
      <div style={{ fontSize: 13, fontWeight: 700 }}>Update Progress</div>
      {goal.measure === 'done' ? (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14, minHeight: 44 }}>
          <input type="checkbox" checked={Number(value) >= 1} onChange={e => setValue(e.target.checked ? 1 : 0)} /> Done
        </label>
      ) : (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, flexWrap: 'wrap' }}>
          <span style={LBL}>{goal.measure === 'percent' ? 'Percent Done' : `Now${goal.unit ? ` (${goal.unit})` : ''}`}</span>
          <input className="form-input" type="number" inputMode="decimal" value={value} min={goal.measure === 'percent' ? 0 : undefined}
            max={goal.measure === 'percent' ? 100 : undefined} onChange={e => setValue(e.target.value)} style={{ width: 120, fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
        </label>
      )}
      <label className="nx-fill" style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: 1 }}>
        <span style={LBL}>Note (Optional)</span>
        <textarea className="form-input" value={note} onChange={e => setNote(e.target.value)} placeholder="What moved, what is in the way?" style={{ fontFamily: 'inherit', fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
      </label>
      <div><button type="button" className="primary-btn" onClick={save} disabled={busy || (blank && !note.trim())} style={TAP}>{busy ? 'Saving…' : 'Save Update'}</button></div>
    </div>
  );
}

// A progress update corrected by whoever wrote it. The number only on the
// newest one: that is where the goal stands.
function CheckinEdit({ goal, item, onSave, onClose }) {
  const [value, setValue] = useState(item.value ?? '');
  const [note, setNote] = useState(item.note || '');
  const number = item.newest && !goal.measuredByNexus;
  return (
    <EditLine label="Edit Update" disabled={number && value === ''} onClose={onClose}
      onSave={() => onSave({ note, ...(number ? { value: Number(value) } : {}) })}>
      {number && (goal.measure === 'done' ? (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14, minHeight: 36 }}>
          <input type="checkbox" checked={Number(value) >= 1} onChange={e => setValue(e.target.checked ? 1 : 0)} /> Done
        </label>
      ) : (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, flexWrap: 'wrap' }}>
          <span style={LBL}>{goal.measure === 'percent' ? 'Percent Done' : `Number${goal.unit ? ` (${goal.unit})` : ''}`}</span>
          <input className="form-input" type="number" inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} style={{ width: 120, fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
        </label>
      ))}
      <textarea className="form-input" rows={3} value={note} onChange={e => setNote(e.target.value)} aria-label="Note" placeholder="What moved, what is in the way?" style={{ fontFamily: 'inherit', fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
    </EditLine>
  );
}

export function GoalDetailModal({ goalId, ctx, parents = [], onClose, onChanged, onThank, toastOk, toastErr }) {
  const [g, setG] = useState(null);
  const [err, setErr] = useState('');
  const [editing, setEditing] = useState(false);
  const [fix, setFix] = useState('');              // the update being corrected
  // The edit form takes this sheet's place, a typed progress note with it.
  const startEdit = () => { if (hasDirtyDialog()) confirmDiscard().then((ok) => { if (ok) setEditing(true); }); else setEditing(true); };
  useEffect(() => {
    let live = true;
    api.perfGoal(goalId).then(r => { if (live) setG(r); }).catch(e => { if (live) setErr(e?.message || 'Could not load the goal.'); });
    return () => { live = false; };
  }, [goalId]);
  const changed = (out) => { setG(out); onChanged?.(out); };
  async function archive() {
    try {
      const out = await api.perfGoalArchive(g.id, g.archived);
      toastOk?.(g.archived ? 'Goal restored.' : 'Goal archived - it stays in the history.');
      onChanged?.(out);
      onClose?.();
    } catch (e) { toastErr?.(e?.message || 'Could not archive the goal.'); }
  }
  async function approve() {
    try {
      const out = await api.perfGoalApprove(g.id);
      api.perfGoal(g.id).then(changed).catch(() => changed(out));
      toastOk?.('Goal approved.');
    } catch (e) { toastErr?.(e?.message || 'Could not approve the goal.'); }
  }
  // I'm In: the person says yes to a goal somebody set with them.
  async function accept() {
    try { const out = await api.perfGoalAccept(g.id); api.perfGoal(g.id).then(changed).catch(() => changed(out)); toastOk?.('You\'re in.'); }
    catch (e) { toastErr?.(e?.message || 'Could not save that.'); }
  }
  const mine = !!g && g.ownerEmail === ctx?.email;
  if (editing && g) {
    return <GoalFormModal ctx={ctx} goal={g} parents={parents} onClose={() => setEditing(false)} toastErr={toastErr}
      onSaved={() => { setEditing(false); api.perfGoal(g.id).then(changed).catch(() => {}); toastOk?.('Goal saved.'); }} />;
  }
  return (
    <Modal title={g ? g.title : 'Goal'} onClose={onClose}
      footer={g?.canEdit || g?.canRestore || g?.canApprove ? <>
        {(g.canEdit || g.canRestore) && (
          <button type="button" className="secondary-btn" onClick={archive} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Archive size={14} /> {g.archived ? 'Restore' : 'Archive'}
          </button>
        )}
        {g.canEdit && !g.archived && <button type="button" className="secondary-btn" onClick={startEdit} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Pencil size={14} /> Edit</button>}
        {g.canApprove && <button type="button" className="primary-btn" onClick={approve} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Check size={14} /> Approve</button>}
        <button type="button" className={g.canApprove ? 'secondary-btn' : 'primary-btn'} onClick={onClose}>Done</button>
      </> : <button type="button" className="primary-btn" onClick={onClose}>Done</button>}>
      {err ? <ErrorBanner message={err} /> : !g ? <LoadingState size="section" label="Loading the goal" /> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: '1 0 auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <GoalStatus status={g.status} size="md" />
            {g.proposed && <span style={{ fontSize: 14, color: 'var(--muted)' }}>Proposed -</span>}
            <span style={muted}>{[g.level !== 'personal' ? `${LEVEL_LABEL[g.level]} Goal` : '', g.ownerName, g.dueOn ? `Due ${formatDate(g.dueOn)}` : ''].filter(Boolean).join(' · ')}</span>
          </div>
          {g.proposed && <div style={muted}>{g.canApprove ? 'Proposed - approve it so it counts as agreed.' : 'Proposed - waiting for your manager to approve it.'}</div>}
          {g.canAnswer && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13 }}>{g.askedByName} set this with you{g.talkAt ? ', and you are talking it over' : ''}.</span>
              <button type="button" className="primary-btn" onClick={accept} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Check size={14} /> I&apos;m In</button>
            </div>
          )}
          {!mine && g.asked && <div style={muted}>{g.talkAt ? `${g.ownerName} would like to talk this over${g.talkNote ? `: "${g.talkNote}"` : '.'}` : `Waiting for ${g.ownerName} to say I'm In.`}</div>}
          {g.acceptedAt && <div style={muted}>{mine ? 'You' : g.ownerName} said I&apos;m In on {formatDateTime(g.acceptedAt)}.</div>}
          {g.reachedAt && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 14, fontWeight: 600 }}>
              <span>Reached {formatDate(g.reachedAt)}{g.early ? `, ${g.early}` : ''}.{g.reachedNote ? ` ${g.reachedNote}` : ''}</span>
              {!mine && onThank && <button type="button" className="secondary-btn" onClick={() => onThank(g)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Award size={14} /> Give {g.ownerName.split(' ')[0]} Kudos</button>}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ flex: 1 }}><ProgressBar value={g.progress} status={g.status} dueOn={g.dueOn} label={`${g.title} progress`} /></span>
            <span style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{measureText(g)}</span>
          </div>
          {g.measuredByNexus && (
            <div style={{ ...muted, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Sparkles size={13} /> Measured by {g.metricLabel}{g.kpiFrom ? ` (${g.kpiFrom})` : ''}, {formatDate(g.periodStart)} to {formatDate(g.periodEnd)}. It updates by itself.
            </div>
          )}
          {g.description && <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{g.description}</div>}
          {g.parentTitle && <div style={muted}><ArrowUpRight size={13} style={{ verticalAlign: -2 }} /> Supports {g.parentTitle}</div>}
          {g.children?.length > 0 && (
            <div>
              <div style={{ ...LBL, marginBottom: 6 }}>Goals That Support This One</div>
              <div style={{ display: 'grid', gap: 6 }}>
                {g.children.map(k => (
                  <div key={k.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13 }}>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{k.title} <span style={muted}>· {k.ownerName}</span></span>
                    <span style={{ width: 90 }}><ProgressBar value={k.progress} status={k.status} dueOn={k.dueOn} label={`${k.title} progress`} /></span>
                    <GoalStatus status={k.status} />
                  </div>
                ))}
              </div>
            </div>
          )}
          {g.canCheckIn && <CheckinForm key={g.lastCheckinAt} goal={g} onSaved={(out) => { changed(out); toastOk?.('Progress saved.'); }} toastErr={toastErr} />}
          {!g.measuredByNexus && (
            <div>
              <div style={{ ...LBL, marginBottom: 6 }}>Updates</div>
              {!g.checkins?.length ? <div style={muted}>No updates yet.</div> : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {g.checkins.map(c => c.id === fix ? (
                    <div key={c.id} style={{ borderTop: '1px solid var(--line)', padding: '8px 0 0' }}>
                      <CheckinEdit goal={g} item={c} onClose={() => setFix('')} onSave={async (data) => {
                        try { changed(await api.perfCheckinUpdate(g.id, c.id, data)); toastOk?.('Update changed.'); }
                        catch (e) { toastErr?.(e?.message || 'Could not change the update.'); throw e; }
                      }} />
                    </div>
                  ) : (
                    <div key={c.id} style={{ borderTop: '1px solid var(--line)', padding: '8px 0 0' }}>
                      <div style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          {formatDateTime(c.at)} · {c.byName}{c.value !== null && c.value !== undefined ? ` · ${measureText({ ...g, currentValue: c.value })}` : ''}
                          {c.editedAt && <span title={`Edited ${formatDateTime(c.editedAt)}`}> · edited</span>}
                        </span>
                        {c.mine && !g.archived && <RowButtons what={`the update of ${formatDate(c.at)}`} onEdit={() => setFix(c.id)} />}
                      </div>
                      {c.note && <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', marginTop: 2 }}>{c.note}</div>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

export function AddGoalButton({ onClick, label = 'Add Goal', disabled = false, title }) {
  return (
    <button type="button" className="secondary-btn" onClick={onClick} disabled={disabled} title={title}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto', minHeight: 36 }}>
      <Plus size={14} /> {label}
    </button>
  );
}

export const GoalIcon = Target;
