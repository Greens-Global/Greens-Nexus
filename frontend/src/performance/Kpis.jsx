// KPIs (Neil, 12/21/2026: "we should be able to add in KPIs and really connect
// these and track them as best as possible"). One list behind goals, the
// teammate's page and reviews: KpiPicker measures a goal by one, KpiFormModal
// adds one. A number comes from data Nexus already holds, or a manager enters
// it once a month with a reason.
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { Modal } from '../tasks/components';
import { Segmented } from './MyNumbers';
import { LBL, muted } from './lib';

const BIG = { fontSize: /* type-ok: iOS zooms a field under 16px */ 16 };

export function KpiPicker({ kpis, value, onChange, onNew }) {
  const groups = [...new Set(kpis.map((k) => k.group))];
  return (
    <div className="nx-kpi-pick" role="radiogroup" aria-label="Measured By">
      {groups.map((g) => (
        <div key={g}>
          <div style={{ ...LBL, padding: '0 0 6px' }}>{g}</div>
          {kpis.filter((k) => k.group === g).map((k) => (
            <button key={k.key} type="button" role="radio" aria-checked={value === k.key} className="nx-kpi-row" onClick={() => onChange(k.key)}>
              <i aria-hidden="true" />
              <span><b>{k.label}</b><small>{k.from}</small></span>
              <em>{k.now}<small>today</small></em>
            </button>
          ))}
        </div>
      ))}
      <div className="nx-kpi-foot">
        <button type="button" role="radio" aria-checked={!value} className="nx-kpi-row" onClick={() => onChange('')}><i aria-hidden="true" /><span><b>Not a KPI</b><small>They update the progress by hand</small></span></button>
        <button type="button" className="nx-me-link" onClick={onNew}><Plus size={13} style={{ verticalAlign: -2 }} /> New KPI</button>
      </div>
    </div>
  );
}

const SOURCES = [
  { key: 'site', label: 'A Site, From Cubby', hint: 'Units rented, move-ins, past due, autopay, leads' },
  { key: 'work', label: 'Their Work in Nexus', hint: 'Tasks, tickets, arrivals, time sheets, training' },
  { key: 'manual', label: 'A Manager Enters It', hint: 'Once a month, with a short reason' },
];

export function KpiFormModal({ onClose, roles = [] }) {
  const [f, setF] = useState({ name: 'Online Reviews Answered', source: 'manual', target: '95', unit: '%', good: 'high', who: 'role' });
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));
  return (
    <Modal title="Add KPI" onClose={onClose} footer={<>
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <button type="button" className="primary-btn">Add KPI</button></>}>
      <div style={{ display: 'grid', gap: 22, alignContent: 'start' }}>
        <label className="nx-kpi-field"><span style={LBL}>Name</span><input className="form-input" style={BIG} value={f.name} onChange={(e) => set('name')(e.target.value)} /></label>
        <div className="nx-kpi-field"><span style={LBL}>Where the Number Comes From</span>
          <div className="nx-kpi-pick" role="radiogroup" aria-label="Where the number comes from" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
            {SOURCES.map((s) => <button key={s.key} type="button" role="radio" aria-checked={f.source === s.key} className="nx-kpi-row" onClick={() => set('source')(s.key)}><i aria-hidden="true" /><span><b>{s.label}</b><small>{s.hint}</small></span></button>)}
          </div></div>
        <div className="nx-kpi-field"><span style={LBL}>Target</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            <input className="form-input" type="number" value={f.target} onChange={(e) => set('target')(e.target.value)} aria-label="Target" style={{ ...BIG, width: 110 }} />
            <Segmented label="Unit" value={f.unit} onChange={set('unit')} options={[{ key: '%', label: 'Percent' }, { key: 'n', label: 'Number' }]} />
            <Segmented label="Better" value={f.good} onChange={set('good')} options={[{ key: 'high', label: 'Higher Is Better' }, { key: 'low', label: 'Lower Is Better' }]} />
          </div></div>
        <div className="nx-kpi-field"><span style={LBL}>Who Has It</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            <Segmented label="Who has it" value={f.who} onChange={set('who')} options={[{ key: 'role', label: 'A Role' }, { key: 'team', label: 'A Team' }, { key: 'person', label: 'One Person' }]} />
            <span style={{ fontSize: 14 }}>{roles.join(', ')}</span><span style={muted}>4 people</span>
          </div></div>
      </div>
    </Modal>
  );
}
