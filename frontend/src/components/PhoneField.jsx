// A phone number with its country code, formatted as it is typed (Neil and
// Pranshu, 12/18/2026: "set the phone number to auto format" - a pasted
// "5551234567" was cleanup later). Kept as "+1 (555) 123-4567": the code a
// stranger can dial, the grouping people read. Countries without a grouping
// here keep plain digits.
import { useState } from 'react';
import { COUNTRY_CODES, splitPhone, joinPhone } from '../lib/countryCodes';

export function formatPhoneRest(dial, raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (dial === '+1') {
    const n = d.slice(0, 10);
    return n.length > 6 ? `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}` : n.length > 3 ? `(${n.slice(0, 3)}) ${n.slice(3)}` : n;
  }
  if (dial === '+91') {
    const n = d.slice(0, 10);
    return n.length > 5 ? `${n.slice(0, 5)} ${n.slice(5)}` : n;
  }
  return d.slice(0, 15);
}

// `fieldStyle`: a form with its own control style passes it, so both boxes match the fields beside them.
export default function PhoneField({ id, value, onChange, autoFocus, fieldStyle = null }) {
  // The code is kept here too: an empty number has nowhere to carry it.
  const [dial, setDial] = useState(() => splitPhone(value).dial);
  const rest = splitPhone(value).rest;
  const put = (nextDial, raw) => onChange(joinPhone(nextDial, formatPhoneRest(nextDial, raw)));
  return (
    <div style={{ display: 'flex', gap: 8 }}>
      <select className="form-input" style={{ ...fieldStyle, width: fieldStyle ? 150 : 132, flexShrink: 0 }} value={dial} aria-label="Country Code"
        onChange={e => { setDial(e.target.value); put(e.target.value, rest); }}>
        {COUNTRY_CODES.map(c => <option key={c.iso} value={c.dial}>{c.name} ({c.dial})</option>)}
      </select>
      <input id={id} className="form-input" style={{ ...fieldStyle, flex: 1, minWidth: 0 }} type="tel" inputMode="tel" autoComplete="tel-national"
        autoFocus={autoFocus} value={formatPhoneRest(dial, rest)} placeholder={dial === '+1' ? '(555) 123-4567' : dial === '+91' ? '98765 43210' : 'Phone number'}
        onChange={e => put(dial, e.target.value)} />
    </div>
  );
}
