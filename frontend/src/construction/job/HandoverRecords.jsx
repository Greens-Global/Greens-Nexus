// What the job hands over, and what it tracks on the way (Neil, 11/03/2026,
// plan phase 3; Round Two, 11/05/2026): warranties, permits and inspections,
// as-built and O&M documents - one list and one Add form, shown whole on the
// Closeout tab and as permits and inspections only on the Permits And
// Inspections tab. An inspection carries the day it is scheduled for (the
// superintendent is belled the day before) and its result (Failed bells the
// managers); a permit the day it expires. Close Out writes each record to the
// property in Asset Management; one already there is that module's row.
import { lazy, Suspense, useRef, useState } from 'react';
import { Plus, Building2, Pencil } from 'lucide-react';
import { api } from '../../api';
import { StatusLabel } from '../StateWord';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { DateField } from '../../tasks/components';
import { formatDate } from '../../lib/datetime';
import { CARD, TONE } from '../ui';
import { clientId } from '../lib/job';
import { openTaskAnywhere } from '../../tasks/openTask';
import { numberKey } from '../../asset/lib/permits.js';
import LoadingButton from '../../ui/LoadingButton';
import SearchPicker from '../SearchPicker';
import FileAttach from './FileAttach';

const TaskCreate = lazy(() => import('../../tasks/TaskCreate'));
const PreventiveScheduleSheet = lazy(() => import('../../asset/components/maintenance/PreventiveScheduleSheet.jsx'));

export const KIND_LABEL = { warranty: 'Warranty', permit: 'Permit', inspection: 'Inspection', document: 'Document' };
export const RESULT = { passed: ['Passed', TONE.green], failed: ['Failed', TONE.red], partial: ['Partial', TONE.yellow], pending: ['Pending', TONE.slate] };
const DOC_CATS = [['as_built', 'As-Built'], ['om_manual', 'O&M Manual'], ['certificate', 'Certificate of Occupancy'], ['other', 'Other']];
const quiet = { fontSize: 13, color: 'var(--text-secondary)' };

// A job's permits are the property's permit list (Round Two item 6,
// 12/04/2026, backend/construction_permits.py): one quiet line says it is
// there, or why it is not yet.
function permitListText(r) {
  const m = r?.written?.permitList;
  if (!m) return '';
  if (m.error) return m.error;
  return r.kind === 'inspection' ? "In the property's Inspections" : "On the property's permit list";
}
function permitListLine(r) {
  const text = permitListText(r);
  if (!text) return null;
  const bad = !!r.written.permitList.error;
  return <div data-permit-list={bad ? 'waiting' : 'on'} style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{text}</div>;
}

// Waiting on us (Round Two, Tasks - 12/04/2026): a failed inspection, or a
// permit that failed or partly passed, offers Make a Task - New Task's one
// door, in the job's own schedule - and the task it made stays on the row
// (POST /closeout/records/{id}/follow-task). Offered, never made by itself.
const esc = (t) => String(t || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function followDefaults(r, project, taskProjectId) {
  const what = r.title || r.number || KIND_LABEL[r.kind];
  const title = r.kind === 'inspection' ? `Schedule the Re-Inspection: ${what}` : `Clear the Permit: ${what}`;
  const result = (RESULT[r.result] || ['Failed'])[0];
  const lines = [`${KIND_LABEL[r.kind]} ${what}${r.ahj ? ` (${r.ahj})` : ''} came back ${result} on the job ${project.name || ''}.`.replace(' .', '.')];
  if (r.notes) lines.push(r.notes);
  return { title, description: lines.map((l) => `<p>${esc(l)}</p>`).join(''), projectId: taskProjectId };
}
export function FollowUp({ r, project, taskProjectId, canAdd, reload }) {
  const [making, setMaking] = useState(null);
  const [error, setError] = useState('');
  const t = r.followTask;
  if (!r.waitingOnUs && !t) return null;
  if (t) {
    return (
      <div data-follow-task={t.id} style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        Task: <button type="button" onClick={() => openTaskAnywhere(t.id)} className="link-btn"
          style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>{t.title || 'Open'}</button>
        {t.completed ? <span style={{ color: 'hsl(var(--color-green))' }}> - Done</span> : null}
      </div>
    );
  }
  if (!canAdd || !taskProjectId) return null;
  const made = (task) => {
    if (!task?.id) return;
    api.linkCloseoutFollowTask(r.id, task.id).then(reload).catch((e) => setError(e.message || 'The task was made but not kept on this row.'));
  };
  return (
    <div style={{ fontSize: 13 }}>
      <button type="button" data-make-task={r.id} onClick={() => setMaking(followDefaults(r, project, taskProjectId))}
        style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>
        {r.kind === 'inspection' ? 'Make a Task to Schedule the Re-Inspection' : 'Make a Task'}
      </button>
      {error && <div role="alert" style={{ color: 'hsl(var(--color-red))' }}>{error}</div>}
      {making && (
        <Suspense fallback={null}>
          <TaskCreate defaults={making} lockedProjectId={taskProjectId} onCreated={made} onClose={() => setMaking(null)} />
        </Suspense>
      )}
    </div>
  );
}

// Upkeep that repeats (Round Two, Tickets - 12/04/2026): a warranty or an
// as-built / O&M document offers Start a Preventive Schedule - the property's
// own schedule form in Asset Management, for whoever keeps its maintenance
// (data.canSchedule). Its occurrences file tickets through the same daily
// scan as every schedule; the one made stays on the row. Never made by itself.
const SCHEDULE_DOCS = ['as_built', 'om_manual'];
function scheduleSeed(r, project) {
  const what = r.title || KIND_LABEL[r.kind];
  const lines = [`From the ${project.name || 'job'} closeout.`];
  if (r.kind === 'warranty') lines.push([r.vendor && `Warranty by ${r.vendor}`, r.endOn && `until ${formatDate(r.endOn, r.endOn)}`].filter(Boolean).join(' ') || 'Under warranty.');
  return { kind: 'calendar', subject: `${what} Service`, description: lines.join(' '), checklist: [''] };
}
function ScheduleOffer({ r, project, property, canSchedule, reload }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const s = r.schedule;
  if (s) {
    return (
      <div data-record-schedule={s.id} style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        Preventive schedule: {s.subject || 'Service'}{s.active ? (s.label ? ` - ${s.label}` : '') : <span style={{ color: 'hsl(var(--color-red))' }}> - Stopped</span>}
      </div>
    );
  }
  const fits = r.kind === 'warranty' || (r.kind === 'document' && SCHEDULE_DOCS.includes(r.category));
  if (!fits || !canSchedule || !property) return null;
  const saved = (res) => {
    setOpen(false);
    if (!res?.serviceId) return;
    api.linkCloseoutSchedule(r.id, res.serviceId).then(reload).catch((e) => setError(e.message || 'The schedule was made but not kept on this row.'));
  };
  return (
    <div style={{ fontSize: 13 }}>
      <button type="button" data-start-schedule={r.id} onClick={() => setOpen(true)}
        style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>
        Start a Preventive Schedule
      </button>
      {error && <div role="alert" style={{ color: 'hsl(var(--color-red))' }}>{error}</div>}
      {open && (
        <Suspense fallback={null}>
          <PreventiveScheduleSheet propertyId={property.id} seed={scheduleSeed(r, project)} onClose={() => setOpen(false)} onSaved={saved} />
        </Suspense>
      )}
    </div>
  );
}

// The form's fields as a saved record holds them (camelCase from the GET).
const FIELDS = { title: 'title', vendor: 'vendor', start_on: 'startOn', end_on: 'endOn', serial: 'serial', item_id: 'itemId',
  number: 'number', ahj: 'ahj', date_on: 'dateOn', due_on: 'dueOn', result: 'result', category: 'category', notes: 'notes',
  // The record's own file (12/29/2026): the permit, the warranty, the as-built set. The server always
  // kept it and hands it to Asset Management at Close Out; no screen sent one.
  doc_url: 'docUrl', doc_name: 'docName' };
const FILE_LABEL = { warranty: 'Warranty Document', permit: 'The Permit', inspection: 'Inspection Report', document: 'The Document' };

// The equipment a warranty covers, picked from Items (it was a box for the
// item's id, which nobody knows). The catalogue is read the first time the
// picker is touched, never just because the form is open.
function ItemPick({ value, name, onChange }) {
  const [items, setItems] = useState(null);
  const asked = useRef(false);
  const load = () => {
    if (asked.current) return;
    asked.current = true;
    Promise.resolve().then(() => api.getItems()).then((r) => {
      const list = Array.isArray(r) ? r : (r?.items || []);
      setItems(list.map((i) => ({ id: i.id, label: i.name || i.id, hint: i.serialNumber || i.serial_number || i.department || '' })));
    }).catch(() => { setItems([]); });
  };
  const known = (items || []).some((o) => o.id === value);
  const options = [{ id: '', label: 'No Item' }, ...(value && !known ? [{ id: value, label: name || 'The item picked' }] : []), ...(items || [])];
  return (
    <div data-item-pick="" onFocusCapture={load} onPointerDownCapture={load}>
      <span className="form-label cj-label" style={{ display: 'block' }}>Equipment in Items (optional)</span>
      <SearchPicker value={value || ''} onChange={onChange} options={options} placeholder="Pick the item" searchPlaceholder="Find an item…"
        emptyText={items ? 'No items to pick.' : 'Reading the items…'} minWidth={170} />
    </div>
  );
}
const fromRecord = (r) => Object.fromEntries(Object.entries(FIELDS).map(([k, rk]) => [k, r[rk] || '']));

/** The permit Nexus already has under the number being typed (Neil, 12/27/2026: "it should say this
 *  already exists"): { on: 'job' | 'property', permit } or null. On the job it is a stop; on the
 *  property's list it is the same permit, and adding it uses that one (construction_permits.own_twin). */
export function permitKnown(data, number, editing = null) {
  const key = numberKey(number);
  if (!key || (editing && numberKey(editing.number) === key)) return null;
  const mine = (data?.records || []).find((r) => r.kind === 'permit' && r.id !== editing?.id && numberKey(r.number) === key);
  if (mine) return { on: 'job', permit: mine };
  const theirs = (data?.propertyPermits || []).find((p) => numberKey(p.number) === key);
  return theirs ? { on: 'property', permit: theirs } : null;
}
const inWords = (p) => [p.title || 'Permit', p.ahj, p.status || '', p.endOn && `expires ${formatDate(p.endOn, p.endOn)}`].filter(Boolean).join(', ');

// Add a record, or Edit one (a permit extended, an inspection moved): the
// same form, filled in; an edit sends only what changed.
export function RecordForm({ project, kinds, record = null, data = null, onSaved, onCancel, onOpenRecord = null }) {
  const [kind, setKind] = useState(record?.kind || kinds[0]);
  const [f, setF] = useState(() => (record ? fromRecord(record) : {}));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);     // the button's check
  const [error, setError] = useState('');
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e?.target ? e.target.value : e }));
  const known = kind === 'permit' ? permitKnown(data, f.number, record) : null;
  // Only on this job, or a permit being renumbered onto another one, is a stop.
  const stop = !!known && (known.on === 'job' || !!record);
  const fillIn = () => { const p = known.permit; setF((x) => ({ ...x, title: x.title || p.title, ahj: x.ahj || p.ahj, date_on: x.date_on || p.dateOn, end_on: x.end_on || p.endOn, notes: x.notes || p.notes })); };
  const add = async (e) => {
    e.preventDefault();
    if (stop) return;
    setBusy(true); setError(''); setSaved(false);
    try {
      if (record) {
        const was = fromRecord(record);
        await api.updateCloseoutRecord(record.id, Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== was[k])));
      } else {
        await api.addCloseoutRecord(project.id, { id: clientId('rec'), kind, ...f });
        setF({});
      }
      setSaved(true);
      onSaved();
    } catch (err) { setError(err.message || (record ? 'Could not save that.' : 'Could not add that.')); }
    setBusy(false);
  };
  const input = (k, label, ph = '') => (
    <label className="form-label cj-label" style={{ margin: 0 }}>{label}<input className="form-input" value={f[k] || ''} onChange={set(k)} placeholder={ph} /></label>
  );
  const date = (k, label) => (
    <div><span className="form-label cj-label" style={{ display: 'block' }}>{label}</span><DateField value={f[k] || ''} onChange={(v) => setF((x) => ({ ...x, [k]: v || '' }))} title={label} /></div>
  );
  return (
    <form onSubmit={add} style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 6 }} aria-label={record ? `Edit ${KIND_LABEL[kind]}` : 'Add a Record'}>
      {!record && kinds.length > 1 && (
        <div role="group" aria-label="Kind" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {kinds.map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => { setKind(k); setF({}); }}
              className={kind === k ? 'primary-btn' : 'secondary-btn'} style={{ padding: '6px 12px', fontSize: 13 }}>{KIND_LABEL[k]}</button>
          ))}
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
        {kind === 'warranty' && <>{input('title', 'Item Covered', 'e.g. Gate motor')}{input('vendor', 'Vendor')}{date('start_on', 'Start')}{date('end_on', 'End')}{input('serial', 'Serial (optional)')}<ItemPick value={f.item_id || ''} name={record?.itemName || ''} onChange={(v) => setF((x) => ({ ...x, item_id: v }))} /></>}
        {kind === 'permit' && <>{input('number', 'Permit Number')}{input('ahj', 'Agency', 'e.g. County of Riverside')}{input('title', 'What It Covers')}{date('date_on', 'Issued or Finaled')}{date('end_on', 'Expires')}</>}
        {kind === 'inspection' && <>{input('title', 'Inspection', 'e.g. Final building')}{input('ahj', 'Agency')}{date('due_on', 'Scheduled For')}{date('date_on', 'Inspected On')}</>}
        {kind === 'document' && <>{input('title', 'Title', 'e.g. As-built set')}{date('date_on', 'Document Date')}</>}
        {(kind === 'permit' || kind === 'inspection') && (
          <label className="form-label cj-label" style={{ margin: 0 }}>Result
            <select className="form-input" value={f.result || ''} onChange={set('result')}>
              <option value="">Not Known</option>
              {Object.entries(RESULT).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
        )}
        {kind === 'document' && (
          <label className="form-label cj-label" style={{ margin: 0 }}>Category
            <select className="form-input" value={f.category || 'other'} onChange={set('category')}>
              {DOC_CATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
        )}
      </div>
      {known && (
        <div role="alert" data-permit-known={known.on} style={{ fontSize: 13, lineHeight: 1.5, color: stop ? 'hsl(var(--color-red))' : 'var(--text-primary)' }}>
          {known.on === 'job' ? <>This permit is already on this job: {inWords(known.permit)}.{' '}</>
            : stop ? <>That number is already on the property: {inWords(known.permit)}.</>
              : <>This permit already exists on the property: {inWords(known.permit)}. Adding it here uses that one, so it is never listed twice.{' '}</>}
          {known.on === 'job' && onOpenRecord && <button type="button" className="cj-link" onClick={() => onOpenRecord(known.permit)}>Open It</button>}
          {known.on === 'property' && !stop && <button type="button" className="cj-link" onClick={fillIn}>Fill In Its Details</button>}
        </div>
      )}
      {input('notes', 'Notes')}
      <div>
        <span className="form-label cj-label" style={{ display: 'block' }}>{FILE_LABEL[kind]}</span>
        <FileAttach projectId={project.id} url={f.doc_url || ''} name={f.doc_name || ''} label={FILE_LABEL[kind]}
          onChange={({ url, name }) => setF((x) => ({ ...x, doc_url: url, doc_name: name }))} />
      </div>
      {error && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</div>}
      {record ? (
        <div style={{ display: 'flex', gap: 8 }}>
          <LoadingButton type="submit" busy={busy} done={saved} disabled={stop}>Save Changes</LoadingButton>
          <button type="button" className="secondary-btn" onClick={onCancel} disabled={busy}>Cancel</button>
        </div>
      ) : <div><LoadingButton type="submit" busy={busy} done={saved} disabled={stop} icon={<Plus size={14} />} busyLabel="Adding…" doneLabel="Added">{`Add ${KIND_LABEL[kind]}`}</LoadingButton></div>}
    </form>
  );
}

export function describe(r) {
  if (r.kind === 'warranty') return [r.vendor, r.startOn || r.endOn ? `${formatDate(r.startOn, '-')} to ${formatDate(r.endOn, '-')}` : '', r.itemName ? `Item: ${r.itemName}` : '', r.serial ? `Serial ${r.serial}` : ''];
  if (r.kind === 'permit') return [r.number ? `No. ${r.number}` : '', r.ahj, r.dateOn ? formatDate(r.dateOn, '') : '', r.endOn ? `Expires ${formatDate(r.endOn, r.endOn)}` : ''];
  if (r.kind === 'inspection') return [r.ahj, r.dueOn ? `Scheduled ${formatDate(r.dueOn, r.dueOn)}` : '', r.dateOn ? `Inspected ${formatDate(r.dateOn, r.dateOn)}` : ''];
  return [(DOC_CATS.find(([k]) => k === r.category) || [0, 'Other'])[1], r.dateOn ? formatDate(r.dateOn, '') : ''];
}

export default function HandoverRecords({ project, data, reload, kinds = Object.keys(KIND_LABEL), title = 'What Gets Handed Over', blurb = null, icon: Icon = Building2 }) {
  const records = (data.records || []).filter((r) => kinds.includes(r.kind));
  const [failed, setFailed] = useState(null);   // { id, text }: a result that did not save says so on its row
  const setResult = (r, result) => { setFailed(null); return api.updateCloseoutRecord(r.id, { result }).then(reload).catch((e) => setFailed({ id: r.id, text: e?.message || 'That result was not saved. Try again.' })); };
  const [editing, setEditing] = useState('');
  return (
    <section style={CARD} aria-label={title}>
      <h3 style={{ fontSize: 18, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}><Icon size={16} />{title}</h3>
      <p style={{ ...quiet, margin: '0 0 12px' }}>
        {blurb || (data.property ? <>Close Out adds these to <b>{data.property.name}</b> in Asset Management{data.property.canWrite ? '' : ' (someone with edit access there has to close out, or send them later)'}; an equipment warranty also goes on its item in Items.</>
          : 'Link the job to a property (Edit Job) so Close Out can add these to Asset Management.')}
      </p>
      {records.length === 0 ? <div style={quiet}>{kinds.length === 2 ? 'Nothing yet. Add the permits pulled and the inspections scheduled for this job.' : 'Nothing yet. Add the warranties, permits, inspections and documents the owner receives.'}</div>
        : records.map((r) => {
          const res = RESULT[r.result];
          const mayDecide = data.canAdd && !r.written?.asset && (r.kind === 'permit' || r.kind === 'inspection');
          if (editing === r.id) {
            return (
              <div key={r.id} data-closeout-record={r.id} style={{ padding: '9px 0', borderTop: '1px solid var(--border-color)' }}>
                <RecordForm project={project} kinds={kinds} record={r} data={data} onCancel={() => setEditing('')}
                  onSaved={() => { setEditing(''); reload(); }} />
              </div>
            );
          }
          return (
            <div key={r.id} data-closeout-record={r.id} style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '9px 0', borderTop: '1px solid var(--border-color)' }}>
              <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                <div style={{ fontSize: 14 }}><b>{KIND_LABEL[r.kind]}</b> · {r.title || r.number}</div>
                <div style={quiet}>{describe(r).filter(Boolean).join(' · ')}</div>
                {r.notes && <div style={{ fontSize: 13, marginTop: 2 }}>{r.notes}</div>}
                {r.docUrl && <div style={{ fontSize: 13 }}><a href={r.docUrl} target="_blank" rel="noreferrer" data-record-file={r.id} style={{ fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>{r.docName || 'Open File'}</a></div>}
                {failed?.id === r.id && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{failed.text}</div>}
                {r.written?.error && <div style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{r.written.error}</div>}
                {(r.kind === 'permit' || r.kind === 'inspection') && permitListLine(r)}
                <ScheduleOffer r={r} project={project} property={data.property} canSchedule={data.canSchedule} reload={reload} />
                {(r.kind === 'permit' || r.kind === 'inspection') && (
                  <FollowUp r={r} project={project} taskProjectId={data.taskProjectId || project.taskProjectId || ''} canAdd={data.canAdd} reload={reload} />
                )}
              </div>
              {mayDecide ? (
                <select className="form-input" aria-label={`Result of ${r.title || r.number}`} value={r.result || ''} style={{ width: 130, padding: '4px 8px', fontSize: 13 }}
                  onChange={(e) => setResult(r, e.target.value)}>
                  <option value="">Not Known</option>
                  {Object.entries(RESULT).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
                </select>
              ) : res && <StatusLabel size="sm" label={res[0]} color={res[1]} />}
              {r.written?.asset && <StatusLabel size="sm" label="Handed Over" color={TONE.green} />}
              {data.canAdd && !r.written?.asset && (
                <button type="button" className="secondary-btn" onClick={() => setEditing(r.id)} aria-label={`Edit ${r.title || r.number}`}
                  style={{ padding: '4px 10px', fontSize: 13 }}><Pencil size={13} /> Edit</button>
              )}
              {data.canAdd && !r.written?.asset && (
                <HoldButton label="Remove" ariaLabel="Remove this record" doneLabel="Removed" holdMs={HOLD_RECORD_MS} size="sm"
                  onConfirm={() => api.removeCloseoutRecord(r.id).then(reload)} fallbackMessage="Take this record off the job?" />
              )}
            </div>
          );
        })}
      {data.canAdd && <div style={{ borderTop: '1px solid var(--border-color)', marginTop: 8, paddingTop: 12 }}><RecordForm project={project} kinds={kinds} data={data} onSaved={reload} onOpenRecord={(r) => setEditing(r.id)} /></div>}
    </section>
  );
}
