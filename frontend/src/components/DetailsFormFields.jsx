// A packet's own Details Form (Oct 14) - "it could be for any country and any
// fields" (Pranshu). One renderer for the three places it is filled in: the
// candidate's details link (views/PublicIntake.jsx, outside the app shell, so
// every style is passed in), HR's Start Hiring Packet form, and the review
// screen. The server checks every answer (hr_packet_docs.clean_answers).

import { PhoneBox } from './PhoneField';
import { DateInput } from '../ui/DateInput';

// Said while they are on the field; the server checks the same.
const SHAPE = { number: { pattern: '[0-9][0-9 ,.\\-]*', title: 'Numbers only' }, letters: { pattern: '[^0-9]*', title: 'Letters only, no numbers' } };

// `phoneCountry`: where a Phone answer with no country code of its own belongs.
export default function DetailsFormFields({ form, values, onChange, inputStyle, labelStyle, headingStyle, hintStyle,
  className, gridMin = 220, idPrefix = 'df', phoneCountry = '' }) {
  const v = values || {};
  const set = (k, val) => onChange({ ...v, [k]: val });
  const common = (f) => ({
    id: `${idPrefix}-${f.key}`, className, style: { width: '100%', boxSizing: 'border-box', ...inputStyle },
    value: v[f.key] || '', disabled: !!f.locked, required: !!f.required && !f.locked && !f.saved,
    placeholder: f.locked ? 'Hidden - Pay & Benefits access only' : f.saved ? 'Saved - type to change it' : undefined,
    onChange: e => set(f.key, e.target.value),
  });
  return (
    <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fit, minmax(${gridMin}px, 1fr))`, gap: '0 14px' }}>
      {(form || []).map((f, i) => f.type === 'heading' ? (
        <div key={`h-${i}`} style={{ gridColumn: '1 / -1', fontSize: 13, fontWeight: 800, marginTop: 16, ...headingStyle }}>{f.label}</div>
      ) : (
        <div key={f.key} style={f.type === 'longtext' ? { gridColumn: '1 / -1' } : undefined}>
          <label style={labelStyle} htmlFor={`${idPrefix}-${f.key}`}>{f.label}{f.required ? '' : ' (optional)'}</label>
          {f.type === 'longtext' ? <textarea rows={3} {...common(f)} style={{ ...common(f).style, resize: 'vertical', fontFamily: 'Inter,sans-serif' }} />
            : f.type === 'yesno' || f.type === 'choice' ? (
              <select {...common(f)}>
                <option value="">Choose...</option>
                {(f.type === 'yesno' ? ['Yes', 'No'] : f.options || []).map(o => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : f.type === 'radio' ? (
              <div role="radiogroup" aria-label={f.label} style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 18px', padding: '8px 0', fontSize: 14 }}>
                {(f.options || []).map(o => (
                  <label key={o} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                    {/* An optional answer is taken back by clicking it again. */}
                    <input type="radio" name={`${idPrefix}-${f.key}`} value={o} checked={v[f.key] === o} disabled={!!f.locked} required={common(f).required}
                      onChange={() => set(f.key, o)} onClick={() => { if (!f.required && v[f.key] === o) set(f.key, ''); }}
                      style={{ width: 18, height: 18, margin: 0, accentColor: '#15803d' }} /> {o}
                  </label>
                ))}
              </div>
            ) : f.type === 'phone' ? (
              // A Phone answer formats itself in the one box (Neil, 12/29/2026):
              // the form's own style, lock and hint stay as they were.
              <PhoneBox {...common(f)} style={undefined} fieldStyle={common(f).style} autoComplete="off" defaultCountry={phoneCountry}
                onChange={val => set(f.key, val)} />
            ) : f.type === 'date' ? (
              <DateInput id={common(f).id} birth={/\bbirth\b/i.test(f.label || '')} ariaLabel={f.label} className={className || ''} style={{ ...common(f).style, display: 'flex' }} value={v[f.key] || ''} disabled={!!f.locked}
                required={common(f).required} placeholder={common(f).placeholder?.replace('type to change it', 'pick to change it') || 'Pick a date'} onChange={val => set(f.key, val)} />
            ) : (
              <input {...common(f)}
                type={f.type === 'email' ? 'email' : 'text'}
                inputMode={f.type === 'number' ? 'decimal' : undefined}
                {...(SHAPE[f.type] || {})} />
            )}
          {(f.last4 || f.help) && (
            <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)', marginTop: 4, ...hintStyle }}>
              {f.help}{f.help && f.last4 ? ' ' : ''}{f.last4 ? 'Only the last 4 characters are kept.' : ''}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
