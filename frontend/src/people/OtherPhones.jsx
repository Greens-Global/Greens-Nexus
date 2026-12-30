// Numbers beyond the mobile and the work phone (Neil, 12/24/2026;
// backend/person_phones.py): a second mobile, a direct line, WhatsApp. Each
// says what it is and who sees it. HR's record and Workday draw this one.
import { Plus, X } from 'lucide-react';
import PhoneField from '../components/PhoneField';
import { QuietButton } from './shared';
import { BOX } from './lib';
import './otherPhones.css';

export const PHONE_KINDS = ['Work Mobile', 'Direct Line', 'Personal Mobile', 'WhatsApp', 'Home', 'Other'];
// Theirs, not work's: HR Only until somebody says otherwise (Neil).
const PRIVATE = ['Personal Mobile', 'Home'];

// `defaultCountry`: the person's country, where a new number's code starts (12/29/2026).
export default function OtherPhones({ value = [], onChange, defaultCountry = '' }) {
  const put = (i, patch) => onChange(value.map((p, n) => (n === i ? { ...p, ...patch } : p)));
  return (
    <div className="ophones">
      {value.map((p, i) => (
        <div key={i} className="ophones-row">
          <select className="form-input" style={BOX} value={p.kind} aria-label="Kind of Number" onChange={e => put(i, { kind: e.target.value, hrOnly: PRIVATE.includes(e.target.value) })}>
            {PHONE_KINDS.map(k => <option key={k}>{k}</option>)}
          </select>
          <div className="ophones-number"><PhoneField value={p.number} onChange={number => put(i, { number })} defaultCountry={defaultCountry} ariaLabel={`${p.kind} Number`} /></div>
          <select className="form-input" style={BOX} value={p.hrOnly ? 'hr' : 'all'} aria-label="Who Sees It" onChange={e => put(i, { hrOnly: e.target.value === 'hr' })}>
            <option value="all">Everyone</option>
            <option value="hr">HR Only</option>
          </select>
          <button type="button" aria-label={`Remove ${p.kind}`} onClick={() => onChange(value.filter((_, n) => n !== i))}
            style={{ border: 'none', background: 'none', color: 'var(--muted)', cursor: 'pointer', padding: 8, display: 'inline-flex' }}><X size={15} /></button>
        </div>
      ))}
      <div><QuietButton icon={Plus} onClick={() => onChange([...value, { kind: 'Work Mobile', number: '', hrOnly: false }])}>Add Number</QuietButton></div>
    </div>
  );
}
