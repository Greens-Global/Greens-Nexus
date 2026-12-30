// The one date box and the one date-and-time box for a form (Neil, 12/30/2026:
// "make sure it uses the date picker so they can't mess up the date").
//
// A browser's own date box follows the computer's region: 06/05/2027 is May 6 on
// a laptop in India and June 5 on one in California. These PICK - a calendar with
// the month's name on it, never typed - and always read MM/DD/YYYY; the time is
// an hour, a minute and AM / PM. The value is what the browser's boxes gave, so
// one replaces the other: 'YYYY-MM-DD', and 'YYYY-MM-DDTHH:MM' ('' = empty).
import { useEffect, useRef, useState } from 'react';
import { DateField } from '../tasks/components';

const two = (n) => String(n).padStart(2, '0');
const HOURS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MINUTES = Array.from({ length: 60 }, (_, i) => two(i));

/** `required`: the form will not send without a date, said by the browser in place.
 *  `birth`: a Date of Birth - an empty one opens on the years.
 *  `keep`: the date can be changed but never cleared (a day a screen always needs). */
export function DateInput({ id, value, onChange, min = '', max = '', disabled = false, required = false, keep = false, autoFocus = false, birth = false,
  ariaLabel, placeholder = 'Pick a date', className = 'form-input', style }) {
  const box = useRef(null);
  useEffect(() => { if (autoFocus) box.current?.querySelector('button')?.focus(); }, [autoFocus]);
  return (
    <span ref={box} id={id} role="group" aria-label={ariaLabel} className={className}
      style={{ display: 'inline-flex', alignItems: 'center', boxSizing: 'border-box', position: 'relative', ...style }}>
      <DateField value={value ? String(value).slice(0, 10) : ''} onChange={(v) => { if (v || !keep) onChange(v || ''); }} min={min || ''} max={max || ''}
        disabled={disabled} birth={birth} title={ariaLabel} placeholder={placeholder} style={{ width: '100%' }} />
      {required && !disabled && (
        <input tabIndex={-1} aria-hidden="true" required value={value || ''} onChange={() => {}}
          style={{ position: 'absolute', left: 0, bottom: 0, width: '100%', height: 1, padding: 0, border: 0, opacity: 0, pointerEvents: 'none' }} />
      )}
    </span>
  );
}

const usToIso = (v) => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(v || '').trim()); return m ? `${m[3]}-${two(m[1])}-${two(m[2])}` : ''; };
const isoToUs = (v) => (v ? `${v.slice(5, 7)}/${v.slice(8, 10)}/${v.slice(0, 4)}` : '');
/** The same box where the value is KEPT as MM/DD/YYYY (a paper's field, a candidate's
 *  details). An old value that is not a date is shown as it stands, until one is picked. */
export function UsDateInput({ value, onChange, placeholder, ...rest }) {
  const iso = usToIso(value);
  return <DateInput {...rest} value={iso} placeholder={(!iso && value) || placeholder} onChange={(v) => onChange(isoToUs(v))} />;
}

/** A day and a time to the minute. '' until both are picked. `keep` (the default):
 *  a day once there can be changed, never cleared - a punch always has one. */
export function DateTimeInput({ value, onChange, disabled = false, autoFocus = false, ariaLabel = 'Date and time', keep = true, className = 'form-input', style }) {
  // One half picked and the other not: kept here, nothing is handed on yet.
  const [half, setHalf] = useState({ d: '', t: '' });
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(value || '');
  const d = m ? m[1] : half.d; const t = m ? m[2] : half.t;
  const set = (day, time) => {
    setHalf({ d: day, t: time });
    onChange(day && time ? `${day}T${time}` : '');
  };
  const h24 = t ? Number(t.slice(0, 2)) : null;
  const hour = h24 == null ? '' : h24 % 12 || 12; const minute = t.slice(3, 5); const pm = h24 != null && h24 >= 12;
  const time = (h, min, after) => `${two((Number(h) % 12) + (after ? 12 : 0))}:${min || '00'}`;
  const pick = { width: 'auto', minWidth: 0, flex: '0 1 auto', ...(style?.fontSize ? { fontSize: style.fontSize } : null) };
  return (
    <span role="group" aria-label={ariaLabel} style={{ display: 'flex', flexWrap: 'wrap', gap: 6, ...style }}>
      <DateInput value={d} onChange={(v) => set(v, t)} keep={keep} disabled={disabled} autoFocus={autoFocus} ariaLabel={`${ariaLabel}, date`} className={className} style={{ ...pick, flex: '1 1 140px' }} />
      <span style={{ display: 'inline-flex', gap: 6 }}>
        <select className={className} aria-label={`${ariaLabel}, hour`} value={hour} disabled={disabled} onChange={(e) => set(d, time(e.target.value, minute, pm))} style={pick}>
          {!t && <option value="">Hour</option>}
          {HOURS.map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
        <select className={className} aria-label={`${ariaLabel}, minute`} value={minute} disabled={disabled || !t} onChange={(e) => set(d, time(hour, e.target.value, pm))} style={pick}>
          {!t && <option value="">Min</option>}
          {MINUTES.map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
        <select className={className} aria-label={`${ariaLabel}, AM or PM`} value={t ? (pm ? 'PM' : 'AM') : ''} disabled={disabled || !t} onChange={(e) => set(d, time(hour, minute, e.target.value === 'PM'))} style={pick}>
          {!t && <option value="">AM</option>}
          <option value="AM">AM</option><option value="PM">PM</option>
        </select>
      </span>
    </span>
  );
}
