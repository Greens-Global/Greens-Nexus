// The asset manager's side of property tickets (Pranshu, 10/06):
//   Needs Action      - resolved tickets not yet in the maintenance record, each
//                       with Add to Maintenance Record.
//   Add to record     - the Maintenance Record form, prefilled from the ticket,
//                       WITHOUT a status (logging it is the sign-off: the ticket
//                       closes). On the original ticket only: Next Service Due
//                       and how often it repeats - that starts a recurring service.
//   Recurring Services - each service as its parent ticket with every child it
//                       opened underneath, date and cost for each, and a total.
// Writes go through the property ticket endpoints (backend property_tickets.py);
// nothing here writes the Asset Management workspace.
import { Suspense, lazy, useState } from 'react';
import { ChevronDown, CornerDownRight, Plus, QrCode, CalendarClock, Inbox } from 'lucide-react';
import { api } from '../../../api.js';
import { DateField } from '../../../tasks/components.jsx';
import { formatDate } from '../../../lib/datetime.js';
import { filesFromPaste } from '../../../tasks/lib';
import { uploadTicketEvidence } from '../../../tickets/evidenceUpload';
import { TICKET_STATUS, money } from '../../lib/propertyTickets.js';
import { currencyOptions, formatTotals } from '../../lib/currency.js';
import { readSchedule } from '../../lib/maintenanceLog.js';
import { StatusBadge } from '../shared/StatusBadge.jsx';
import { EmptyState } from '../shared/EmptyState.jsx';
import { Modal } from '../shared/Modal.jsx';
import VendorPick from '../../../components/VendorPick.jsx';

// Preventive schedules (11/03/2026) and the site / equipment tags - their own
// lazy chunks; the tag sheet is the Items one (ONE tag printer).
const PreventiveScheduleSheet = lazy(() => import('./PreventiveScheduleSheet.jsx'));
const TagSheet = lazy(() => import('../../../inventory/scan/TagSheet'));

const UNITS = [['', 'One Time'], ['week', 'Weeks'], ['month', 'Months'], ['year', 'Years']];
const todayYmd = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const localYmd = (iso) => {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const repeatsLabel = (unit, every) => (!unit ? 'One Time'
  : `Every ${Number(every) > 1 ? `${every} ` : ''}${({ week: 'Week', month: 'Month', year: 'Year' })[unit]}${Number(every) > 1 ? 's' : ''}`);

const readOnlyBox = { fontSize: 13, backgroundColor: 'var(--bg-secondary)', color: 'var(--text-secondary)', cursor: 'not-allowed', display: 'flex', alignItems: 'center' };

const Field = ({ label, req, full, children }) => (
  <div className={full ? 'form-group form-group-full' : 'form-group'}>
    <label>{label}{req && <span style={{ color: 'hsl(var(--color-red))' }}> *</span>}</label>
    {children}
  </div>
);

/** A native select that reads as a dropdown (chevron) in every theme. */
function Dropdown({ value, onChange, children, style, ...rest }) {
  return (
    <div style={{ position: 'relative', ...style }}>
      <select className="form-input" value={value} onChange={onChange} {...rest}
        style={{ fontSize: 13, width: '100%', appearance: 'none', WebkitAppearance: 'none', paddingRight: 30, cursor: 'pointer' }}>
        {children}
      </select>
      <ChevronDown size={15} aria-hidden="true"
        style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', color: 'var(--text-secondary)' }} />
    </div>
  );
}

/** Next Service Due + how often it repeats - shared by the record form and Edit Schedule. */
function ScheduleFields({ value, onChange, optional = true }) {
  const set = (k, v) => onChange({ ...value, [k]: v });
  const unitLabel = UNITS.find(([v]) => v === value.unit)?.[1] || '';
  return (<>
    <Field label="Next Service Due" req={!optional}>
      <div className="form-input" role="group" aria-label="Next Service Due" style={{ display: 'flex', alignItems: 'center', fontSize: 13 }}>
        <DateField value={value.nextDue || ''} min={todayYmd()} noPast onChange={(v) => set('nextDue', v || '')} title="Next Service Due" style={{ flex: 1 }} />
      </div>
    </Field>
    <Field label="Repeats">
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {value.unit && (<>
          <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Every</span>
          {/* A string while typing, so it can be cleared and retyped; checked on save. */}
          <input type="text" inputMode="numeric" className="form-input" value={value.every ?? ''} aria-label="Repeat every"
            onChange={(e) => set('every', e.target.value.replace(/[^0-9]/g, '').slice(0, 2))}
            style={{ fontSize: 13, width: 60, textAlign: 'center' }} />
        </>)}
        <Dropdown value={value.unit || ''} onChange={(e) => set('unit', e.target.value)} style={{ flex: 1 }} aria-label="Repeats">
          {UNITS.map(([v, l]) => <option key={v} value={v}>{v ? (value.unit ? l : `Every ${l.replace(/s$/, '')}`) : l}</option>)}
        </Dropdown>
      </div>
    </Field>
    {value.unit && !value.nextDue && (
      <div className="form-group form-group-full" style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: -6 }}>
        Pick the Next Service Due - it repeats every {value.every || 'N'} {unitLabel.toLowerCase()} from that date.
      </div>
    )}
    {value.nextDue && (
      <div className="form-group form-group-full" style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: -6 }}>
        You are reminded 15 days before. If no ticket is opened by {formatDate(value.nextDue)}, one opens
        automatically with these details{value.unit ? `, and the next one is scheduled ${repeatsLabel(value.unit, value.every || 1).toLowerCase()} after that` : ''}.
      </div>
    )}
  </>);
}

export function AddToMaintenanceModal({ propertyId, t, onClose, onSaved }) {
  const isChild = !!t.parentTicketId;
  // Service Date and System / Area come from the ticket (its resolve day, its
  // category) - shown, not editable; the server derives them the same way.
  const serviceDate = localYmd(t.resolvedAt) || todayYmd();
  const [v, setV] = useState({
    description: t.resolutionNote ? `${t.subject} - ${t.resolutionNote}` : t.subject,
    vendor: t.vendor || '', vendorId: t.vendorId || '', cost: t.cost || '', currency: 'USD', notes: '',
  });
  const [schedule, setSchedule] = useState({ nextDue: '', unit: '', every: 1 });
  const [doc, setDoc] = useState(null);              // { name, url, status }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k) => (e) => setV((s) => ({ ...s, [k]: e.target.value }));
  const dirty = !!(v.notes || doc || schedule.nextDue);

  const attach = (file) => {
    if (!file) return;
    setDoc({ name: file.name, url: '', status: 'uploading' });
    uploadTicketEvidence(file, 'invoice')
      .then((url) => setDoc({ name: file.name, url, status: 'done' }))
      .catch(() => setDoc({ name: file.name, url: '', status: 'failed' }));
  };
  const save = async () => {
    setErr('');
    const sched = isChild ? {} : readSchedule(schedule);
    if (sched.error) { setErr(sched.error); return; }
    if (doc?.status === 'uploading') { setErr('The invoice is still uploading.'); return; }
    if (doc?.status === 'failed') { setErr('The invoice did not upload - remove it or attach it again.'); return; }
    setBusy(true);
    try {
      await api.addMaintenanceRecord(propertyId, t.id, {
        description: v.description.trim(), vendor: v.vendor.trim(), vendor_id: v.vendor.trim() ? v.vendorId : '',
        cost: v.cost.trim(), currency: v.currency,
        notes: v.notes.trim(), doc_url: doc?.url || '', doc_name: doc?.name || '', ...sched,
      });
      onSaved();
    } catch (e) { setErr(e.message || 'Could not add it to the maintenance record.'); setBusy(false); }
  };

  return (
    <Modal title={`Add to Maintenance Record · ${t.codeLabel}`} onClose={onClose} isDirty={dirty} footer={<>
      <button className="secondary-btn" onClick={onClose}>Cancel</button>
      <button className="primary-btn" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Add to Maintenance Record'}</button>
    </>}>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 }}>
        <b style={{ color: 'var(--text-primary)' }}>{t.subject}</b>
        {t.assigneeName ? ` · worked by ${t.assigneeName}` : ''}{t.resolvedAt ? ` · resolved ${formatDate(t.resolvedAt)}` : ''}.
        Adding it closes the ticket.
      </div>
      <div className="form-grid am-form" onPaste={(e) => { const f = filesFromPaste(e); if (f.length) { e.preventDefault(); attach(f[0]); } }}>
        <Field label="Service Date">
          <div className="form-input" style={readOnlyBox} title="From the ticket - the day it was resolved">{formatDate(serviceDate)}</div>
        </Field>
        <Field label="System / Area">
          <div className="form-input" style={readOnlyBox} title="From the ticket's category">{t.system || 'General Repair'}</div>
        </Field>
        <Field label="Work Performed" full>
          <textarea className="form-input" rows={2} value={v.description} onChange={set('description')} maxLength={2000} style={{ fontSize: 13 }} />
        </Field>
        <Field label="Contractor / Vendor">
          {/* One Vendor (12/05/2026): a name box that offers Intacct's vendors to someone who may pick. */}
          <VendorPick className="form-input" style={{ fontSize: 13 }} ariaLabel="Contractor / Vendor" placeholder=""
            name={v.vendor} vendorId={v.vendorId} onChange={(n) => setV((cur) => ({ ...cur, vendor: n.name, vendorId: n.vendorId }))} />
        </Field>
        <Field label="Cost">
          <div style={{ display: 'flex', gap: 6 }}>
            <Dropdown value={v.currency} onChange={set('currency')} style={{ flex: '0 0 104px' }} aria-label="Currency" title="Currency">
              {currencyOptions().map((c) => <option key={c.code} value={c.code} title={c.label}>{c.code}</option>)}
            </Dropdown>
            <input className="form-input" inputMode="decimal" placeholder="0.00" value={v.cost} onChange={set('cost')} style={{ fontSize: 13, flex: 1 }} aria-label="Cost" />
          </div>
        </Field>
        {isChild ? (
          <div className="form-group form-group-full" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            Opened by a recurring service - its next date is set on the original ticket ({t.parentCodeLabel || 'Recurring Services'}).
          </div>
        ) : (
          <ScheduleFields value={schedule} onChange={setSchedule} />
        )}
        <Field label="Invoice / Report" full>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <label className="secondary-btn" style={{ cursor: 'pointer' }}>
              Upload File
              <input type="file" style={{ display: 'none' }} onChange={(e) => { attach(e.target.files?.[0]); e.target.value = ''; }} />
            </label>
            {doc ? (
              <span style={{ fontSize: 13, color: doc.status === 'failed' ? 'hsl(var(--color-red))' : 'var(--text-secondary)' }}>
                {doc.name}{doc.status === 'uploading' ? ' - uploading…' : doc.status === 'failed' ? ' - did not upload' : ''}
                <button type="button" onClick={() => setDoc(null)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-secondary)', marginLeft: 6 }}>Remove</button>
              </span>
            ) : <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>or press Ctrl+V to paste a screenshot</span>}
          </div>
        </Field>
        <Field label="Notes" full>
          <textarea className="form-input" rows={2} value={v.notes} onChange={set('notes')} maxLength={2000} style={{ fontSize: 13 }} />
        </Field>
      </div>
      {err && <div style={{ color: 'hsl(var(--color-red))', fontSize: 13, marginTop: 8 }}>{err}</div>}
    </Modal>
  );
}

export function NeedsActionPanel({ data, onOpen, onAdd }) {
  const rows = data?.needsAction || [];
  if (!rows.length) return <EmptyState icon={Inbox} title="Nothing waiting">Resolved tickets at this property land here to be added to the maintenance record.</EmptyState>;
  return (
    <div>
      <p style={{ margin: '0 0 4px', fontSize: 13, color: 'var(--text-primary)' }}>
        <span style={{ color: 'hsl(var(--color-red))', fontWeight: 600 }}>{rows.length} resolved {rows.length === 1 ? 'ticket waits' : 'tickets wait'}</span> to be added to the maintenance record.
      </p>
      {rows.map((t) => {
    const [sLabel, sTone] = TICKET_STATUS[t.status] || [t.status, 'mut'];
    return (
      <div key={t.id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: '12px 0', borderBottom: '1px solid var(--border-color)' }}>
        <button type="button" onClick={() => onOpen(t)} style={{ flex: '1 1 260px', textAlign: 'left', border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8, fontSize: 13 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>{t.codeLabel}</span>
            <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{t.subject}</span>
            <StatusBadge tone={sTone}>{sLabel}</StatusBadge>
            {t.parentTicketId && <StatusBadge tone="blue">Recurring Service</StatusBadge>}
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>
            {[t.category, t.onParcel ? `Parcel: ${t.propertyName}` : '', t.resolvedAt ? `Resolved ${formatDate(t.resolvedAt)}` : '',
              t.vendor, t.cost ? money(t.cost) : ''].filter(Boolean).join(' · ')}
          </div>
          {t.resolutionNote && <div style={{ fontSize: 13, color: 'var(--text-primary)', marginTop: 4 }}>{t.resolutionNote}</div>}
        </button>
        {data?.canManage && <button className="primary-btn" onClick={() => onAdd(t)}>Add to Maintenance Record</button>}
      </div>
    );
      })}
    </div>
  );
}

function EditScheduleModal({ propertyId, svc, onClose, onSaved }) {
  const [value, setValue] = useState({ nextDue: svc.nextDue, unit: svc.recurrenceUnit, every: svc.recurrenceEvery });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    const sched = readSchedule(value);
    if (sched.error) { setErr(sched.error); return; }
    setBusy(true); setErr('');
    try {
      await api.updateMaintenanceService(propertyId, svc.id, {
        next_due: sched.next_service_due, recurrence_unit: sched.recurrence_unit, recurrence_every: sched.recurrence_every,
        ...(svc.active ? {} : { active: true }),
      });
      onSaved();
    } catch (e) { setErr(e.message || 'Could not save the schedule.'); setBusy(false); }
  };
  return (
    <Modal title={`${svc.active ? 'Edit' : 'Restart'} Schedule · ${svc.subject}`} onClose={onClose} footer={<>
      <button className="secondary-btn" onClick={onClose}>Cancel</button>
      <button className="primary-btn" onClick={save} disabled={busy || !value.nextDue}>{busy ? 'Saving…' : 'Save Schedule'}</button>
    </>}>
      <div className="form-grid am-form"><ScheduleFields value={value} onChange={setValue} optional={false} /></div>
      {err && <div style={{ color: 'hsl(var(--color-red))', fontSize: 13, marginTop: 8 }}>{err}</div>}
    </Modal>
  );
}

// What a preventive schedule (11/03/2026) says under its name: how it
// repeats, what it is on, and when the next one comes.
function scheduleLine(s) {
  const bits = [s.kindLabel, s.system];
  if (s.kind === 'meter') bits.push(`Next at ${s.meterNextLabel || '-'}${s.meterLastLabel ? ` (reads ${s.meterLastLabel})` : ''}`);
  else if (s.waitingOnCompletion) bits.push('Next due after the open ticket is done');
  else if (s.active && s.nextDue) bits.push(`Next due ${formatDate(s.nextDue)}`);
  return bits.filter(Boolean).join(' · ');
}

// `startNew` (a changing number): the Maintenance empty state's Set Up Preventive
// Maintenance opens a new schedule here.
export function RecurringServicesPanel({ propertyId, data, onOpen, onChanged, startNew = 0 }) {
  const [editing, setEditing] = useState(null);
  const [scheduling, setScheduling] = useState(null);   // {} = a new preventive schedule, else the one being edited
  const [startSeen, setStartSeen] = useState(0);
  if (startNew && startNew !== startSeen) {
    setStartSeen(startNew);
    if (data?.canManage) setScheduling({});
  }
  const [tagging, setTagging] = useState(false);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const services = data?.services || [];
  const all = [...(data?.open || []), ...(data?.history || [])];
  const pm = data?.preventive || { open: 0, overdue: 0 };
  const header = data?.canManage || pm.open ? (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 12 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginRight: 'auto', fontSize: 13, color: 'var(--text-secondary)' }}>
        {pm.open ? <span style={{ color: 'var(--text-primary)' }}>{pm.open} preventive ticket{pm.open === 1 ? '' : 's'} open</span> : <span>Preventive tickets are filed by the schedules below.</span>}
        {pm.overdue > 0 && <span style={{ color: 'hsl(var(--color-red))', fontWeight: 600 }}><span aria-hidden="true" style={{ color: 'var(--text-muted)', fontWeight: 400, marginRight: 8 }}>·</span>{pm.overdue} overdue</span>}
      </div>
      {data?.canManage && (<>
        <button type="button" className="secondary-btn" onClick={() => setTagging(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><QrCode size={14} /> Print Tags</button>
        <button type="button" className="primary-btn" onClick={() => setScheduling({})} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Plus size={14} /> New Schedule</button>
      </>)}
    </div>
  ) : null;
  const sheets = (<>
    {scheduling && (
      <Suspense fallback={null}>
        <PreventiveScheduleSheet propertyId={propertyId} svc={scheduling.id ? scheduling : null}
          onClose={() => setScheduling(null)} onSaved={() => { setScheduling(null); onChanged(); }} />
      </Suspense>
    )}
    {tagging && (
      <Suspense fallback={null}>
        <TagSheet items={[{ id: propertyId }]} onClose={() => setTagging(false)}
          loadTags={() => api.getPlaceTags(propertyId)} payloadFor={(t, base) => `${String(base).replace(/\/+$/, '')}${t.path}`}
          emptyText="This property's tags cannot be printed by you." />
      </Suspense>
    )}
  </>);
  if (!services.length) {
    return (<>
      {header}
      <EmptyState icon={CalendarClock} title="No preventive schedules yet">
        Every month on the 1st, a set time after each completion, or by a vehicle's or equipment's meter - each schedule files its own ticket when the work comes due. A resolved ticket added to the maintenance record can also set its Next Service Due.
      </EmptyState>
      {sheets}
    </>);
  }
  const act = async (key, fn) => {
    setBusy(key); setErr('');
    try { await fn(); onChanged(); } catch (e) { setErr(e.message || 'That did not work.'); }
    setBusy('');
  };
  const th = { textAlign: 'left', padding: '6px 10px', fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)' };
  const td = { padding: '8px 10px', fontSize: 13, color: 'var(--text-primary)', borderTop: '1px solid var(--border-color)' };
  return (<>
    {header}
    {err && <div style={{ color: 'hsl(var(--color-red))', fontSize: 13, marginBottom: 8 }}>{err}</div>}
    {services.map((s) => (
      <section key={s.id} aria-label={s.subject} style={{ borderTop: '1px solid var(--border-color)', padding: '16px 0 8px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, paddingBottom: 8 }}>
          <div style={{ flex: '1 1 260px' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 10, fontSize: 13 }}>
              <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>{s.subject}</span>
              <StatusBadge tone={s.active ? 'green' : 'mut'}>{s.active ? (s.kind ? s.scheduleLabel : s.recurrenceLabel) : 'Stopped'}</StatusBadge>
              {s.openCount > 0 && <span style={{ color: 'var(--text-secondary)' }}>{s.openCount} open</span>}
              {s.overdueCount > 0 && <span style={{ color: 'hsl(var(--color-red))', fontWeight: 600 }}>{s.overdueCount} overdue</span>}
              {s.attentionLabel && <span style={{ color: 'hsl(var(--color-orange))', fontWeight: 600 }}>{s.attentionLabel}</span>}
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>
              {s.kind ? scheduleLine(s) : <>{s.system} · from {s.parentCodeLabel}{s.active ? ` · Next service ${formatDate(s.nextDue)}` : ''}</>}
              {' · '}Total {formatTotals(s.totals) || '$0.00'}
            </div>
          </div>
          {data?.canManage && (<>
            {/* A meter jump held for a person (review, 11/03/2026). */}
            {s.attention === 'reading' && <button className="secondary-btn" disabled={busy === s.id}
              onClick={() => act(s.id, () => api.updateMaintenanceService(propertyId, s.id, { confirm_reading: true, rev: s.rev }))}>Confirm Reading</button>}
            {s.active && !s.waitingOnCompletion && !(s.kind && s.kind !== 'calendar' && s.openCount > 0) && <button className="secondary-btn" disabled={busy === s.id}
              onClick={() => act(s.id, () => api.openMaintenanceServiceNow(propertyId, s.id))}>Open Ticket Now</button>}
            <button className="secondary-btn" onClick={() => (s.kind ? setScheduling(s) : setEditing(s))}>{s.active ? 'Edit Schedule' : 'Restart'}</button>
            {s.active && <button className="secondary-btn" disabled={busy === s.id}
              onClick={() => act(s.id, () => api.updateMaintenanceService(propertyId, s.id, { active: false, ...(s.kind ? { rev: s.rev } : {}) }))}>Stop</button>}
          </>)}
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Ticket</th><th style={th}>Date</th><th style={th}>Status</th><th style={th}>Vendor</th><th style={{ ...th, textAlign: 'right' }}>Cost</th></tr></thead>
            <tbody>
              {s.tickets.map((r) => {
                const [sLabel, sTone] = TICKET_STATUS[r.status] || [r.status, 'mut'];
                const row = all.find((x) => x.id === r.id);
                return (
                  <tr key={r.id}>
                    <td style={{ ...td, paddingLeft: r.isParent || s.kind ? 10 : 30 }}>
                      <button type="button" onClick={() => row && onOpen(row)} style={{ border: 'none', background: 'none', padding: 0, cursor: row ? 'pointer' : 'default', color: 'var(--text-primary)', fontFamily: 'inherit', fontSize: 'inherit', textAlign: 'left' }}>
                        {r.isParent || s.kind ? null : <CornerDownRight size={12} style={{ marginRight: 4, verticalAlign: '-2px', color: 'var(--text-secondary)' }} />}<b>{r.codeLabel}</b> {r.isParent ? '(Original)' : ''}
                      </button>
                    </td>
                    <td style={td}>{formatDate(r.date) || '-'}</td>
                    <td style={td}><StatusBadge tone={r.logged ? 'green' : sTone}>{r.logged ? 'Recorded' : sLabel}</StatusBadge></td>
                    <td style={td}>{r.vendor || '-'}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{money(r.cost, r.currency) || '-'}</td>
                  </tr>
                );
              })}
              <tr><td style={{ ...td, fontWeight: 600 }} colSpan={4}>Total</td><td style={{ ...td, textAlign: 'right', fontWeight: 600 }}>{formatTotals(s.totals) || '$0.00'}</td></tr>
            </tbody>
          </table>
        </div>
      </section>
    ))}
    {editing && <EditScheduleModal propertyId={propertyId} svc={editing} onClose={() => setEditing(null)}
      onSaved={() => { setEditing(null); onChanged(); }} />}
    {sheets}
  </>);
}
