// Vehicles and heavy equipment on the job (Neil, 12/04/2026, plan
// https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round Two item 7).
// A job manager puts a machine from Asset Management on the job; anyone on
// the job logs its hours (a vehicle: its miles), which become the asset's
// own reading - the one its preventive schedules run on. A machine with an
// open ticket says so on its row (equipment down), and Report a Problem opens
// the asset's own ticket form. Hairline rows, the state in words.
import { lazy, Suspense, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../api';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { clientId } from '../lib/job';
import { dialog } from '../../ui/dialog';

const PropertyTicketComposer = lazy(() => import('../../asset/components/maintenance/ticketMounts.jsx')
  .then((m) => ({ default: m.PropertyTicketComposer })));

const quiet = { fontSize: 13, color: 'var(--text-secondary)' };
const link = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' };

function readingWords(f) {
  if (f.reading == null) return `No ${f.meterLabel.toLowerCase()} reading yet`;
  return `${Number(f.reading).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${f.unit === 'h' ? 'hours' : 'mi'}`;
}

function Row({ f, canEdit, canManage, reload }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [reporting, setReporting] = useState(false);
  const [note, setNote] = useState('');
  const what = f.unit === 'h' ? 'Hours' : 'Miles';
  // One key per reading typed (the Idempotency-Key): a press sent twice, or a
  // resend after a lost answer, logs it once. A new value gets a new key.
  const sendKey = useRef({ value: '', key: '' });
  const save = async () => {
    const n = Number(value);
    if (value === '' || !Number.isFinite(n) || n < 0 || busy) return;
    setErr(''); setNote('');
    // A meter does not run backward: a reading under the last one is nearly
    // always a slip of the thumb, so it is asked about before it is sent
    // (12/29/2026). The server takes it either way and says it was lower.
    if (f.reading != null && n < Number(f.reading)) {
      const ok = await dialog.confirm(`${n.toLocaleString('en-US')} is under the last reading on ${f.name}, ${readingWords(f)}. Log it anyway?`,
        { title: `Lower ${what}`, confirmText: 'Log It' });
      if (!ok) return;
    }
    if (sendKey.current.value !== value) sendKey.current = { value, key: clientId('fr') };
    setBusy(true);
    try {
      const out = await api.logFleetReading(f.linkId, { value: n }, { headers: { 'Idempotency-Key': sendKey.current.key } });
      setValue(''); sendKey.current = { value: '', key: '' };
      if (out?.lower) setNote(`Logged. It is under the reading before it on ${f.name}.`);
      reload();
    } catch (e) { setErr(e.message || 'Could not log the reading.'); }
    setBusy(false);
  };
  return (
    <div data-fleet={f.assetId} style={{ padding: '8px 0', borderTop: '1px solid var(--border-color)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14, minWidth: 0 }}>
          <b>{f.name}</b>
          <span style={{ color: 'var(--text-secondary)' }}> · {readingWords(f)}</span>
          {f.openTickets > 0 && <span style={{ color: 'hsl(var(--color-red))', fontWeight: 600 }}> · {f.openTickets} open {f.openTickets === 1 ? 'ticket' : 'tickets'}</span>}
        </span>
        <span style={{ display: 'inline-flex', gap: 14, alignItems: 'center' }}>
          <button type="button" style={link} onClick={() => setReporting(true)}>Report a Problem</button>
          {canManage && (
            <HoldButton label="Take Off" doneLabel="Taken Off" holdMs={HOLD_RECORD_MS} size="sm"
              onConfirm={() => api.endJobEquipment(f.linkId, { headers: { 'Idempotency-Key': clientId('fl-end') } }).then(reload)}
              fallbackMessage={`Take ${f.name} off this job? It stays in Asset Management as it is.`} />
          )}
        </span>
      </div>
      {canEdit && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' }}>
          <input className="form-input" inputMode="decimal" aria-label={`${what} on ${f.name}`} placeholder={`${what} on the meter`}
            value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); }}
            style={{ width: 'min(200px, 50vw)' }} />
          <button className="secondary-btn" disabled={value === '' || busy} onClick={save}>Log {what}</button>
        </div>
      )}
      {err && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', marginTop: 4 }}>{err}</div>}
      {note && <div role="status" data-fleet-lower="" style={{ ...quiet, marginTop: 4 }}>{note}</div>}
      {reporting && (
        <Suspense fallback={null}>
          <PropertyTicketComposer property={{ id: f.assetId, name: f.name }} onClose={() => { setReporting(false); reload(); }} />
        </Suspense>
      )}
    </div>
  );
}

export default function FleetRows({ project, data, reload }) {
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const fleet = data?.fleet || [];
  const options = data?.fleetCandidates || [];
  const add = async () => {
    if (!pick || busy) return;
    setBusy(true); setErr('');
    try { await api.linkJobFleet(project.id, { id: clientId('fl'), asset_id: pick }); setPick(''); reload(); }
    catch (e) { setErr(e.message || 'Could not add that.'); }
    setBusy(false);
  };
  if (!fleet.length && !(data?.canLinkFleet && options.length)) return null;
  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>Vehicles and Heavy Equipment</div>
      {fleet.length === 0 && <div style={quiet}>None on this job. A machine put on it takes its hours from here.</div>}
      {fleet.map((f) => <Row key={f.linkId} f={f} canEdit={data.canEdit} canManage={data.canLinkFleet} reload={reload} />)}
      {data.canLinkFleet && options.length > 0 && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
          <select className="form-input" value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Vehicle or equipment to add" style={{ flex: '1 1 240px' }}>
            <option value="">Add a vehicle or heavy equipment</option>
            {options.map((o) => <option key={o.assetId} value={o.assetId}>{o.name}</option>)}
          </select>
          <button className="secondary-btn" disabled={!pick || busy} onClick={add}><Plus size={14} />Add to Job</button>
        </div>
      )}
      {err && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', marginTop: 6 }}>{err}</div>}
    </div>
  );
}
