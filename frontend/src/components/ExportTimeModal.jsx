import { useState } from 'react';
import { Modal, DateField } from '../tasks/components';
import { formatDate } from '../lib/datetime';
import { FS } from '../lib/typeScale';

// Time Sheet > Export Time (Neil, 12/02/2026): who, when and what, one file.
// The person and the pay period on screen are the default, so a plain click
// never exports everyone.

function Choice({ legend, name, value, onChange, options }) {
  return (
    <fieldset style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <legend style={{ fontSize: FS.title, fontWeight: 600, color: 'var(--ink)', padding: 0, marginBottom: 4 }}>{legend}</legend>
      {options.map(([v, label, hint]) => (
        <label key={v} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '9px 0', borderBottom: '1px solid var(--line)', cursor: 'pointer' }}>
          <input type="radio" name={name} value={v} checked={value === v} onChange={() => onChange(v)} style={{ marginTop: 3 }} />
          <span style={{ fontSize: FS.body, color: 'var(--ink)' }}>{label}
            {hint && <span style={{ display: 'block', color: 'var(--muted)', fontSize: FS.label }}>{hint}</span>}</span>
        </label>
      ))}
    </fieldset>
  );
}

export default function ExportTimeModal({ name, email, start, end, onClose, onExport }) {
  const [who, setWho] = useState('one');
  const [when, setWhen] = useState('period');
  const [layout, setLayout] = useState('shifts');
  const [from, setFrom] = useState(start);
  const [to, setTo] = useState(end);
  const range = when === 'period' ? [start, end] : when === 'custom' ? [from, to] : ['', ''];
  const bad = when === 'custom' && (!from || !to || from > to);
  const go = () => onExport({ who, layout, ...(who === 'one' ? { email } : {}), ...(range[0] ? { start: range[0], end: range[1] } : {}) });
  return (
    <Modal title="Export Time" noguard onClose={onClose} footer={(
      <>
        <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="primary-btn" disabled={bad} onClick={go}>Download CSV</button>
      </>
    )}>
      <div style={{ display: 'grid', gap: 22 }}>
        <Choice legend="Who" name="export-who" value={who} onChange={setWho} options={[
          ['one', name],
          ['active', 'All Active Employees'],
          ['all', 'All Employees, Including Inactive', 'Everyone with time in Nexus, the SwipeClock history included.'],
        ]} />
        <div>
          <Choice legend="When" name="export-when" value={when} onChange={setWhen} options={[
            ['period', 'This Pay Period', `${formatDate(start)} - ${formatDate(end)}`],
            ['all', 'All Time'],
            ['custom', 'Custom Dates'],
          ]} />
          {when === 'custom' && (
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '10px 0 0 24px', fontSize: FS.body }}>
              <DateField value={from} onChange={setFrom} title="First day" /> to <DateField value={to} onChange={setTo} title="Last day" />
              {bad && <span role="alert" style={{ color: 'hsl(var(--color-red))' }}>Pick a first day and a last day after it.</span>}
            </div>
          )}
        </div>
        <Choice legend="What" name="export-what" value={layout} onChange={setLayout} options={[
          ['shifts', 'Shifts', 'One row per clock-in and clock-out, with hours on the clock, pay rate, latitude, longitude and site.'],
          ['punches', 'Every Punch', 'One row per punch, with breaks, changed and deleted punches, pay rate, latitude, longitude and site.'],
        ]} />
        <p style={{ fontSize: FS.label, color: 'var(--muted)', margin: 0 }}>
          Hours on the clock are exact, before overtime and break rules. The file carries pay rates and locations - keep it private.
        </p>
      </div>
    </Modal>
  );
}
